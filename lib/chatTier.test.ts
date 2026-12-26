// AGT-556: the two layers of an agent's chat. Synthetic data only.

import { expect, test } from "bun:test";
import {
  chatTier,
  feedPlan,
  latestTaskEntries,
  oneLineResult,
  READING_MAX_MS,
  readingNow,
  runsNow,
  type TierTask,
  tierContext,
} from "./chatTier.ts";
import { answerPage, markAnswers } from "./oneAnswer.ts";
import {
  cardRequest,
  cardResult,
  endedReturn,
  markSuperseded,
  peerFold,
  withoutLate,
} from "./peerLine.ts";
import type { PublicEntry, TaskEntry } from "./types.ts";
import { countsForUnread } from "./unread.ts";
import { shownResult } from "./verdictLine.ts";

const DAY = "2026-12-16";
const at = (hm: string) => `${DAY}T${hm}:00.000Z`;
const id = (n: number) => `c_${String(n).padStart(6, "0")}`;

const you = (n: number, hm: string, text = "Please switch the models back."): PublicEntry =>
  ({
    id: id(n),
    ts: at(hm),
    kind: "user",
    text,
    sender: { kind: "user" },
    replyTo: null,
  }) as PublicEntry;

const work = (
  n: number,
  hm: string,
  task: string,
  event: TaskEntry["event"],
  over: Partial<TaskEntry> = {},
): TaskEntry => ({
  id: id(n),
  ts: at(hm),
  kind: "task",
  task,
  thread: `thr_${task}`,
  event,
  title: `Work ${task}`,
  model: "",
  audience: "user",
  ...over,
});

const reply = (n: number, hm: string, over: Record<string, unknown> = {}): PublicEntry =>
  ({
    id: id(n),
    ts: at(hm),
    kind: "agent",
    text: "Both models work.",
    audience: "user",
    ...over,
  }) as PublicEntry;

const relay = (n: number, hm: string, over: Record<string, unknown> = {}): PublicEntry =>
  ({
    id: id(n),
    ts: at(hm),
    kind: "relay",
    dir: "in",
    peer: "scout",
    text: "Checked the list, nothing new.",
    title: null,
    exchange: "x_1",
    ...over,
  }) as PublicEntry;

const state = (s: TierTask["state"]): TierTask => ({
  state: s,
  interactionId: null,
  needsDismissed: false,
});
const tasks = (m: Record<string, TierTask["state"]>) =>
  new Map(Object.entries(m).map(([ref, s]) => [ref, state(s)]));
const page = (entries: PublicEntry[]) => answerPage(markAnswers(entries));
const tierOf = (e: PublicEntry, entries: PublicEntry[], t: Map<string, TierTask>) =>
  chatTier(e, tierContext(e, { tasks: t, latestOfTask: latestTaskEntries(entries) }));

const exchange = { id: "x_1", asker: "desk", depth: 1, chain: ["desk"] };
const pointer = (n: number, hm: string, over: Record<string, unknown> = {}): PublicEntry =>
  ({
    id: id(n),
    ts: at(hm),
    kind: "user",
    text: "Card ABC-12: «Hub» — CHANGES. 1. [high] the header overlaps. Look: bb tasks show ABC-12.",
    sender: {
      kind: "agent",
      slug: "hub",
      exchange: { ...exchange, origin: "user" },
      ping: "hub>desk#ABC-12",
      returnOf: { kind: "result", title: "Review ABC-12" },
    },
    replyTo: null,
    ...over,
  }) as PublicEntry;

