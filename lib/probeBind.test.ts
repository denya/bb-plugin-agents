// Owner 02.12 (P0, Lead): an agent binds a probe to its OWN routine without a
// message from the user (front desk in any turn, a routine run's wake, its
// worker); another agent's routine only with the user's say (routineCross.test).
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moreCommands } from "./cliMore.ts";
import { exchangeRefusal } from "./exchange.ts";
import { fakeRuntime, startTurn, testSettings } from "./fakes.ts";
import { newClientKey } from "./ids.ts";
import { fixtureTrigger, tgArchive } from "./probe-fixtures.ts";
import { loadProbes } from "./probes.ts";
import { bindProbe, onRoutinesOf, routineRefusal, saveRoutine } from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import { newAgentJson } from "./store.ts";
import type { Routine, Task, UserEntry } from "./types.ts";

const T0 = Date.parse("2026-11-30T00:00:00Z");
const CHAT = -100777;
beforeEach(() => setSystemTime(new Date(T0)));
afterEach(() => setSystemTime());

async function setup() {
  const f = await fakeRuntime({});
  const dir = await mkdtemp(join(tmpdir(), "probe-bind-"));
  const tg = await tgArchive(dir);
  tg.add(CHAT, 1, T0 - 3_600_000);
  f.rt.settings = { ...testSettings, telegramArchives: `${dir}/tg-archive*/imported/latest.db` };
  await f.rt.store.create(newAgentJson({ slug: "other", name: "Other" }), "Rules.");
  f.rt.store.require("other").routines.routines.push({
    id: "rt_oth001",
    title: "Other watch",
  } as unknown as Routine);
  return { ...f, tg };
}

/** A routine of "s" saved in the user's own message; then a turn that is not the user's. */
async function ownRoutine(rt: Runtime): Promise<string> {
  const e = (await rt.store.append("s", {
    kind: "user",
    text: "каждый день в 9 проверяй семейный чат",
    clientKey: newClientKey(),
    sender: { kind: "user" },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: null,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  })) as UserEntry;
  startTurn(rt.store.require("s").agent.frontDesk, e.id);
  const out = await saveRoutine(
    rt,
    "s",
    {
      title: "Family chat",
      label: "every day at 9",
      when: { type: "cron", cron: "0 9 * * *" },
      brief: "Read the family chat and pass money items on.",
    } as never,
    T0,
  );
  if (!("id" in out)) throw new Error(JSON.stringify(out));
  // A routine run's wake: no message from the user behind this turn.
  rt.store.require("s").tasks.tasks.push({
    ref: "t_run001",
    title: "Family chat",
    state: "done",
    routine: { id: out.id },
    revision: 1,
  } as unknown as Task);
  startTurn(rt.store.require("s").agent.frontDesk, "wake:t_run001:1");
  return out.id;
}

const tgProbe = (path: string) => ({
  trigger: fixtureTrigger,
  sources: [{ kind: "tg-archive", path, chatIds: [CHAT] }],
});

test("an agent binds a Telegram probe to its own routine with no user message", async () => {
  const { rt, tg } = await setup();
  const id = await ownRoutine(rt);
  // Neither the routine-wake nor the exchange gate stands in the way.
  expect(routineRefusal(rt, "s", "agents_routine_probe", { routine: id })).toBeNull();
  expect(exchangeRefusal(rt, "s", "agents_routine_probe", { routine: id })).toBeNull();
  const r = await rt.store.run("s", () =>
    bindProbe(rt, "s", { routine: id, probe: tgProbe(tg.path) }, T0),
  );
  expect(r).toMatchObject({ id, title: "Family chat" });
  expect(r.probe).toContain("with a required decision maker");
  const p = (await loadProbes(rt, "s")).probes.find((x) => x.routineId === id);
  expect(p?.sources[0]).toMatchObject({ kind: "tg-archive", chatIds: [String(CHAT)] });
  // And removes it the same way.
  await rt.store.run("s", () => bindProbe(rt, "s", { routine: id, probe: null }, T0));
  expect((await loadProbes(rt, "s")).probes.some((x) => x.routineId === id)).toBe(false);
});

test("binding into another agent's routine is refused without the user's say", async () => {
  const { rt, tg } = await setup();
  await ownRoutine(rt);
  // A routine run's wake: no user's say, so not another agent's routine.
  await expect(
    onRoutinesOf(rt, "s", "Other", true, (target) =>
      bindProbe(rt, target, { routine: "rt_oth001", probe: tgProbe(tg.path) }, T0),
    ),
  ).rejects.toThrow("user's own message");
  // Nor by naming its id as if it were one's own.
  await expect(
    rt.store.run("s", () =>
      bindProbe(rt, "s", { routine: "rt_oth001", probe: tgProbe(tg.path) }, T0),
    ),
  ).rejects.toThrow("only on this agent's own routines");
  expect((await loadProbes(rt, "other")).probes).toHaveLength(0);
});

test("bb agents routine probe: a worker binds to its own agent's routine only", async () => {
  const { rt, tg } = await setup();
  const id = await ownRoutine(rt);
  rt.store.require("s").tasks.tasks.push({
    ref: "t_wrk001",
    title: "Set up the watch",
    state: "running",
    threadId: "thr_wrk001",
    revision: 1,
  } as unknown as Task);
  const cmds = moreCommands(rt, (s: string) => s) as unknown as Record<
    string,
    { run: (a: unknown, ctx: { threadId: string | null }) => Promise<unknown> }
  >;
  const call = (routine: string, threadId: string | null) =>
    cmds["routine probe"]?.run(
      {
        positionals: { routine: [routine] },
        options: { probe: JSON.stringify(tgProbe(tg.path)) },
      },
      { threadId },
    );
  await call(id, "thr_wrk001");
  expect((await loadProbes(rt, "s")).probes.some((x) => x.routineId === id)).toBe(true);
  await expect(call("rt_oth001", "thr_wrk001")).rejects.toThrow("own routines");
  await expect(call(id, null)).rejects.toThrow("Only a worker of an agent");
  expect((await loadProbes(rt, "other")).probes).toHaveLength(0);
});
