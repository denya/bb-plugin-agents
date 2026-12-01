// B-164 (AGT-143): the transition table of lib/taskLife.ts. Each transition's
// fields and effects, so no end forgets a listener when it moves here.
import { expect, test } from "bun:test";
import {
  askQuestion,
  awaitCard,
  close,
  closeEnded,
  closeRoutedMessage,
  end,
  enqueue,
  failRouted,
  failWorker,
  finish,
  interrupted,
  markRunning,
  markStarting,
  newRevision,
  requeue,
  resume,
  revive,
  reviveForFollowup,
  startFailed,
  startRouted,
  stopLive,
  stopUnstarted,
} from "./taskLife.ts";
import type { Task } from "./types.ts";

const T0 = Date.parse("2026-12-01T12:00:00Z");
const base = (over: Partial<Task> = {}) =>
  ({
    ref: "t_aaaaaa",
    state: "running",
    revision: 3,
    wake: true,
    needsYou: { type: "question", text: "q" },
    result: null,
    threadId: "thr_1",
    eventCursor: 9,
    chain: { x: 1 },
    ...over,
  }) as unknown as Task;

test("transition table: state, fields and effects", () => {
  const rows: Array<[string, Task, (t: Task) => unknown, Partial<Task>, Record<string, unknown>]> =
    [
      [
        "stopUnstarted",
        base({ state: "queued", threadId: null }),
        (t) => stopUnstarted(t, T0),
        { state: "stopped", finishedAt: "2026-12-01T12:00:00.000Z" },
        {
          card: { event: "stopped", text: "" },
          drain: false,
          wake: false,
          routineSettle: false,
          returnText: null,
        },
      ],
      [
        "stopLive",
        base(),
        (t) => stopLive(t, T0),
        { state: "stopped", needsYou: null, stoppedByPlugin: false },
        {
          card: { event: "stopped", text: "" },
          drain: true,
          wake: false,
          routineSettle: false,
          returnText: null,
        },
      ],
      [
        "close",
        base({ state: "done" }),
        (t) => close(t, T0),
        { state: "closed", needsYou: null, chain: null, closedAt: "2026-12-01T12:00:00.000Z" },
        {
          card: { event: "closed", text: "" },
          drain: true,
          wake: false,
          routineSettle: false,
          returnText: null,
        },
      ],
      [
        "close routed",
        base({ state: "done" }),
        (t) => close(t, T0, true),
        { state: "closed" },
        { card: null, drain: false, wake: false, routineSettle: false, returnText: null },
      ],
      [
        "reviveForFollowup",
        base({ state: "done" }),
        (t) => reviveForFollowup(t, T0),
        { state: "running", needsYou: null, revision: 4, startedAt: "2026-12-01T12:00:00.000Z" },
        { card: null, drain: false, wake: false, routineSettle: false, returnText: null },
      ],
      [
        "requeue",
        base({
          state: "failed",
          threadId: null,
          result: { status: "failed", text: "x", turnId: null } as never,
        }),
        requeue,
        { state: "queued", revision: 4, result: null },
        { card: null, drain: true, wake: false, routineSettle: false, returnText: null },
      ],
      [
        "revive new thread",
        base({ state: "failed" }),
        (t) => revive(t, { newThread: true, note: "n" }),
        {
          state: "queued",
          threadId: null,
          eventCursor: 0,
          recoveryNote: "n",
          needsYou: null,
          finishedAt: null,
        },
        { card: null, drain: false, wake: false, routineSettle: false, returnText: null },
      ],
      [
        "end failed",
        base(),
        (t) => end(t, "failed", "boom", T0),
        { state: "failed", needsYou: null },
        {
          card: { event: "failed", text: "boom" },
          returnText: "boom",
          drain: true,
          wake: true,
          routineSettle: false,
        },
      ],
      [
        "end stopped (routine)",
        base({ routine: { id: "rt_x", run: "rn" } } as never),
        (t) => end(t, "stopped", "gone", T0),
        { state: "stopped" },
        {
          card: { event: "stopped", text: "gone" },
          returnText: null,
          drain: true,
          wake: true,
          routineSettle: true,
        },
      ],
    ];
  const q = { type: "approval", text: "Bash: ls", interactionId: "int_1" } as never;
  const n = { card: null, drain: false, wake: false, routineSettle: false, returnText: null };
  rows.push(
    [
      "failRouted",
      base({ state: "queued" }),
      (t) => failRouted(t, "no", T0),
      { state: "failed", result: { status: "failed", text: "no", turnId: null } as never },
      { ...n, card: { event: "failed", text: "no" } },
    ],
    ["enqueue", base({ state: "blocked" as never }), enqueue, { state: "queued" }, n],
    [
      "startRouted",
      base({ state: "queued" }),
      (t) => startRouted(t, T0),
      { state: "running", revision: 4 },
      { ...n, card: { event: "started", text: "" } },
    ],
    [
      "ask",
      base({ needsYou: null }),
      (t) => awaitCard(t, q),
      { state: "needs_you", needsYou: q },
      { ...n, card: { event: "needs_you", text: "Bash: ls" } },
    ],
    [
      "resume",
      base({ state: "needs_you" }),
      (t) => resume(t),
      { state: "running", needsYou: null, revision: 3 },
      { ...n, card: { event: "started", text: "" } },
    ],
    [
      "resume routed",
      base({ state: "needs_you" }),
      (t) => resume(t, true),
      { state: "running", revision: 4 },
      { ...n, card: { event: "started", text: "" } },
    ],
    [
      "closeRoutedMessage",
      base({ state: "done", finishedAt: null } as never),
      (t) => closeRoutedMessage(t, T0),
      { state: "closed", finishedAt: "2026-12-01T12:00:00.000Z", needsYou: null },
      { ...n, card: { event: "closed", text: "" } },
    ],
  );
  const res = (status: string, text: string) => ({ status, text, turnId: "u1" }) as never;
  rows.push(
    [
      "markStarting",
      base({ state: "queued" }),
      (t) => markStarting(t, "tk", T0),
      { state: "starting", spawnTicket: "tk", startedAt: "2026-12-01T12:00:00.000Z" },
      n,
    ],
    [
      "startFailed",
      base({ state: "starting", spawnTicket: "tk" } as never),
      (t) => startFailed(t, res("failed", "could not start"), T0),
      { state: "failed", spawnTicket: null, finishedAt: "2026-12-01T12:00:00.000Z" },
      { ...n, card: { event: "failed", text: "could not start" } },
    ],
    ["markRunning", base({ state: "starting" }), markRunning, { state: "running" }, n],
    [
      "newRevision",
      base({ state: "done", finishedAt: "x" } as never),
      (t) => newRevision(t, T0),
      { state: "running", revision: 4, finishedAt: null },
      { ...n, card: { event: "started", text: "" } },
    ],
    [
      "closeEnded",
      base({ state: "done" }),
      (t) => closeEnded(t, T0),
      { state: "closed", needsYou: null },
      { ...n, card: { event: "closed", text: "" }, drain: true },
    ],
    [
      "finish done",
      base(),
      (t) => finish(t, "done", res("done", "ok")),
      { state: "done", needsYou: null },
      {
        card: { event: "result", text: "ok" },
        returnText: null,
        drain: true,
        wake: true,
        routineSettle: false,
      },
    ],
    [
      "finish review",
      base(),
      (t) => finish(t, "review", res("unclassified", "hm")),
      { state: "review" },
      {
        card: { event: "review", text: "hm" },
        returnText: null,
        drain: true,
        wake: true,
        routineSettle: false,
      },
    ],
    [
      "finish failed",
      base(),
      (t) => finish(t, "failed", res("failed", "x")),
      { state: "failed" },
      {
        card: { event: "failed", text: "x" },
        returnText: "x",
        drain: true,
        wake: true,
        routineSettle: false,
      },
    ],
    [
      "askQuestion",
      base({ needsYou: null }),
      (t) =>
        askQuestion(t, res("question", "which?"), { type: "question", text: "which?" } as never),
      { state: "needs_you" },
      { ...n, card: { event: "needs_you", text: "which?" } },
    ],
    [
      "failWorker",
      base({ recovery: { x: 1 } } as never),
      failWorker,
      { state: "failed", needsYou: null, recovery: null },
      { ...n, drain: true, wake: true },
    ],
    [
      "interrupted by plugin",
      base({ stoppedByPlugin: true } as never),
      (t) => interrupted(t, "u1"),
      { state: "stopped", needsYou: null },
      { ...n, card: { event: "stopped", text: "" }, drain: true },
    ],
    [
      "interrupted",
      base(),
      (t) => interrupted(t, "u1"),
      { state: "failed", result: { status: "failed", text: "interrupted", turnId: "u1" } as never },
      {
        ...n,
        card: { event: "failed", text: "interrupted" },
        returnText: "interrupted",
        drain: true,
      },
    ],
  );
  for (const [name, t, fn, fields, fx] of rows) {
    const out = fn(t);
    expect({ name, ...t }).toMatchObject({ name, ...fields });
    expect({ name, ...(out as object) }).toEqual({ name, ...fx });
  }
});
