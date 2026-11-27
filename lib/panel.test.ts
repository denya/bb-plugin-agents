// Spec v3 10.1: pinning keeps a copy only through the copy guard; files of a
// retired workspace without a copy become missing.

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markMissing } from "./artifacts.ts";
import { fakeRuntime } from "./fakes.ts";
import { artifactsPin } from "./panel.ts";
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
  await writeFile(ok, "quotes");
  await writeFile(env, "SECRET=1");
  await (await import("node:fs/promises")).mkdir(join(rt.store.root, "other-agent"), {
    recursive: true,
  });
  await writeFile(other, "someone else's rules");
  const file = rt.store.require("s").artifacts;
  file.items.push(item("a_ok", ok), item("a_env", env), item("a_other", other), {
    ...item("a_link", ""),
    kind: "link",
    target: null,
    url: "https://example.com/x",
  });

  expect(await artifactsPin(rt, { slug: "s", id: "a_ok", pinned: true })).toEqual({ copied: true });
  const kept = file.items.find((a) => a.id === "a_ok")?.kept?.path ?? "";
  expect(kept.startsWith(join(rt.store.dir("s"), "kept"))).toBe(true);
  expect(existsSync(kept)).toBe(true);
  expect(await artifactsPin(rt, { slug: "s", id: "a_env", pinned: true })).toEqual({
    copied: false,
    reason: "this file is not copied",
  });
  expect(await artifactsPin(rt, { slug: "s", id: "a_other", pinned: true })).toEqual({
    copied: false,
    reason: "this file is not copied",
  });
  expect(await artifactsPin(rt, { slug: "s", id: "a_link", pinned: true })).toEqual({});
  expect(file.items.filter((a) => a.pinnedAt).length).toBe(4);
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
