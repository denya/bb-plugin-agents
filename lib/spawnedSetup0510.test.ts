// Security no. 13 / Architect's L4 (0.5.10): creating or setting up an agent is not one
// of the protect hook's three bans, so a thread an agent's work or a routine spawned is
// not refused for it. Routine fire/enable and refuseFromAgentWork keep their guard.
// Made-up names only.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defineCli } from "@get-bb/plugin-sdk";
import { moreCommands, refuseCreateFromRoutine } from "./cliMore.ts";
import { fakeRuntime } from "./fakes.ts";

test("L4: agents set (setup keys) and notes add pass from a thread a routine spawned", async () => {
  const parents: Record<string, string | null> = { thr_kid: "thr_run" };
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => {
      const id = String(a.threadId);
      return { id, environmentId: null, parentThreadId: parents[id] ?? null };
    },
  });
  const r = rt.store.require("s");
  r.tasks.tasks.push({
    ...(r.tasks.tasks[0] ?? {}),
    ref: "t_run",
    threadId: "thr_run",
    routine: { id: "rt_x", run: "rr_x", rev: 1, title: "x", report: "when-something" },
  } as never);
  const needAgent = (slug: string) => {
    if (!rt.store.get(slug)) throw new Error(`No agent "${slug}".`);
    return slug;
  };
  const cli = defineCli({ name: "agents", summary: "t", commands: moreCommands(rt, needAgent) });
  // agents create keeps only refuseCreateFromRoutine (the routine run itself), not its child.
  expect(() => refuseCreateFromRoutine(rt, "thr_kid")).not.toThrow();
  const ctx = { signal: new AbortController().signal, threadId: "thr_kid" };
  for (const argv of [
    ["set", "s", "--tags", "topic:units", "--json"],
    ["notes", "s", "add", "Uses metric units", "--json"],
  ]) {
    const out = await cli.run(argv, ctx);
    const text = `${out.stdout ?? ""}${out.stderr ?? ""}`;
    expect([argv.join(" "), text]).not.toEqual([
      argv.join(" "),
      expect.stringContaining("routine spawned"),
    ]);
    expect([argv.join(" "), out.exitCode]).toEqual([argv.join(" "), 0]);
  }
});

test("L4: agents create carries no spawned-thread refusal; routine fire/enable keep theirs", () => {
  const root = join(import.meta.dir, "..");
  const server = readFileSync(join(root, "server.ts"), "utf8");
  expect(server).not.toContain("refuseFromSpawnedThread");
  const create = server.slice(server.indexOf("refuseCreateFromRoutine(rt, ctx.threadId)") - 600);
  expect(create.slice(0, 600)).not.toContain("Not from a thread");
  const routines = readFileSync(join(root, "lib/routines.ts"), "utf8");
  expect(routines.match(/await refuseFromSpawnedThread\(/g)?.length).toBe(2);
});
