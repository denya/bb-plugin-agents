// B-050: every worker starts in auto or its provider's closest equivalent,
// never in "full", whichever path starts it. An ACP model that lists its own
// mode option (acp-antigravity) gets that option set, or it asks before every
// shell command and file read.

import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { fakeRuntime } from "./fakes.ts";
import { sessionModeOption, spawnModeFor } from "./permission.ts";
import type { Runtime } from "./runtime.ts";
import { resolveModel, retryTask, tellTask } from "./tasks.ts";
import type { Task } from "./types.ts";

// Live on 2026-11-30: `bb provider list --json` and `bb provider models <id> --json`.
const MODES: Record<string, string[]> = {
  "claude-code": ["accept-edits", "auto", "full"],
  codex: ["accept-edits", "auto", "full"],
  "acp-antigravity": ["accept-edits", "full"],
  "acp-grok": ["accept-edits", "full"],
  "acp-cursor": ["accept-edits", "full"],
  // Live on 2026-12-11 (AGT-513).
  "antigravity-plus": ["accept-edits", "auto", "full"],
};
const select = (id: string, value: string, values: string[]) => ({
  id,
  label: "Mode",
  category: "mode",
  type: "select",
  value,
  values: values.map((v) => ({ id: v, label: v })),
});
const NEON_MODE = select("mode", "default", ["default", "accept-edits", "auto", "plan"]);
const CURSOR_MODE = select("mode", "agent", ["agent", "plan", "ask"]);
const MODEL: Record<string, { model: string; sessionOptions: unknown[] }> = {
  "claude-code": { model: "claude-opus-5-5", sessionOptions: [] },
  codex: { model: "gpt-6.2-sol", sessionOptions: [] },
  "acp-antigravity": { model: "gemini-4-neon", sessionOptions: [NEON_MODE] },
  "acp-grok": { model: "grok-4.7", sessionOptions: [] },
  "acp-cursor": { model: "default", sessionOptions: [CURSOR_MODE] },
  "antigravity-plus": { model: "gemini-4-neon", sessionOptions: [] },
};
const providers = {
  list: async () =>
    Object.entries(MODES).map(([id, permissionModes]) => ({
      id,
      available: true,
      capabilities: { permissionModes },
    })),
  models: async ({ providerId }: { providerId: string }) => {
    const m = MODEL[providerId];
    return {
      models: m ? [{ ...m, id: m.model, displayName: m.model, isDefault: true }] : [],
      modelLoadError: null,
    };
  },
};

/** What each provider's worker must start with (workerPermissionMode = auto). */
const EXPECTED: Record<string, { permissionMode: string; sessionOptions?: unknown }> = {
  "claude-code": { permissionMode: "auto" },
  codex: { permissionMode: "auto" },
  "acp-antigravity": { permissionMode: "accept-edits", sessionOptions: { mode: "auto" } },
  "acp-grok": { permissionMode: "accept-edits" },
  "acp-cursor": { permissionMode: "accept-edits" },
  "antigravity-plus": { permissionMode: "auto" },
};

test("AGT-513 «neon» is Antigravity+ first, then the built-in ACP provider", async () => {
  let listed = ["acp-antigravity", "antigravity-plus"];
  let broken: string | null = null;
  const { rt } = await fakeRuntime(
    {},
    {
      providers: {
        list: async () => listed.map((id) => ({ id, available: true })),
        models: async ({ providerId }: { providerId: string }) => ({
          models: [{ id: "gemini-4-neon", model: "gemini-4-neon" }],
          modelLoadError: providerId === broken ? "offline" : null,
        }),
      },
    },
  );
  const neon = () =>
    resolveModel(rt, { kind: "architecture", model: "Neon", where: { mode: "scratch" } });
  expect(await neon()).toMatchObject({ provider: "antigravity-plus", model: "gemini-4-neon" });
  // The other one's broken catalog does not stop a name that already resolved.
  broken = "acp-antigravity";
  expect(await neon()).toMatchObject({ provider: "antigravity-plus" });
  broken = null;
  listed = ["acp-antigravity"];
  expect(await neon()).toMatchObject({ provider: "acp-antigravity", model: "gemini-4-neon" });
});