test("acceptance 5: the screenshot window is 7 rows; the folded blocks keep all 18 entries", () => {
  const routine = { root: "run:r1", revision: 1 };
  const entries = page([
    // An earlier run of the same routine thread: its block stays where it was.
    work(1, "03:00", "t_rout", "result", { text: "Night report.", answer: routine }),
    reply(2, "03:03", { answer: { root: "run:r1", source: id(1) }, text: "Night: all quiet." }),
    you(10, "14:06"),
    work(11, "14:06", "t_rout", "started"),
    you(12, "14:06", "And the workers?"),
    work(13, "14:07", "t_long", "started"),
    work(14, "14:08", "t_rout", "result", { text: "Switched both.", answer: routine }),
    relay(15, "14:08"),
    reply(16, "14:09", { answer: { root: "run:r1", source: id(14) } }),
    relay(17, "14:10", { dir: "out" }),
    work(18, "14:11", "t_ask", "needs_you", {
      needsType: "question",
      text: "Switch every chat?",
      audience: "action",
      settled: { how: "answered", by: "you", at: at("14:11") },
      choice: {
        id: "ch_1",
        question: "Switch every chat?",
        options: [{ label: "Allow", consent: true }, { label: "No" }],
        action: "switch the models",
        state: "chosen",
        chosen: { option: 0, at: at("14:11") },
      },
    }),
    work(19, "14:12", "t_fail", "failed", { text: "The provider refused." }),
    ...Array.from({ length: 11 }, (_, i) => relay(20 + i, "14:13", { dir: i % 2 ? "out" : "in" })),
    work(31, "14:18", "t_int", "result", {
      audience: "internal",
      compact: "pending",
      text: "VERDICT: ok\nComposition matches.",
    }),
    work(32, "14:18", "t_int", "started", { audience: "internal" }),
    work(33, "14:18", "t_int", "result", { audience: "internal", text: "VERDICT: ok\nSame." }),
    relay(34, "14:18", {
      dir: "out",
      text: "Card ABC-12, comment 01ABCDEFGH (REQUEST) by «Desk»: bb tasks show ABC-12",
    }),
    reply(35, "14:19", { audience: "internal", text: "Noted: waits for the audit." }),
    work(36, "14:19", "t_int", "result", { audience: "internal", text: "VERDICT: ok\nAgain." }),
  ]);
  const plan = feedPlan(entries.slice(1), {
    tasks: tasks({
      t_rout: "review",
      t_long: "running",
      t_ask: "done",
      t_fail: "failed",
      t_int: "done",
    }),
  });
  expect(plan.map((p) => (p.kind === "row" ? p.id : `${p.kind}:${p.ids.length}`))).toEqual([
    id(10),
    id(12),
    id(14),
    "exchanges:1",
    id(18),
    id(19),
    "block:4",
  ]);
  // D1: the 14:08 result and the 14:09 reply form their own block below the
  // user's messages; the 03:00 block did not change.
  expect(entries[0]?.parts?.map((p) => p.id)).toEqual([id(1), id(2)]);
  expect(entries.find((e) => e.id === id(14))?.parts?.map((p) => p.id)).toEqual([id(14), id(16)]);
  const blocks = plan.flatMap((p) => (p.kind === "block" ? [p.ids] : []));
  // All x_1 relays group into one exchange block above Activity; the 4 non-exchange activity rows form Activity.
  expect(blocks[0]).toEqual([id(31), id(33), id(35), id(36)]);
});

test("acceptance 2: no spinner row for work that ended; running work is in the tray only", () => {
  const root = { root: "run:r2", revision: 1 };
  const entries = page([
    work(1, "10:00", "t_a", "result", { text: "First.", answer: root }),
    work(2, "10:01", "t_b", "result", { text: "Second.", answer: root }),
    work(3, "10:02", "t_b", "started"),
    work(4, "10:03", "t_gone", "started"),
    work(5, "10:04", "t_live", "started"),
    work(6, "10:05", "t_wait", "queued"),
  ]);
  // t_b's result sits inside the block above; its «started» line is last on the page.
  expect(entries.map((e) => e.id)).toEqual([id(1), id(3), id(4), id(5), id(6)]);
  expect(latestTaskEntries(entries).get("t_b")).toBe(id(3));
  const t = tasks({ t_a: "done", t_b: "review", t_live: "running", t_wait: "queued" });
  expect(feedPlan(entries, { tasks: t })).toEqual([{ kind: "row", id: id(1) }]);
  expect(runsNow(t.get("t_b"))).toBe(false);
  expect(runsNow(undefined)).toBe(false);
  expect(runsNow(t.get("t_live"))).toBe(true);
  // A message routed into the user's own thread is not in the tray: its line
  // stays, as activity, only while that work runs.
  const link = { threadId: "thr_u", title: "Their thread" };
  const routed = [work(7, "10:06", "t_r", "started", { link })];
  expect(tierOf(routed[0]!, routed, tasks({ t_r: "running" }))).toBe("activity");
  expect(tierOf(routed[0]!, routed, tasks({ t_r: "done" }))).toBe("hidden");
  expect(tierOf(routed[0]!, routed, tasks({}))).toBe("hidden");
});

