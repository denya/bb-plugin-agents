import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { pushInbox } from "./inbox.ts";
import { fixtureClassifier, fixtureTrigger } from "./probe-fixtures.ts";
import {
  loadProbes,
  probeIO,
  probeRunSettled,
  saveProbes,
  setProbeApproval,
  stopAllProbes,
  sweepProbes,
} from "./probes.ts";
import { MINUTE } from "./routine-time.ts";
import { saveRoutine, settleRun, sweepRoutines } from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import { recordNone } from "./send.ts";
import { end } from "./taskLife.ts";
import { markRevived, stopTask } from "./tasks.ts";
import type { TaskEntry } from "./types.ts";

const watch = probeIO.watch;
let runtime: Runtime;
beforeEach(() => {
  setSystemTime(new Date("2026-12-01T10:00:00Z"));
  probeIO.watch = false;
});
afterEach(() => {
  runtime?.dispose();
  probeIO.watch = watch;
  setSystemTime();
});

async function batch(count = 1, send = false) {
  const starts: string[] = [];
  const host = { status: "active", stop: async () => {}, wait: async () => {} };
  const { rt, store, root } = await fakeRuntime({
    get: async ({ threadId }: { threadId: string }) => ({
      id: threadId,
      status: host.status,
      projectId: "proj_personal",
      environmentId: null,
    }),
    spawn: async ({ input }: { input: { text?: string }[] }) => {
      host.status = "active";
      starts.push(input.map((item) => item.text).join("\n"));
      return { id: `thr_worker${starts.length}` };
    },
    queuedMessages: { list: async () => [] },
    stop: async () => {
      await host.stop();
      host.status = "idle";
    },
    wait: () => host.wait(),
  });
  runtime = rt;
  rt.settings.classifierModel = "codex/w";
  fixtureClassifier(rt);
  rt.onRoutineSettled = async (slug, task) => {
    await settleRun(rt, slug, task);
    await probeRunSettled(rt, slug, task);
  };
  const record = () => store.require("s");
  const add = (i: number) =>
    pushInbox(root, "fixture", JSON.stringify({ key: `item-${i}`, text: `body-${i}` }), Date.now());
  const tick = async (minutes: number) => {
    setSystemTime(new Date(Date.now() + minutes * MINUTE));
    await sweepRoutines(rt);
    await sweepProbes(rt, Date.now(), true, true);
  };
  await userTurn(store);
  const at = Date.now() - 4 * MINUTE;
  const saved = await saveRoutine(
    rt,
    "s",
    {
      title: "Watch",
      label: "Check fixture",
      when: { type: "hook" },
      brief: "Check the selected messages.",
      ...(send ? { sendSections: [{ section: "sec_1" }] } : {}),
      probe: {
        trigger: fixtureTrigger,
        sources: [{ kind: "inbox", name: "fixture" }],
        everyMinutes: 1,
      },
    },
    at,
  );
  if (!("id" in saved)) throw Error("routine not saved");
  await setProbeApproval(rt, "s", saved.id, true, "all", at);
  startTurn(record().agent.frontDesk, null);
  for (let i = 1; i <= count; i++) await add(i);
  await tick(0);
  await tick(1);
  const task = record().tasks.tasks[0]!;
  const probe = (await loadProbes(rt, "s")).probes[0]!;
  expect(task.state).toBe("running");
  expect(probe.pending?.approval?.events).toHaveLength(count);
  expect(probe.pending?.tracked).toBe(true);
  expect(task.routine?.receipt?.events).toEqual(probe.pending?.approval?.events);
  const cards = () =>
    store
      .view("s")
      .filter(
        (e): e is TaskEntry => e.kind === "task" && e.task === task.ref && e.event === "stopped",
      );
  const stop = (byUser: boolean) => store.run("s", () => stopTask(rt, "s", task.ref, { byUser }));
  return { rt, store, host, starts, task, probe, record, cards, stop, tick, add };
}