describe("the provider's own mode option", () => {
  test("Neon offers auto: the option is set to it", () => {
    expect(sessionModeOption("auto", [NEON_MODE])).toEqual({ mode: "auto" });
    expect(sessionModeOption("accept-edits", [NEON_MODE])).toEqual({ mode: "accept-edits" });
  });
  test("never full: a full setting asks for accept-edits", () => {
    expect(sessionModeOption("full", [NEON_MODE])).toEqual({ mode: "accept-edits" });
    expect(sessionModeOption("full", [select("mode", "a", ["full", "auto"])])).toBeNull();
  });
  test("no option, or no matching value: nothing is set", () => {
    expect(sessionModeOption("auto", [CURSOR_MODE])).toBeNull();
    expect(sessionModeOption("auto", [])).toBeNull();
    expect(sessionModeOption("auto", null)).toBeNull();
    const notMode = { ...NEON_MODE, id: "effort", category: "reasoning" };
    expect(sessionModeOption("auto", [notMode])).toBeNull();
  });
});

describe("spawn mode per provider", () => {
  const rt = { sdk: { providers }, primaryHostId: "host_1" } as unknown as Runtime;
  for (const [provider, want] of Object.entries(EXPECTED))
    test(`${provider} worker: ${JSON.stringify(want)}`, async () => {
      expect(await spawnModeFor(rt, provider, MODEL[provider]?.model, "auto")).toEqual(
        want as never,
      );
    });

  test("no provider ever gets full, whatever the setting", async () => {
    for (const provider of Object.keys(MODES))
      for (const wanted of ["auto", "accept-edits", "full"] as const) {
        const r = await spawnModeFor(rt, provider, null, wanted);
        expect("error" in r ? null : r.permissionMode).not.toBe("full");
        expect(JSON.stringify(r)).not.toContain('"full"');
      }
  });

  test("front desk on Neon follows its own setting, accept-edits", async () => {
    expect(await spawnModeFor(rt, "acp-antigravity", "gemini-4-neon", "accept-edits")).toEqual({
      permissionMode: "accept-edits",
      sessionOptions: { mode: "accept-edits" },
    });
  });

  test("a cached catalog without the mode is read again, uncached", async () => {
    const calls: boolean[] = [];
    const flaky = {
      sdk: {
        providers: {
          list: providers.list,
          models: async (a: { providerId: string; preferCached?: boolean }) => {
            calls.push(a.preferCached ?? true);
            return a.preferCached === false
              ? providers.models(a)
              : { models: [{ id: "gemini-4-neon", model: "gemini-4-neon" }], modelLoadError: null };
          },
        },
      },
      primaryHostId: "host_1",
    } as unknown as Runtime;
    expect(await spawnModeFor(flaky, "acp-antigravity", "gemini-4-neon", "auto")).toEqual({
      permissionMode: "accept-edits",
      sessionOptions: { mode: "auto" },
    });
    expect(calls).toEqual([true, false]);
    calls.length = 0;
    await spawnModeFor(flaky, "claude-code", "claude-opus-5-5", "auto");
    expect(calls).toEqual([true]);
  });

  test("unknown modes and catalog keep auto", async () => {
    const down = {
      sdk: {
        providers: {
          list: async () => Promise.reject(new Error("x")),
          models: async () => Promise.reject(new Error("x")),
        },
      },
      primaryHostId: null,
    } as unknown as Runtime;
    expect(await spawnModeFor(down, "acp-antigravity", "gemini-4-neon", "auto")).toEqual({
      permissionMode: "auto",
    });
  });
});

