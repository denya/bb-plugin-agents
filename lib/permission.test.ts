import { describe, expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { fitPermissionMode, permissionModeFor } from "./permission.ts";
import type { Runtime } from "./runtime.ts";
import { judgeBriefLine, needsCodeProvider, resolveModel } from "./tasks.ts";
import type { Task } from "./types.ts";

// Modes BB reported live on 2026-11-30 (bb provider list --json).
const MODES: Record<string, string[]> = {
  "claude-code": ["accept-edits", "auto", "full"],
  codex: ["accept-edits", "auto", "full"],
  "antigravity-plus": ["accept-edits", "auto", "full"],
  "acp-antigravity": ["accept-edits", "full"],
  "acp-grok": ["accept-edits", "full"],
  "only-full": ["full"],
};
const providers = {
  list: async () =>
    Object.entries(MODES).map(([id, permissionModes]) => ({
      id,
      available: true,
      capabilities: { permissionModes },
    })),
  models: async ({ providerId }: { providerId: string }) => ({
    models: [
      { id: `${providerId}-m`, model: `${providerId}-m`, displayName: "m", isDefault: true },
    ],
  }),
};
const sdkRt = { sdk: { providers } } as unknown as Runtime;

describe("permission mode fitted to the provider", () => {
  test("a supported setting is kept: claude-code and codex workers stay on auto", () => {
    expect(fitPermissionMode("claude-code", "auto", MODES["claude-code"] ?? null)).toEqual({
      mode: "auto",
    });
    expect(fitPermissionMode("codex", "accept-edits", MODES.codex ?? null)).toEqual({
      mode: "accept-edits",
    });
  });

  test("no auto: the least privileged supported mode, accept-edits", () => {
    expect(fitPermissionMode("acp-antigravity", "auto", MODES["acp-antigravity"] ?? null)).toEqual({
      mode: "accept-edits",
    });
  });

  test("never full: a full setting becomes accept-edits on every provider", () => {
    for (const id of ["acp-antigravity", "acp-grok", "claude-code", "codex"])
      expect(fitPermissionMode(id, "full", MODES[id] ?? null)).toEqual({ mode: "accept-edits" });
    expect(fitPermissionMode("x", "full", null)).toEqual({ mode: "accept-edits" });
    const r = fitPermissionMode("only-full", "full", ["full"]);
    expect("error" in r && r.error).toContain("does not start threads");
  });

  test("Neon and other accept-edits/full providers get accept-edits for any setting", () => {
    for (const wanted of ["auto", "accept-edits", "full"] as const)
      for (const id of ["acp-antigravity", "acp-grok"])
        expect(fitPermissionMode(id, wanted, MODES[id] ?? null)).toEqual({ mode: "accept-edits" });
  });

  test("never falls back to full", () => {
    const r = fitPermissionMode("only-full", "auto", ["full"]);
    expect("error" in r && r.error).toContain("only-full");
  });

  test("unknown modes keep the setting", () => {
    expect(fitPermissionMode("x", "auto", null)).toEqual({ mode: "auto" });
    expect(fitPermissionMode("x", "auto", [])).toEqual({ mode: "auto" });
  });

  test("reads the modes from BB's provider list", async () => {
    expect(await permissionModeFor(sdkRt, "acp-antigravity", "auto")).toEqual({
      mode: "accept-edits",
    });
    expect(await permissionModeFor(sdkRt, "claude-code", "auto")).toEqual({ mode: "auto" });
    const failing = { sdk: { providers: { list: async () => Promise.reject(new Error("x")) } } };
    expect(await permissionModeFor(failing as unknown as Runtime, "acp-grok", "auto")).toEqual({
      mode: "auto",
    });
  });
});

describe("coding providers: judging is not coding", () => {
  const edit = { mode: "edit", projectId: "proj_x" } as const;
  test("code and edit work need a coding provider, a judge does not", () => {
    expect(needsCodeProvider({ kind: "code", where: { mode: "scratch" } })).toBe(true);
    expect(needsCodeProvider({ kind: "other", where: edit })).toBe(true);
    expect(needsCodeProvider({ kind: "judge", where: edit })).toBe(false);
    expect(needsCodeProvider({ kind: "judge", where: { mode: "read", path: "/x" } })).toBe(false);
  });

  test("a judge brief says read-only; in a project it names no work folder", () => {
    expect(judgeBriefLine({ mode: "scratch" })).toContain("read and report");
    expect(judgeBriefLine(edit)).toContain("Write nothing in the project");
  });

  test("a judge on acp-antigravity in a project resolves; other edit work is refused", async () => {
    const r = { ...sdkRt, primaryHostId: "host_1" } as unknown as Runtime;
    const judge = await resolveModel(r, {
      kind: "judge",
      provider: "acp-antigravity",
      where: edit,
    });
    expect(judge).toMatchObject({ provider: "acp-antigravity" });
    const other = await resolveModel(r, {
      kind: "other",
      provider: "acp-antigravity",
      where: edit,
    });
    expect("error" in other && other.error).toContain("Coding work runs only on");
  });

  test("AGT-527: antigravity-plus is allowed for code and edit work", async () => {
    const r = { ...sdkRt, primaryHostId: "host_1" } as unknown as Runtime;
    expect(
      await resolveModel(r, {
        kind: "code",
        provider: "antigravity-plus",
        where: { mode: "scratch" },
      }),
    ).toMatchObject({ provider: "antigravity-plus" });
    expect(
      await resolveModel(r, {
        kind: "other",
        provider: "antigravity-plus",
        where: edit,
      }),
    ).toMatchObject({ provider: "antigravity-plus" });
  });
});

describe("planWorker carries the fitted mode to the spawn", () => {
  const task = (provider: string) =>
    ({ provider, where: { mode: "scratch" }, brief: "b", attachments: [] }) as unknown as Task;

  test("acp-antigravity gets accept-edits, claude-code keeps the auto setting", async () => {
    const { rt } = await fakeRuntime({}, { providers });
    rt.primaryHostId = "host_1";
    const neon = await rt.planWorker("s", task("acp-antigravity"));
    expect(typeof neon !== "string" && neon.permissionMode).toBe("accept-edits");
    const opus = await rt.planWorker("s", task("claude-code"));
    expect(typeof opus !== "string" && opus.permissionMode).toBe("auto");
    expect(await rt.planWorker("s", task("only-full"))).toContain("does not start threads");
  });
});