test("acceptance 3: «reading» only on the task's newest card, for ten minutes", () => {
  const card = { compact: "pending" as const, ts: at("14:18") };
  const now = Date.parse(card.ts);
  expect(readingNow(card, true, now + 5_000)).toBe(true);
  expect(readingNow(card, false, now + 5_000)).toBe(false);
  expect(readingNow(card, true, now + READING_MAX_MS)).toBe(false);
  expect(readingNow({ compact: "on", ts: card.ts }, true, now)).toBe(false);
  expect(readingNow({ compact: "pending", ts: "bad" }, true, now)).toBe(false);
});

test("acceptance 6: what waits on the user or failed for them never folds, however much surrounds it", () => {
  const noise = (from: number) => Array.from({ length: 30 }, (_, i) => relay(from + i, "09:00"));
  const open = {
    id: "ch_2",
    question: "Publish?",
    options: [{ label: "Yes" }],
    state: "open" as const,
  };
  const entries: PublicEntry[] = [
    ...noise(100),
    reply(200, "09:01", { text: "Publish the page?", choice: open }),
    ...noise(300),
    work(400, "09:02", "t_card", "needs_you", { cardId: "pint_1", text: "Sign in to the bank" }),
    ...noise(500),
    work(600, "09:03", "t_step", "needs_you", { needsType: "step", text: "Pay the fee" }),
    ...noise(700),
    {
      id: id(800),
      ts: at("09:04"),
      kind: "notice",
      level: "error",
      text: "The agent's turn failed.",
      action: "retry-front-desk",
    },
    ...noise(900),
    work(1000, "09:05", "t_fail", "failed", { text: "No access." }),
    ...noise(1100),
    work(1200, "09:06", "t_q", "needs_you", {
      needsType: "question",
      text: "Which account?",
      choice: open,
    }),
    ...noise(1300),
  ];
  const t = new Map<string, TierTask>([
    ["t_card", { state: "needs_you", interactionId: "pint_1", needsDismissed: false }],
    ["t_step", state("needs_you")],
    ["t_fail", state("failed")],
    ["t_q", state("needs_you")],
  ]);
  const plan = feedPlan(entries, { tasks: t });
  // Every talk item (choice, card, step, error, failure, question) stays visible; surrounding x_1 relays group into one exchange block.
  expect(plan.filter((p) => p.kind === "row").map((p) => p.id)).toEqual([
    id(200),
    id(400),
    id(600),
    id(800),
    id(1000),
    id(1200),
  ]);
  expect(plan[0]).toEqual({ kind: "exchanges", ids: ["x:x_1"] });
  // Once the card is answered and the step done, both are quiet lines of the block.
  const later = new Map(t);
  later.set("t_card", state("running"));
  later.set("t_step", state("done"));
  expect(tierOf(entries[61]!, entries, later)).toBe("activity");
  // A step the user was asked for stays a message; only its yellow goes.
  expect(tierOf(entries[92]!, entries, later)).toBe("talk");
  // An item of «what waits on you» keeps its row in sight whatever its shape.
  const quiet = work(5, "09:00", "t_x", "stopped");
  expect(chatTier(quiet, { latest: true })).toBe("activity");
  expect(chatTier(quiet, { latest: true, waits: true })).toBe("talk");
});