type Batch = Awaited<ReturnType<typeof batch>>;

// Let each call release the agent lock in threads.wait, then resume one at a time.
function holdWait(w: Batch) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  w.host.wait = () => {
    entered.resolve();
    return release.promise;
  };
  return { entered: entered.promise, release: release.resolve };
}

async function overlap(w: Batch, global: boolean, userFirst: boolean) {
  w.rt.settings.probesStopped = global;
  const first = holdWait(w);
  const plugin = global ? stopAllProbes(w.rt) : w.stop(false);
  await first.entered;
  const second = holdWait(w);
  const user = w.stop(true);
  await second.entered;
  (userFirst ? second : first).release();
  await (userFirst ? user : plugin);
  (userFirst ? first : second).release();
  await Promise.all([plugin, user]);
  w.rt.settings.probesStopped = false;
}

function committed(w: Batch) {
  expect(w.task.state).toBe("stopped");
  expect(w.task.routine?.receipt?.stopRevision).toBe(w.task.revision);
  expect(w.probe.pending).toBeNull();
  expect(w.record().routines.runs[0]?.status).toBe("skipped");
  expect(w.record().routines.routines[0]?.failures).toBe(0);
  expect(w.cards().map((c) => c.text)).toEqual(["Messages left unfinished: 1 of 1."]);
}

test("[S1] red plugin wait finishes first, the stopped batch never starts again", async () => {
  const w = await batch();
  await overlap(w, false, false);
  await w.tick(3);
  await w.tick(4);
  expect(w.starts).toHaveLength(1);
  committed(w);
});

test("[S1] red global stop returns first, only newer input runs after reload", async () => {
  const w = await batch();
  await w.add(2);
  await w.tick(1);
  expect(w.probe.queue).toHaveLength(2);
  await overlap(w, true, false);
  committed(w);
  expect(w.probe.queue?.map((q) => q.id)).toEqual(["inbox:fixture|item-2"]);
  await w.store.loadAll();
  await w.tick(3);
  await w.tick(4);
  expect(w.starts).toHaveLength(2);
  expect(w.starts[1]).toContain("body-2");
  expect(w.starts[1]).not.toContain("body-1");
});

test("[S1] keep user wait finishes first, the later plugin return adds no card", async () => {
  const w = await batch();
  await overlap(w, false, true);
  committed(w);
  await w.tick(3);
  await w.tick(4);
  expect(w.starts).toHaveLength(1);
});

test("[S1] keep plugin stop alone leaves the batch for normal reconciliation", async () => {
  const w = await batch();
  await w.stop(false);
  expect(w.probe.pending?.run).toBe(w.task.routine!.run);
  expect(w.cards().map((c) => c.text)).toEqual([undefined]);
  await w.tick(3);
  await w.tick(4);
  expect(w.starts).toHaveLength(2);
  expect(w.starts[1]).toContain("body-1");
});

test("[S1] keep a refused user Stop cannot promote the waiting plugin stop", async () => {
  const w = await batch();
  const gate = holdWait(w);
  const plugin = w.stop(false);
  await gate.entered;
  w.host.stop = async () => {
    throw Error("refused");
  };
  await expect(w.stop(true)).rejects.toThrow("refused");
  gate.release();
  await plugin;
  expect(w.task.routine?.receipt?.stopRevision).toBeUndefined();
  expect(w.cards().map((c) => c.text)).toEqual([undefined]);
  await w.tick(3);
  await w.tick(4);
  expect(w.starts).toHaveLength(2);
});

test("[S1] keep global stop alone allows the batch to run once probes resume", async () => {
  const w = await batch();
  w.rt.settings.probesStopped = true;
  expect(await stopAllProbes(w.rt)).toBe(1);
  expect(w.task.routine?.receipt?.stopRevision).toBeUndefined();
  expect(w.cards().map((c) => c.text)).toEqual([undefined]);
  w.rt.settings.probesStopped = false;
  await w.tick(3);
  await w.tick(4);
  expect(w.starts).toHaveLength(2);
  expect(w.starts[1]).toContain("body-1");
});

