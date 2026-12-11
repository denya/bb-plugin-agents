// AGT-501: one work, one result. A provider (Claude Code) wakes a worker's
// thread by itself when a background task ends; such a turn carries no
// request. Seen 2026-12-10: two background tasks, an interim «checking again
// in a minute», then two results and two returns from one piece of work.

import { afterEach, expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import type { Runtime } from "./runtime.ts";
import { backgroundHold, type EventRowLike } from "./turns.ts";
import type { Task, TaskEntry } from "./types.ts";

type ThreadDto = Parameters<Runtime["onThreadActive"]>[0];

const live: Runtime[] = [];
afterEach(() => {
  for (const rt of live.splice(0)) rt.dispose();
});

const T = "thr_w_aaaaaa";
const iso = (ms: number) => new Date(ms).toISOString();

async function setup() {
  const rows: EventRowLike[] = [];
  const made = await fakeRuntime({
    events: {
      list: async (a: { afterSeq?: string; types?: string[]; order?: string }) => {
        const out = rows.filter(
          (r) => r.seq > Number(a.afterSeq ?? 0) && (!a.types?.length || a.types.includes(r.type)),
        );
        return a.order === "desc" ? out.reverse() : out;
      },
    },
    storageLocation: async () => ({ storageRootPath: null }),
    queuedMessages: { list: async () => [] },
    send: async () => ({ delivery: "sent" }),
  });
  const { rt } = made;
  live.push(rt);
  const pushes: string[] = [];
  rt.notify = (async (_slug: string, _task: Task, text: string) => {
    pushes.push(text);
  }) as Runtime["notify"];
  const task = {
    ref: "t_aaaaaa",
    title: "Pause the VM",
    kind: "text",
    where: { mode: "scratch" },
    state: "running",
    threadId: T,
    modelLabel: "m",
    brief: "",
    lastInstruction: null,
    revision: 1,
    eventCursor: 0,
    needsYou: null,
    result: null,
    stoppedByPlugin: false,
    createdAt: iso(Date.now()),
    startedAt: iso(Date.now()),
    finishedAt: null,
    closedAt: null,
  } as unknown as Task;
  rt.store.require("s").tasks.tasks.push(task);
  rt.roles.set(T, { slug: "s", role: "worker", ref: task.ref });
  let seq = 0;
  const at = (ms?: number) => iso(ms ?? Date.now());
  const ev = {
    request: (origin: string | null = "agents") =>
      rows.push({
        seq: ++seq,
        type: "client/turn/requested",
        scope: { kind: "thread" },
        data: { originPluginId: origin, input: [] },
      }),
    start: (id: string) =>
      rows.push({
        seq: ++seq,
        type: "turn/started",
        scope: { kind: "turn", turnId: id },
        data: {},
      }),
    say: (id: string, text: string) =>
      rows.push({
        seq: ++seq,
        type: "item/completed",
        scope: { kind: "turn", turnId: id },
        data: { item: { type: "agentMessage", text } },
      }),
    end: (id: string, ms?: number) =>
      rows.push({
        seq: ++seq,
        type: "turn/completed",
        createdAt: at(ms),
        scope: { kind: "turn", turnId: id },
        data: { status: "completed" },
      }),
    bgStart: (turn: string, item: string) =>
      rows.push({
        seq: ++seq,
        type: "item/started",
        scope: { kind: "turn", turnId: turn },
        data: { item: { type: "backgroundTask", id: item, status: "pending" } },
      }),
    bgEnd: (item: string, ms?: number) =>
      rows.push({
        seq: ++seq,
        type: "item/backgroundTask/completed",
        createdAt: at(ms),
        scope: { kind: "thread" },
        data: { item: { type: "backgroundTask", id: item, status: "completed" } },
      }),
    tool: (turn: string) =>
      rows.push({
        seq: ++seq,
        type: "item/started",
        scope: { kind: "turn", turnId: turn },
        data: { item: { type: "commandExecution", id: `cmd${seq}` } },
      }),
  };
  const turn = (id: string, text: string, opts: { request?: string | null | false } = {}) => {
    if (opts.request !== false) ev.request(opts.request ?? "agents");
    ev.start(id);
    ev.say(id, text);
    ev.end(id);
  };
  const settle = () => rt.processThread("s", T);
  const active = async () => {
    rt.onThreadActive({ id: T } as ThreadDto);
    await made.store.run("s", async () => {});
  };
  const cards = () =>
    rt.store.view("s").filter((e): e is TaskEntry => e.kind === "task" && e.task === task.ref);
  const told = () => cards().filter((e) => ["result", "review", "failed"].includes(e.event));
  return { ...made, rows, task, ev, turn, settle, active, cards, told, pushes };
}

const DONE_1 =
  "STATUS: done\nThe VM is paused with its state saved to disk; a minute later it is still paused. No other machine runs.";
const DONE_2 =
  "STATUS: done\nThe VM is paused, state saved to disk, and nobody woke it within a minute. The other three are off.";

test("the reported case: interim turn held, then one result and one push for three turns", async () => {
  const w = await setup();
  // t1: two background tasks start, the turn ends with interim text.
  w.ev.request();
  w.ev.start("t1");
  w.ev.bgStart("t1", "bg1");
  w.ev.bgStart("t1", "bg2");
  w.ev.say("t1", "Checking the state again in a minute.");
  w.ev.end("t1");
  await w.settle();
  expect(w.task.state).toBe("running");
  expect(w.told()).toHaveLength(0);
  expect(w.task.eventCursor).toBe(0);
  // The watchdog sees an idle thread with no result: a held turn is not nudged.
  await w.rt.watchTasks("s", Date.now() + 5 * 60_000);
  expect(w.task.attempts ?? []).toHaveLength(0);
  expect(w.task.state).toBe("running");

  // bg1 ends: the provider wakes the thread (no request) and t2 runs.
  w.ev.bgEnd("bg1");
  w.ev.start("t2");
  await w.active();
  expect(w.task.revision).toBe(1);
  await w.settle();
  expect(w.told()).toHaveLength(0);

  // bg2 ends inside t2; t2 ends with the result.
  w.ev.bgEnd("bg2");
  w.ev.say("t2", DONE_1);
  w.ev.end("t2");
  await w.settle();
  expect(w.task.state).toBe("done");
  expect(w.told()).toHaveLength(1);
  expect(w.pushes).toHaveLength(1);

  // bg2's own wake: t3, no request, a restatement.
  w.ev.start("t3");
  await w.active();
  expect(w.task.state).toBe("done");
  expect(w.task.revision).toBe(1);
  w.ev.say("t3", DONE_2);
  w.ev.end("t3");
  await w.settle();
  expect(w.task.state).toBe("done");
  expect(w.told()).toHaveLength(1);
  expect(w.cards().filter((e) => e.event === "started")).toHaveLength(0);
  expect(w.pushes).toHaveLength(1);
  // The shown result is the newer restatement, not two texts.
  expect(w.told()[0]?.text).toContain("nobody woke it");
  expect(w.told()[0]?.text).not.toContain("a minute later it is still paused");
  expect(w.task.result?.text).toContain("nobody woke it");
  // Read again: nothing more.
  await w.settle();
  expect(w.told()).toHaveLength(1);
});

test("an unrequested turn: a short new fact is added to the shown result, anything else dropped", async () => {
  const w = await setup();
  w.turn("t1", DONE_1);
  await w.settle();
  w.turn("t2", "STATUS: done\nAlso: disk 80% full.", { request: false });
  await w.settle();
  expect(w.told()).toHaveLength(1);
  expect(w.told()[0]?.text).toContain("still paused");
  expect(w.told()[0]?.text).toContain("disk 80% full");
  expect(w.pushes).toHaveLength(1);
  // Without STATUS: done (a bare line, a failure) it changes nothing.
  w.turn("t3", "Background command finished.", { request: false });
  await w.settle();
  w.turn("t4", "STATUS: failed\nsomething", { request: false });
  await w.settle();
  expect(w.task.state).toBe("done");
  expect(w.told()).toHaveLength(1);
  expect(w.told()[0]?.text).toContain("disk 80% full");
});

test("AGT-515: an amended result keeps its whole text: no forward of the text from before", async () => {
  const w = await setup();
  const long = `STATUS: done\n${"A line of the first report.\n\n".repeat(800)}FIRST-TAIL`;
  w.turn("t1", long);
  await w.settle();
  expect(w.task.result?.fullText).toContain("FIRST-TAIL");
  // A short addition: the whole text keeps its end and gets the new fact.
  w.turn("t2", "STATUS: done\nAlso: disk 80% full.", { request: false });
  await w.settle();
  expect(w.task.result?.fullText).toContain("FIRST-TAIL");
  expect(w.task.result?.fullText).toContain("disk 80% full");
  // A restatement short enough to be whole: nothing stale is left behind.
  w.turn("t3", `STATUS: done\n${"Restated in full.\n\n".repeat(900)}SECOND`, {
    request: false,
  });
  await w.settle();
  expect(w.task.result?.text).toContain("SECOND");
  expect(w.task.result?.fullText).toBeUndefined();
});

test("a real follow-up still gives a new revision and a new result", async () => {
  for (const origin of ["agents", null]) {
    const w = await setup();
    w.turn("t1", DONE_1);
    await w.settle();
    // The plugin's follow-up or the user's own message in the thread.
    w.ev.request(origin);
    w.ev.start("t2");
    await w.active();
    expect(w.task.state).toBe("running");
    expect(w.task.revision).toBe(2);
    w.ev.say("t2", "STATUS: done\nResumed it again.");
    w.ev.end("t2");
    await w.settle();
    expect(w.told()).toHaveLength(2);
    expect(w.pushes).toHaveLength(2);
  }
});

test("only a turn without STATUS waits: STATUS: done with a task running, or no background task, goes on", async () => {
  const w = await setup();
  w.ev.request();
  w.ev.start("t1");
  w.ev.bgStart("t1", "bg1");
  w.ev.say("t1", DONE_1);
  w.ev.end("t1");
  await w.settle();
  expect(w.task.state).toBe("done");
  expect(w.told()).toHaveLength(1);
  // Plain tool starts are no background task: a turn without STATUS goes to review.
  {
    const w = await setup();
    w.ev.request();
    w.ev.start("t1");
    w.ev.tool("t1");
    w.ev.say("t1", "Here is what I found.");
    w.ev.end("t1");
    await w.settle();
    expect(w.task.state).toBe("review");
    expect(w.told()).toHaveLength(1);
  }
});

test("backgroundHold: open, superseded, waking, and the caps", () => {
  const now = Date.parse("2026-12-10T22:10:00.000Z");
  const turnRows = (endMs: number, extra: EventRowLike[] = []): EventRowLike[] => [
    { seq: 1, type: "turn/started", scope: { kind: "turn", turnId: "t1" }, data: {} },
    {
      seq: 5,
      type: "turn/completed",
      createdAt: iso(endMs),
      scope: { kind: "turn", turnId: "t1" },
      data: {},
    },
    ...extra,
  ];
  const bgStart: EventRowLike = {
    seq: 2,
    type: "item/started",
    scope: { kind: "turn", turnId: "t1" },
    data: { item: { type: "backgroundTask", id: "b" } },
  };
  const bgEnd = (seq: number, ms: number): EventRowLike => ({
    seq,
    type: "item/backgroundTask/completed",
    createdAt: iso(ms),
    scope: { kind: "thread" },
    data: { item: { type: "backgroundTask", id: "b" } },
  });
  const t1 = { turnId: "t1", seq: 5 };
  // No background task: as today.
  expect(backgroundHold(turnRows(now), [], t1, false, now)).toBe("go");
  // Ended before the turn did: as today.
  expect(backgroundHold(turnRows(now), [bgStart, bgEnd(3, now)], t1, false, now)).toBe("go");
  // Still running: hold, until 30 minutes have passed.
  expect(backgroundHold(turnRows(now - 60_000), [bgStart], t1, false, now)).toBe("hold");
  expect(backgroundHold(turnRows(now - 31 * 60_000), [bgStart], t1, false, now)).toBe("go");
  // A later turn ended: that one speaks.
  expect(backgroundHold(turnRows(now), [bgStart], t1, true, now)).toBe("skip");
  // A later turn started and still runs: hold.
  const wake: EventRowLike = {
    seq: 7,
    type: "turn/started",
    scope: { kind: "turn", turnId: "t2" },
    data: {},
  };
  expect(
    backgroundHold(
      turnRows(now - 120_000, [wake]),
      [bgStart, bgEnd(6, now - 90_000)],
      t1,
      false,
      now,
    ),
  ).toBe("hold");
  // Ended just now, the wake not yet seen: wait a minute for it, then go.
  expect(backgroundHold(turnRows(now), [bgStart, bgEnd(6, now - 5_000)], t1, false, now)).toBe(
    "hold",
  );
  expect(backgroundHold(turnRows(now), [bgStart, bgEnd(6, now - 70_000)], t1, false, now)).toBe(
    "go",
  );
});