test("acceptance 7 and D6: a result or failure of work an agent asked for is one line in the block", () => {
  const internal = work(1, "11:00", "t_i", "failed", { audience: "internal", text: "Timed out." });
  const returned = work(2, "11:01", "t_r", "result", { returnedTo: "Hub", text: "Done." });
  const mine = work(3, "11:02", "t_m", "result", { text: "Done for you." });
  const compact = work(4, "11:03", "t_c", "result", { compact: "on", text: "Summarised." });
  const old = work(5, "11:04", "t_o", "review", { audience: undefined, text: "Check it." });
  const t = tasks({ t_i: "failed", t_r: "done", t_m: "done", t_c: "done", t_o: "review" });
  const all = [internal, returned, mine, compact, old];
  expect(all.map((e) => tierOf(e, all, t))).toEqual([
    "activity",
    "activity",
    "talk",
    "activity",
    "talk",
  ]);
  expect(all.map(oneLineResult)).toEqual([true, true, false, true, false]);
  // A failure of the user's own work keeps its full row, even with a stale compact mark.
  const failed = work(6, "11:05", "t_f", "failed", { compact: "on", text: "No." });
  expect(oneLineResult(failed)).toBe(false);
  expect(chatTier(failed)).toBe("talk");
  // None of the folded lines counts as unread.
  expect([internal, returned, compact].some(countsForUnread)).toBe(false);
});

test("acceptance 13 and D7: a pointer at a card comment is a line, never a message", () => {
  const p = pointer(1, "12:00");
  expect(cardResult(p)).toEqual({ card: "ABC-12", verdict: "changes" });
  // The request was the user's own, and it still folds: the pointer has no content.
  expect(peerFold(p)).toEqual({ from: "peer", tag: "result", title: "Review ABC-12" });
  expect(chatTier(p)).toBe("activity");
  expect(chatTier(pointer(2, "12:01", { forUser: true }))).toBe("activity");
  const kept = relay(3, "12:02", {
    result: true,
    text: "Card ABC-12: comment by «Hub», verdict ok. Look: bb tasks show ABC-12.",
  });
  expect(chatTier(kept)).toBe("activity");
  // A returned result with content of its own, for the user's request, stays a message.
  const real = pointer(4, "12:03", { text: "The page is live: three sections, no errors." });
  expect(cardResult(real)).toBeNull();
  expect(chatTier(real)).toBe("talk");
  expect(chatTier(relay(5, "12:04", { result: true, text: "Report: done." }))).toBe("talk");
});

test("acceptance 10 and D5: no VERDICT line, no raw card request, the agent's note is its own", () => {
  expect(shownResult("VERDICT: ok\nFor the hub. Questions stay in the feed.")).toEqual({
    text: "For the hub. Questions stay in the feed.",
    verdict: "ok",
  });
  expect(shownResult("VERDICT: ok VERDICT: ok. Checked only the final candidate.")).toEqual({
    text: "Checked only the final candidate.",
    verdict: "ok",
  });
  expect(shownResult("**VERDICT: BLOCKED** — the build is red\n\n1. [high] tests fail")).toEqual({
    text: "the build is red\n\n1. [high] tests fail",
    verdict: "blocked",
  });
  expect(shownResult("VERDICT: info\n\nVERDICT: changes\nFix the header.")).toEqual({
    text: "Fix the header.",
    verdict: "info",
  });
  expect(shownResult("\n\nVerdict: NOT OK (2 high)\nDetails follow.").verdict).toBe("blocked");
  expect(shownResult("VERDICT: ok").text).toBe("");
  // Text that states no verdict is returned as it is, whitespace included.
  const plain = "  The verdict: fine.\nVERDICT: ok is written below the first line.";
  expect(shownResult(plain)).toEqual({ text: plain, verdict: null });

  const out = relay(1, "13:00", {
    dir: "out",
    text: "Card ABC-12, comment 01ABCDEFGH (REQUEST) by «Desk»: bb tasks show ABC-12\n\nContext.",
  });
  expect(cardRequest(out)).toEqual({ card: "ABC-12" });
  expect(cardRequest(relay(2, "13:01"))).toBeNull();
  const incoming = {
    ...pointer(3, "13:02", {
      text: "Hub asks: Card ABC-12, comment 01ABCDEFGH (REQUEST) by «Hub»: bb tasks show ABC-12",
    }),
  } as PublicEntry & { sender: { returnOf?: unknown } };
  delete incoming.sender.returnOf;
  expect(cardRequest(incoming)).toEqual({ card: "ABC-12" });

  const note = reply(4, "13:03", { audience: "internal", text: "Noted for later." });
  expect(peerFold(note)).toEqual({ from: "self", tag: "note", title: null });
  expect(chatTier(note)).toBe("activity");
  // A reply to the user and a reply that carries a question stay.
  expect(chatTier(reply(5, "13:04"))).toBe("talk");
});