describe("every path a worker starts by carries the mode", () => {
  const dir = tmpdir();
  const sdk = {
    providers,
    hosts: {
      pathsExist: async ({ paths }: { paths: string[] }) => ({
        existence: Object.fromEntries(paths.map((p) => [p, true])),
      }),
      get: async () => ({ id: "host_1", status: "connected" }),
      list: async () => [],
    },
    environments: {
      list: async () => [],
      get: async () => ({
        id: "env_r",
        hostId: "host_1",
        status: "ready",
        lifecycle: { phase: "active" },
      }),
    },
    projects: {
      list: async () => [{ id: "proj_personal", name: "Personal", kind: "personal" }],
      get: async () => ({ id: "proj_x", sources: [{ hostId: "host_1" }] }),
    },
  };
  const WHERE: Record<string, Task["where"]> = {
    scratch: { mode: "scratch" },
    read: { mode: "read", path: dir },
    edit: { mode: "edit", projectId: "proj_x" },
    reuse: { mode: "reuse", source: "src:thread:thr_src" },
  };
  const task = (provider: string, where: Task["where"], routine = false) =>
    ({
      ref: "t_aaaaaa",
      title: "t",
      provider,
      model: MODEL[provider]?.model,
      where,
      brief: "b",
      attachments: [],
      routine: routine ? { id: "rt_x", run: "rr_x", rev: 1, title: "r", report: "always" } : null,
    }) as unknown as Task;

  for (const [provider, want] of Object.entries(EXPECTED))
    for (const [path, where] of Object.entries(WHERE))
      test(`${provider} × where=${path}`, async () => {
        const { rt } = await fakeRuntime(
          {
            get: async () => ({ id: "thr_src", projectId: "proj_x", environmentId: "env_r" }),
            list: async () => [],
          },
          sdk,
        );
        const plan = await rt.planWorker("s", task(provider, where));
        if (typeof plan === "string") throw new Error(plan);
        expect(plan.permissionMode).toBe(want.permissionMode as never);
        expect(plan.sessionOptions).toEqual(want.sessionOptions as never);
      });

  test("a routine run on Neon spawns with accept-edits and the provider's auto", async () => {
    const spawns: Array<Record<string, unknown>> = [];
    const { rt } = await fakeRuntime(
      {
        spawn: async (a: Record<string, unknown>) => {
          spawns.push(a);
          return { id: "thr_new" };
        },
        get: async () => ({ id: "thr_new", status: "active", environmentId: null }),
        list: async () => [],
      },
      sdk,
    );
    const t = { ...task("acp-antigravity", WHERE.read as Task["where"], true), state: "queued" };
    rt.store.require("s").tasks.tasks.push(t as Task);
    expect(await rt.spawnWorker("s", t as Task)).toBeNull();
    expect(spawns[0]).toMatchObject({
      providerId: "acp-antigravity",
      permissionMode: "accept-edits",
      sessionOptions: { mode: "auto" },
    });
  });
});

describe("a told or retried worker gets its mode back", () => {
  const running = (provider: string, state = "running") =>
    ({
      ref: "t_bbbbbb",
      title: "t",
      state,
      threadId: "thr_w",
      provider,
      model: MODEL[provider]?.model,
      modelSource: "explicit",
      workerModelPin: { provider, model: MODEL[provider]?.model, reasoning: "" },
      reasoning: null,
      where: { mode: "scratch" },
      brief: "b",
      attachments: [],
      authorised: [],
      route: undefined,
    }) as unknown as Task;

  for (const [provider, want] of Object.entries(EXPECTED))
    test(`${provider}: tell and retry`, async () => {
      const calls: string[] = [];
      const updates: unknown[] = [];
      let threadStatus = "idle";
      const { rt } = await fakeRuntime(
        {
          send: async () => calls.push("send"),
          update: async (a: { sessionOptions: unknown }) => {
            calls.push("update");
            updates.push(a.sessionOptions);
          },
          get: async () => ({ id: "thr_w", status: threadStatus, providerId: provider }),
          retry: async () => calls.push("retry"),
        },
        { providers },
      );
      const t = running(provider);
      rt.store.require("s").tasks.tasks.push(t);
      await tellTask(rt, "s", { ref: t.ref, message: "more", mode: "queue" });
      t.state = "failed";
      await retryTask(rt, "s", t.ref);
      threadStatus = "error";
      t.state = "failed";
      await retryTask(rt, "s", t.ref);
      if (want.sessionOptions) {
        expect(calls).toEqual(["update", "send", "update", "send", "update", "retry"]);
        expect(updates).toEqual([want.sessionOptions, want.sessionOptions, want.sessionOptions]);
      } else expect(calls).toEqual(["send", "send", "retry"]);
    });
});

test("AGT-265 (design 13): the worker permission setting offers only auto, and a stored accept-edits reads as auto", async () => {
  const src = await Bun.file(new URL("../server.ts", import.meta.url)).text();
  const block = src.slice(src.indexOf("workerPermissionMode: {"), src.indexOf("maxWorkers: {"));
  expect(block).toContain('options: ["auto"]');
  expect(block).not.toContain("accept-edits");
  expect(src).toContain('workerPermissionMode: "auto",');
});
