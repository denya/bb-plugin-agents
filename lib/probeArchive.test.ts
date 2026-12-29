import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { pushInbox } from "./inbox.ts";
import { fixtureClassifier, fixtureTrigger } from "./probe-fixtures.ts";
import {
  loadProbes,
  pendingOutcome,
  probeIO,
  probeRunSettled,
  saveProbes,
  setProbeApproval,
  sweepProbes,
} from "./probes.ts";
import { MINUTE } from "./routine-time.ts";
import { saveRoutine, settleRun, sweepRoutines } from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import { recordNone } from "./send.ts";
import type { EventRowLike } from "./turns.ts";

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

async function batch(size = 1) {
  const starts: string[] = [];
  const events: EventRowLike[] = [];
  const host = { status: "active", retries: 0, sends: 0 };
  const { rt, store, root } = await fakeRuntime({
    get: async ({ threadId }: { threadId: string }) => ({
      id: threadId,
      status: host.status,
      projectId: "proj_personal",
      environmentId: null,
    }),
    spawn: async ({ input }: { input: { text?: string }[] }) => {
      starts.push(input.map((item) => item.text).join("\n"));
      return { id: `thr_worker${starts.length}` };
    },
    events: {
      list: async ({ afterSeq }: { afterSeq: number }) => events.filter((e) => e.seq > afterSeq),
    },
    queuedMessages: { list: async () => [] },
    retry: async () => {
      host.retries++;
    },
    send: async () => {
      host.sends++;
      return { delivery: "sent" };
    },
  });
  runtime = rt;
  rt.settings.classifierModel = "codex/w";
  fixtureClassifier(rt);
  rt.onRoutineSettled = async (slug, task) => {
    await settleRun(rt, slug, task);
    await probeRunSettled(rt, slug, task);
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
      ...(size > 1 ? { sendSections: [{ section: "sec_1" }] } : {}),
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
  const record = () => store.require("s");
  startTurn(record().agent.frontDesk, null);
  const add = (i: number) =>
    pushInbox(root, "fixture", JSON.stringify({ key: `item-${i}`, text: `body-${i}` }), Date.now());
  const tick = async (minutes: number) => {
    setSystemTime(new Date(Date.now() + minutes * MINUTE));
    await sweepRoutines(rt);
    await sweepProbes(rt, Date.now(), true, true);
  };
  for (let i = 1; i <= size; i++) await add(i);
  await tick(0);
  await tick(1);
  const ref = record().tasks.tasks[0]!.ref;
  const task = () => store.task("s", ref)!;
  const probe = async () => (await loadProbes(rt, "s")).probes[0]!;
  const pending = (await probe()).pending!;
  expect(task().state).toBe("running");
  expect(pending.tracked).toBe(true);
  expect(pending.approval?.events).toHaveLength(size);
  expect(task().routine?.receipt?.events).toEqual(pending.approval!.events);
  const loseRow = async () => {
    expect(record().routines.runs.map((r) => r.id)).toEqual([pending.run]);
    record().routines.runs = [];
    await store.saveRoutines("s");
  };
  const gone = (why: "archived" | "deleted" | "missing" = "archived") =>
    store.run("s", () => rt.endGone("s", task(), why));
  const cards = () =>
    store
      .view("s")
      .flatMap((e) =>
        e.kind === "task" && e.task === ref && e.event === "stopped" ? [e.text] : [],
      );
  const reloadAndSweep = async () => {
    await store.loadAll();
    await tick(3);
    await tick(4);
    return probe();
  };
  return {
    rt,
    store,
    starts,
    events,
    host,
    record,
    task,
    probe,
    pending,
    loseRow,
    gone,
    cards,
    reloadAndSweep,
    add,
    tick,
  };
}

const reason = "Ended: its thread was archived.";
const counted = `${reason}\n\nMessages left unfinished: 1 of 1.`;

test("[S1] red archive before the sweep retires the lost run once across callbacks and reload", async () => {
  const w = await batch();
  await w.loseRow();
  await w.gone();
  await w.gone("deleted");
  await w.store.loadAll();
  await w.gone("missing");
  const p = await w.reloadAndSweep();
  expect(w.cards()).toEqual([counted]);
  expect(w.task().state).toBe("stopped");
  expect(w.task().threadId).toBeNull();
  expect(w.task().routine?.receipt?.stopRevision).toBeUndefined();
  expect(w.record().routines.routines[0]?.failures).toBe(0);
  expect(w.starts).toHaveLength(1);
  expect(w.record().routines.runs).toEqual([]);
  expect(p.pending).toBeNull();
  expect(p.queue).toEqual([]);
});

test("[S1] red partial outcomes count once and only newer input reaches the next worker", async () => {
  const w = await batch(2);
  await recordNone(w.rt, w.task().threadId!, {
    events: [w.pending.approval!.events[0]!],
    reason: "skip",
  });
  await w.add(3);
  await w.tick(1);
  expect((await w.probe()).queue).toHaveLength(3);
  await w.loseRow();
  await w.store.loadAll();
  await w.gone();
  expect(w.cards()).toEqual([`${reason}\n\nMessages left unfinished: 1 of 2.`]);
  expect((await w.probe()).queue?.map((q) => q.id)).toEqual(["inbox:fixture|item-3"]);
  const p = await w.reloadAndSweep();
  expect(w.starts).toHaveLength(2);
  expect(w.starts[1]).toContain("body-3");
  expect(w.starts[1]).not.toContain("body-1");
  expect(w.starts[1]).not.toContain("body-2");
  expect(p.queue?.map((q) => q.id)).toEqual(["inbox:fixture|item-3"]);
});

test("[S1] red counted archive survives reload between card and settlement even with all outcomes", async () => {
  const w = await batch(2);
  await recordNone(w.rt, w.task().threadId!, { events: "all", reason: "skip" });
  await w.loseRow();
  w.rt.onRoutineSettled = null;
  await w.gone();
  expect((await w.probe()).pending?.run).toBe(w.pending.run);
  const p = await w.reloadAndSweep();
  expect(w.cards()).toEqual([`${reason}\n\nAll 2 messages have a recorded outcome.`]);
  expect(w.starts).toHaveLength(1);
  expect(p.queue).toEqual([]);
  expect(p.pending).toBeNull();
});

test("[S1] red the row can disappear after the archive card but before the queue check", async () => {
  const w = await batch();
  w.rt.onRoutineSettled = null;
  await w.gone();
  await w.loseRow();
  await w.reloadAndSweep();
  expect(w.cards()).toEqual([counted]);
  expect(w.starts).toHaveLength(1);
});

test("[S1] keep archive with its run row reports once without a user Stop", async () => {
  const w = await batch();
  await w.gone();
  await w.reloadAndSweep();
  expect(w.record().routines.runs.map((r) => r.status)).toEqual(["reported"]);
  expect(w.task().routine?.receipt?.stopRevision).toBeUndefined();
  expect(w.cards()).toEqual([counted]);
  expect(w.starts).toHaveLength(1);
});

test("[S1] keep a sweep while the thread is attached already releases the lost run", async () => {
  const w = await batch();
  await w.loseRow();
  await w.tick(1);
  expect((await w.probe()).pending).toBeNull();
  expect(w.task().state).toBe("running");
  await w.gone();
  await w.reloadAndSweep();
  expect(w.cards()).toEqual([counted]);
  expect(w.starts).toHaveLength(1);
});

for (const why of ["deleted", "missing"] as const) {
  test(`[S1] keep ${why} without a row does not establish an archive`, async () => {
    const w = await batch();
    await w.loseRow();
    await w.gone(why);
    await w.reloadAndSweep();
    expect(w.starts).toHaveLength(2);
    expect(w.starts[1]).toContain("body-1");
  });
}

test("[S1] keep a legacy archive without a receipt or tracked pending retains the input", async () => {
  const w = await batch();
  delete w.task().routine!.receipt;
  delete w.pending.tracked;
  await w.store.saveTasks("s");
  await saveProbes(w.rt, "s");
  await w.loseRow();
  await w.store.loadAll();
  await w.gone();
  await w.reloadAndSweep();
  expect(w.cards()).toEqual([reason]);
  expect(w.starts[1]).toContain("body-1");
});

test("[S1] keep an unreadable outcome store cannot silently retire an uncounted batch", async () => {
  const w = await batch();
  await w.loseRow();
  await writeFile(join(w.store.root, "delivery.sqlite"), "broken".repeat(40));
  await w.gone();
  expect(w.cards()).toEqual([reason]);
  expect((await w.probe()).queue?.map((q) => q.id)).toEqual(["inbox:fixture|item-1"]);
});

test("[S1] keep a saved stop without its archive card leaves the messages recoverable", async () => {
  const w = await batch();
  await w.loseRow();
  const append = w.store.append.bind(w.store);
  w.store.append = async (slug, entry) => {
    if (typeof entry !== "function" && entry.kind === "task" && entry.event === "stopped")
      throw Error("card write failed");
    return append(slug, entry);
  };
  await expect(w.gone()).rejects.toThrow("card write failed");
  w.store.append = append;
  await w.reloadAndSweep();
  expect(w.task().state).toBe("stopped");
  expect(w.cards()).toEqual([]);
  expect(w.starts[1]).toContain("body-1");
});

test("[S1] keep an archive cannot settle another run, revision or untracked pending", async () => {
  const w = await batch();
  await w.loseRow();
  w.rt.onRoutineSettled = null;
  await w.gone();
  expect(w.cards()).toEqual([counted]);
  expect(pendingOutcome(w.rt, "s", { ...w.pending, run: "run_other" })).toBe("drop");
  expect(pendingOutcome(w.rt, "s", { ...w.pending, tracked: undefined })).toBe("drop");
  expect(pendingOutcome(w.rt, "s", { ...w.pending, queueBatch: undefined })).toBe("drop");
  w.task().routine!.run = "run_other";
  expect(pendingOutcome(w.rt, "s", { ...w.pending, run: "run_other" })).toBe("drop");
  w.task().routine!.run = w.pending.run;
  w.task().revision++;
  expect(pendingOutcome(w.rt, "s", w.pending)).toBe("drop");
});

test("[S1] keep a crashed worker retries its own turn with the batch still pinned", async () => {
  const w = await batch();
  w.host.status = "error";
  await w.store.run("s", () => w.rt.watchTasks("s"));
  expect(w.host.retries).toBe(1);
  expect(w.task().recovery?.step).toBe("retry");
  expect((await w.probe()).pending?.run).toBe(w.pending.run);
  expect(w.starts).toHaveLength(1);
});

for (const restart of [true, false]) {
  test(`[S1] keep ${restart ? "host restart continues" : "transient provider failure waits"} within the run`, async () => {
    const w = await batch();
    const scope = { kind: "turn", turnId: "turn_1" };
    w.events.push({ seq: 1, type: "turn/started", scope });
    if (restart) {
      w.events.push(
        { seq: 2, type: "turn/completed", scope, data: { status: "interrupted" } },
        { seq: 3, type: "system/error", data: { message: "host daemon disconnected" } },
      );
    } else {
      w.events.push(
        {
          seq: 2,
          type: "provider/error",
          scope,
          data: { errorInfo: { category: "network" }, message: "network" },
        },
        { seq: 3, type: "turn/completed", scope, data: { status: "failed" } },
      );
      w.host.status = "error";
    }
    await w.store.run("s", () => w.rt.processThread("s", w.task().threadId!));
    if (restart) expect(w.host.sends).toBe(1);
    else expect(w.task().recovery).toMatchObject({ cause: "transient", step: "wait" });
    expect(w.task().state).toBe("running");
    expect((await w.probe()).pending?.run).toBe(w.pending.run);
    expect(w.starts).toHaveLength(1);
  });
}
