// Pinning keeps a copy only through the copy guard; files of a
// retired workspace without a copy become missing.

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markMissing, mayCopy } from "./artifacts.ts";
import { fakeRuntime } from "./fakes.ts";
import { artifactsPin, clearWorking } from "./panel.ts";
import type { Artifact } from "./types.ts";

const item = (id: string, path: string, over: Partial<Artifact> = {}): Artifact => ({
  id,
  kind: "file",
  label: path.split("/").pop() ?? id,
  target: { kind: "host", hostId: "host_1", path },
  url: null,
  task: "t_aaaaaa",
  taskTitle: "Work",
  entryId: "c_000001",
  ts: new Date().toISOString(),
  pinnedAt: null,
  kept: null,
  missing: false,
  ...over,
});

test("pinning copies an ordinary file and refuses agent data and .env files", async () => {
  const { rt } = await fakeRuntime({});
  const dir = await mkdtemp(join(tmpdir(), "agents-pin-"));
  const ok = join(dir, "quotes.md");
  const env = join(dir, ".env.local");
  const other = join(rt.store.root, "other-agent", "IDENTITY.md");
  const escapeLink = join(dir, "escape");
  await writeFile(ok, "quotes");
  await writeFile(env, "SECRET=1");
  await mkdir(join(rt.store.root, "other-agent"), { recursive: true });
  await writeFile(other, "someone else's rules");
  await symlink(other, escapeLink);
  const file = rt.store.require("s").artifacts;
  file.items.push(
    item("a_ok", ok),
    item("a_env", env),
    item("a_other", other),
    item("a_escape", escapeLink),
    {
      ...item("a_link", ""),
      kind: "link",
      target: null,
      url: "https://example.com/x",
    },
  );

  expect(await artifactsPin(rt, { slug: "s", id: "a_ok", pinned: true })).toEqual({ copied: true });
  const kept = file.items.find((a) => a.id === "a_ok")?.kept?.path ?? "";
  expect(kept.startsWith(join(rt.store.dir("s"), "kept"))).toBe(true);
  expect(existsSync(kept)).toBe(true);
  expect(await artifactsPin(rt, { slug: "s", id: "a_env", pinned: true })).toEqual({
    copied: false,
    reason: "this file is not copied",
  });
  for (const id of ["a_other", "a_escape"])
    expect(await artifactsPin(rt, { slug: "s", id, pinned: true }), id).toEqual({
      copied: false,
      reason: "this file is not copied",
    });
  expect(await artifactsPin(rt, { slug: "s", id: "a_link", pinned: true })).toEqual({});
  expect(file.items.filter((a) => a.pinnedAt).length).toBe(5);
  // Unpinning keeps the copy.
  await artifactsPin(rt, { slug: "s", id: "a_ok", pinned: false });
  expect(file.items.find((a) => a.id === "a_ok")?.kept).not.toBeNull();
});

test("files of a retired workspace without a copy go missing", () => {
  const ws = (id: string, env: string, kept = false): Artifact =>
    item(id, "", {
      target: { kind: "workspace", environmentId: env, path: "out/report.md" },
      kept: kept ? { path: "/k", copiedAt: "" } : null,
    });
  const file = {
    schema: 1 as const,
    items: [ws("a", "env_1"), ws("b", "env_2"), ws("c", "env_1", true)],
  };
  expect(markMissing(file, "env_1")).toBe(true);
  expect(file.items.map((a) => a.missing)).toEqual([true, false, false]);
  markMissing(file, null);
  expect(file.items.map((a) => a.missing)).toEqual([true, true, false]);
});

test("a file in a BB worktree under ~/.bb is copied; escapes and secrets are not", async () => {
  const home = await mkdtemp(join(tmpdir(), "agents-home-"));
  const ws = join(
    home,
    ".bb",
    "plugins",
    "environment-git-worktree",
    "host-data",
    "worktrees",
    "thr_x-1",
  );
  await mkdir(join(ws, "out"), { recursive: true });
  await mkdir(join(home, ".bb", "secrets"), { recursive: true });
  await mkdir(join(home, ".ssh"), { recursive: true });
  await writeFile(join(ws, "out", "report.md"), "report");
  await writeFile(join(ws, ".env"), "A=1");
  await writeFile(join(home, ".bb", "secrets", "token"), "t");
  await writeFile(join(home, ".ssh", "id_ed25519"), "k");
  await symlink(join(home, ".bb", "secrets", "token"), join(ws, "out", "escape-bb"));
  await symlink(join(home, ".ssh", "id_ed25519"), join(ws, "out", "escape-ssh"));
  const agents = join(home, ".bb", "agents");
  const kept = join(agents, "s", "kept");
  const opts = { workspaceRoot: ws, home };
  expect(await mayCopy(join(ws, "out", "report.md"), agents, kept, opts)).toMatchObject({
    ok: true,
  });
  for (const p of [join(ws, ".env"), join(ws, "out", "escape-bb"), join(ws, "out", "escape-ssh")])
    expect(await mayCopy(p, agents, kept, opts), p).toMatchObject({ ok: false });
  // Without the workspace root (a host target, an avatar file) ~/.bb stays closed.
  expect(await mayCopy(join(ws, "out", "report.md"), agents, kept, { home })).toMatchObject({
    ok: false,
  });
});

test("clearing working notes reaches a live front desk at its next message", async () => {
  const { rt, store } = await fakeRuntime({});
  await store.writeFileText("s", "state", "- waiting for the bank");
  store.require("s").agent.seedDirty = false;
  await clearWorking(rt, "s");
  expect(store.require("s").agent.seedDirty).toBe(true);
});