async function loseRow(w: Batch) {
  const file = w.record().routines;
  expect(file.runs.map((r) => r.id)).toEqual([w.task.routine!.run]);
  file.runs = [];
  await w.store.saveRoutines("s");
}

const archived = "Ended: its thread was archived.";
async function archive(w: Batch) {
  const failures = w.record().routines.routines[0]!.failures;
  const task = w.store.task("s", w.task.ref)!;
  await w.store.run("s", () => w.rt.endGone("s", task, "archived"));
  expect(task.state).toBe("stopped");
  expect(w.record().routines.runs).toEqual([]);
  expect(w.record().routines.routines[0]?.failures).toBe(failures);
  expect(w.store.view("s").filter((e) => e.kind === "notice" && e.level === "error")).toEqual([]);
  return w.cards().map((c) => c.text);
}

test("[S2] red archive after losing only the run row counts once on the same card", async () => {
  const w = await batch();
  await loseRow(w);
  await archive(w);
  await w.store.loadAll();
  expect(await archive(w)).toEqual([`${archived}\n\nMessages left unfinished: 1 of 1.`]);
});

test("[S2] red after reload the missing row still allows a partial count from recorded outcomes", async () => {
  const w = await batch(2, true);
  await recordNone(w.rt, w.task.threadId!, {
    events: [w.probe.pending!.approval!.events[0]!],
    reason: "skip",
  });
  await loseRow(w);
  await w.store.loadAll();
  expect(await archive(w)).toEqual([`${archived}\n\nMessages left unfinished: 1 of 2.`]);
});

test("[S2] red a sweep before archive releases pending but the receipt still shows zero left", async () => {
  const w = await batch(1, true);
  await recordNone(w.rt, w.task.threadId!, { events: "all", reason: "skip" });
  await loseRow(w);
  await sweepProbes(w.rt, Date.now(), true, true);
  expect(w.probe.pending).toBeNull();
  expect(w.task.state).toBe("running");
  expect(await archive(w)).toEqual([`${archived}\n\nAll 1 messages have a recorded outcome.`]);
});

test("[S2] keep a legacy task without a receipt gets only the archive reason", async () => {
  const w = await batch();
  delete w.task.routine!.receipt;
  delete w.probe.pending!.tracked;
  await w.store.saveTasks("s");
  await saveProbes(w.rt, "s");
  await loseRow(w);
  await w.store.loadAll();
  await loadProbes(w.rt, "s");
  expect(await archive(w)).toEqual([archived]);
});

test("[S2] keep losing a settled row cannot count a stopped batch again on follow-up", async () => {
  const w = await batch();
  await w.stop(true);
  await markRevived(w.rt, "s", w.task);
  await loseRow(w);
  expect(await archive(w)).toEqual(["Messages left unfinished: 1 of 1.", archived]);
});

test("[S2] keep losing a failed row cannot repeat the failed card's count on follow-up", async () => {
  const w = await batch();
  await w.store.run("s", () =>
    w.rt.runEffects("s", w.task, end(w.task, "failed", "failed"), "failure"),
  );
  const failure = w.store
    .view("s")
    .find((e) => e.kind === "task" && e.task === w.task.ref && e.event === "failed");
  expect(failure?.kind === "task" && failure.text).toContain("Messages left unfinished: 1 of 1.");
  await markRevived(w.rt, "s", w.task);
  await loseRow(w);
  expect(await archive(w)).toEqual([archived]);
});

test("[S2] keep unreadable outcomes leave the archive reason intact without a guessed count", async () => {
  const w = await batch();
  await loseRow(w);
  await writeFile(join(w.store.root, "delivery.sqlite"), "broken".repeat(40));
  expect(await archive(w)).toEqual([archived]);
});