test("D5.2: a question the user answered is their decision; one settled by an agent is a quiet line", () => {
  const base = { id: "ch_3", question: "Send it?", options: [{ label: "Send" }] };
  const settled = { how: "answered" as const, by: "Hub", at: at("15:00") };
  const chosen = work(1, "15:00", "t_1", "needs_you", {
    audience: "internal",
    settled,
    choice: { ...base, state: "chosen", chosen: { option: 0, at: at("15:00") } },
  });
  const typed = work(2, "15:01", "t_2", "needs_you", {
    settled,
    choice: { ...base, state: "answered-in-text", text: "Tomorrow" },
  });
  const closed = work(3, "15:02", "t_3", "needs_you", {
    settled,
    choice: { ...base, state: "closed" },
  });
  const viaAgent = work(4, "15:03", "t_4", "needs_you", { askedOf: "Hub" });
  const forYou = work(5, "15:04", "t_5", "needs_you", { askedOf: "Desk", askedUser: true });
  expect([chosen, typed, closed, viaAgent, forYou].map((e) => chatTier(e))).toEqual([
    "talk",
    "talk",
    "activity",
    "activity",
    "talk",
  ]);
});

test("notices: an error or a pending action stays; one that only informs folds; a settled one is gone", () => {
  const notice = (over: Record<string, unknown>) =>
    ({
      id: id(1),
      ts: at("16:00"),
      kind: "notice",
      level: "info",
      text: "Routine saved.",
      ...over,
    }) as PublicEntry;
  expect(chatTier(notice({}))).toBe("activity");
  expect(chatTier(notice({ level: "error", text: "The agent's turn failed." }))).toBe("talk");
  expect(chatTier(notice({ action: "routine-edit", routineId: "rt_1" }))).toBe("talk");
  expect(chatTier(notice({ loginLanguage: "English" }))).toBe("talk");
  expect(chatTier(notice({ settled: true, action: "routine-edit" }))).toBe("hidden");
  expect(chatTier(notice({ text: "The agent was stopped." }))).toBe("hidden");
  // A disagreement recorded at the error level shows grey, so it folds too.
  expect(
    chatTier(notice({ level: "error", text: "«Report» was not passed to «hub»: not handed on." })),
  ).toBe("activity");
});

test("a day change breaks a block, like the divider on the page", () => {
  const a = relay(1, "23:58");
  const b = relay(2, "23:59");
  const c = { ...relay(3, "00:01"), ts: "2026-12-17T00:01:00.000Z" } as PublicEntry;
  const d = { ...relay(4, "00:02"), ts: "2026-12-17T00:02:00.000Z" } as PublicEntry;
  const dayOf = (ts: string) => ts.slice(0, 10);
  expect(feedPlan([a, b, c, d], { tasks: new Map(), dayOf })).toEqual([
    { kind: "exchanges", ids: ["x:x_1"] },
    { kind: "exchanges", ids: ["x:x_1:1"] },
  ]);
  expect(feedPlan([a, b, c, d], { tasks: new Map() })).toEqual([
    { kind: "exchanges", ids: ["x:x_1"] },
  ]);
  // One exchange entry emits an exchanges group of one segment.
  expect(feedPlan([a, you(5, "23:59")], { tasks: new Map() })).toEqual([
    { kind: "exchanges", ids: ["x:x_1"] },
    { kind: "row", id: id(5) },
  ]);
});

const ret = (n: number, hm: string, text: string, over: Record<string, unknown> = {}) =>
  pointer(n, hm, {
    text,
    sender: {
      kind: "agent",
      slug: "hub",
      exchange: { ...exchange, origin: "user" },
      returnOf: { kind: "result", title: "Why the tap failed", ...over },
    },
  });

test("AGT-564: of several results of one work only the newest is a message", () => {
  const late = "Late, the request was already closed: VERDICT: info\nThe final cause.";
  const entries = markSuperseded([
    ret(1, "15:40", "Taken, working on it.", { kind: "answer", title: null }),
    ret(2, "15:42", "First cause."),
    ret(3, "15:42", "Late, the request was already closed: Second cause."),
    ret(4, "15:43", late),
    ret(5, "15:44", "Another work's result.", { title: "Check the page" }),
    // It ended with no result, so it replaces nothing.
    ret(6, "15:45", "«Why the tap failed» was stopped before it finished. It returned no result."),
    // Another request with the same title is its own matter.
    relay(7, "15:46", { result: true, exchange: "x_2", title: "Why the tap failed" }),
  ]);
  expect(entries.map((e) => chatTier(e))).toEqual([
    "activity",
    "activity",
    "activity",
    "talk",
    "talk",
    "activity",
    "talk",
  ]);
  // Relays without a turn follow the same rule, one the user asked for too.
  const relays = markSuperseded([
    relay(1, "15:40", { forUser: true, result: true, title: "T" }),
    relay(2, "15:41", { forUser: true, result: true, title: "T" }),
  ]);
  expect(relays.map((e) => chatTier(e))).toEqual(["activity", "talk"]);
  // The service words go before the VERDICT line does.
  expect(shownResult(withoutLate(late)).text).toBe("The final cause.");
  // A card pointer has no content of its own, so the real result stays.
  const kept = markSuperseded([
    ret(1, "16:00", "The page is live."),
    pointer(2, "16:01", {
      sender: {
        ...(pointer(2, "16:01") as { sender: object }).sender,
        returnOf: { kind: "result", title: "Why the tap failed" },
      },
    }),
  ]);
  expect(chatTier(kept[0]!)).toBe("talk");
});

test("AGT-564: stopped work is a line; a failure only when the user did not stop it", () => {
  const text = "«Scan» was stopped before it finished. It returned no result.";
  const old = ret(1, "16:12", text, { title: "Scan" });
  const mine = ret(2, "16:13", text, { title: "Scan", ended: { how: "stopped", byUser: true } });
  expect([old, mine].map((e) => chatTier(e))).toEqual(["activity", "activity"]);
  expect([old, mine].map((e) => peerFold(e)?.tag)).toEqual(["failed", null]);
  expect(endedReturn(old)).toEqual({ how: "stopped", title: "Scan" });
  expect(endedReturn(mine)).toEqual({ how: "stopped", byUser: true, title: "Scan" });
  // Work that could not start, or a result that only quotes the sentence, stays in sight.
  expect(chatTier(ret(3, "16:14", "«Scan» could not start. It returned no result."))).toBe("talk");
  expect(chatTier(ret(4, "16:15", `Done. ${text}`))).toBe("talk");
});

test("AGT-564: an approval stays in sight while open and as the user's decision, then folds", () => {
  const card = (choice: Record<string, unknown>, question = "approval: run `ls`") =>
    reply(1, "16:20", {
      audience: "action",
      text: question,
      choice: { id: "c", question, options: [], ...choice },
    });
  const tiers = ["open", "chosen", "dismissed", "closed"].map((s) => chatTier(card({ state: s })));
  expect(tiers).toEqual(["talk", "talk", "talk", "activity"]);
  // A plain question that closed keeps its message: the text is the agent's own.
  expect(chatTier(card({ state: "closed" }, "Which page first?"))).toBe("talk");
});
