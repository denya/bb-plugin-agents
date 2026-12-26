// AGT-647 (SPEC v2): pure inter-agent exchange grouping, status derivation,
// barriers, and read-model enrichment (withExchangeMeta). Synthetic data only.

import { expect, test } from "bun:test";
import { chatTier, feedPlan, type TierTask } from "./chatTier.ts";
import {
  type ExchangeBlockData,
  type FeedInputItem,
  isPinnedExchange,
  planFeed,
} from "./exchangeGroup.ts";
import { withExchangeMeta } from "./ops.ts";
import type { ExchangeItem, PublicEntry, Task, TaskEntry } from "./types.ts";

const at = (hm: string, day = "2026-12-26") => `${day}T${hm}:00.000Z`;
const id = (n: number) => `c_${String(n).padStart(6, "0")}`;

const you = (n: number, hm: string, day?: string): PublicEntry =>
  ({
    id: id(n),
    ts: at(hm, day),
    kind: "user",
    text: "Next question",
    sender: { kind: "user" },
    replyTo: null,
  }) as PublicEntry;

const desk = (
  n: number,
  hm: string,
  text = "Handled.",
  over: Record<string, unknown> = {},
): PublicEntry =>
  ({
    id: id(n),
    ts: at(hm),
    kind: "agent",
    text,
    audience: "user",
    ...over,
  }) as PublicEntry;

const relayOut = (
  n: number,
  hm: string,
  exchange = "x_1",
  peer = "comm",
  text = "Please check the draft.",
  over: Record<string, unknown> = {},
): PublicEntry =>
  ({
    id: id(n),
    ts: at(hm),
    kind: "relay",
    dir: "out",
    peer,
    text,
    title: null,
    exchange,
    ...over,
  }) as PublicEntry;

const relayIn = (
  n: number,
  hm: string,
  exchange = "x_1",
  peer = "comm",
  text = "Checked and confirmed.",
  over: Record<string, unknown> = {},
): PublicEntry =>
  ({
    id: id(n),
    ts: at(hm),
    kind: "relay",
    dir: "in",
    peer,
    text,
    title: null,
    exchange,
    ...over,
  }) as PublicEntry;

const resultIn = (
  n: number,
  hm: string,
  exchangeId = "x_1",
  peer = "comm",
  text = "Checked and confirmed.",
  over: Record<string, unknown> = {},
): PublicEntry =>
  ({
    id: id(n),
    ts: at(hm),
    kind: "user",
    text,
    sender: {
      kind: "agent",
      slug: peer,
      exchange: { id: exchangeId, asker: "self", depth: 1, chain: ["self"], origin: "agent" },
      returnOf: { kind: "result", title: null },
    },
    replyTo: null,
    ...over,
  }) as PublicEntry;

const incomingAsk = (
  n: number,
  hm: string,
  exchangeId = "x_in",
  peer = "ceo",
  text = "Check this item.",
): PublicEntry =>
  ({
    id: id(n),
    ts: at(hm),
    kind: "user",
    text,
    sender: {
      kind: "agent",
      slug: peer,
      exchange: { id: exchangeId, asker: peer, depth: 1, chain: [peer], origin: "agent" },
    },
    replyTo: null,
  }) as PublicEntry;

const plan = (entries: readonly PublicEntry[], dayOf?: (ts: string) => string) => {
  const items: FeedInputItem[] = [];
  for (const e of entries) {
    const tier = chatTier(e);
    if (tier === "hidden") continue;
    const day = dayOf?.(e.ts);
    items.push({ entry: e, tier, ...(day ? { day } : {}) });
  }
  return planFeed(items);
};

test("AGT-647: exchanges stay above non-exchange Activity and are not split by front-desk replies", () => {
  const note: PublicEntry = {
    id: id(1),
    ts: at("00:25"),
    kind: "notice",
    level: "info",
    text: "Background check completed.",
  };
  const compact: TaskEntry = {
    id: id(2),
    ts: at("00:25"),
    kind: "task",
    task: "t_1",
    thread: "thr_1",
    event: "result",
    title: "Quick check",
    model: "",
    audience: "user",
    compact: "on",
    text: "All good.",
  };
  const out = relayOut(3, "00:26", "x_rs7hlb", "comm", "Ask about the draft.");
  const reply = desk(4, "00:26", "Asked Communication to check the draft.");
  const replyIn = resultIn(5, "00:30", "x_rs7hlb", "comm", "Draft looks good.");

  const parts = plan([note, compact, out, reply, replyIn]);
  // Exchanges come ABOVE non-exchange Activity in the stretch before `reply`, and `replyIn` merges into `x:x_rs7hlb`.
  expect(parts.map((p) => p.kind)).toEqual(["exchanges", "activity", "talk"]);
  const ex = parts[0] as { kind: "exchanges"; blocks: ExchangeBlockData[] };
  expect(ex.blocks).toHaveLength(1);
  expect(ex.blocks[0]).toMatchObject({
    segmentId: "x:x_rs7hlb",
    askedBy: "self",
    direction: "both",
    status: "done",
    entryIds: [id(3), id(5)],
  });
  expect(
    (parts[1] as { kind: "activity"; entries: PublicEntry[] }).entries.map((e) => e.id),
  ).toEqual([id(1), id(2)]);
  expect((parts[2] as { kind: "talk"; entry: PublicEntry }).entry.id).toBe(id(4));

  // feedPlan() mirrors planFeed() for the exact same mixed stretch.
  const fp = feedPlan([note, compact, out, reply, replyIn], { tasks: new Map<string, TierTask>() });
  expect(fp).toEqual([
    { kind: "exchanges", ids: ["x:x_rs7hlb"] },
    { kind: "block", ids: [id(1), id(2)] },
    { kind: "row", id: id(4) },
  ]);
});

test("AGT-647: live receipt sequence transitions waiting -> working (receipt) -> done", () => {
  const ask = relayOut(1, "00:26", "x_rs7hlb", "comm", "Prepare the draft.");
  const receipt = relayIn(2, "00:26", "x_rs7hlb", "comm", "Accepted, working on it.", {
    eventKey: "x_rs7hlb:answer",
  });
  const result = resultIn(3, "00:30", "x_rs7hlb", "comm", "Draft is ready.");

  // 1. Sent, waiting for reply
  const s1 = plan([{ ...ask, exchangeMeta: { state: "sent" } }]);
  expect((s1[0] as { kind: "exchanges"; blocks: ExchangeBlockData[] }).blocks[0]).toMatchObject({
    status: "waiting",
    askedBy: "self",
    summary: "Prepare the draft.",
  });

  // 2. Receipt arrived while state === "accepted" -> working, step kind === "receipt"
  const s2 = plan([
    { ...ask, exchangeMeta: { state: "accepted" } },
    { ...receipt, exchangeMeta: { state: "accepted" } },
  ]);
  const b2 = (s2[0] as { kind: "exchanges"; blocks: ExchangeBlockData[] }).blocks[0]!;
  expect(b2.status).toBe("working");
  expect(b2.steps.map((s) => s.kind)).toEqual(["ask", "receipt"]);
  expect(b2.summary).toBe("Prepare the draft.");

  // 3. Final result arrived, state === "resolved" -> done, receipt step stays "receipt"
  const s3 = plan([
    { ...ask, exchangeMeta: { state: "resolved", resolution: "done" } },
    { ...receipt, exchangeMeta: { state: "resolved", resolution: "done" } },
    { ...result, exchangeMeta: { state: "resolved", resolution: "done" } },
  ]);
  const b3 = (s3[0] as { kind: "exchanges"; blocks: ExchangeBlockData[] }).blocks[0]!;
  expect(b3.status).toBe("done");
  expect(b3.steps.map((s) => s.kind)).toEqual(["ask", "receipt", "result"]);
  expect(b3.summary).toBe("Draft is ready.");
});

test("AGT-647: incoming asks link replies via withExchangeMeta and historical unlinked asks never stick on waiting", () => {
  const ask = incomingAsk(1, "10:00", "x_in1", "ceo", "Review the build.");
  const ans = desk(2, "10:02", "Build looks clean.", { answers: "ceo" });
  const taskCard: TaskEntry = {
    id: id(3),
    ts: at("10:05"),
    kind: "task",
    task: "t_rev",
    thread: "thr_rev",
    event: "result",
    title: "Review build",
    model: "",
    audience: "internal",
    returnedTo: "ceo",
    text: "All checks green.",
  };

  const peerItem = {
    id: "x_in1",
    state: "resolved",
    resolution: "done",
  } as unknown as ExchangeItem;
  const tasks = [{ ref: "t_rev", exchange: { id: "x_in1", asker: "ceo" } }] as unknown as Task[];

  const enriched = withExchangeMeta([ask, ans, taskCard], {
    selfSlug: "dev",
    ownExchanges: [],
    peerExchanges: (s) => (s === "ceo" ? [peerItem] : undefined),
    tasks,
  });
  const parts = plan(enriched);
  expect(parts).toHaveLength(1);
  const block = (parts[0] as { kind: "exchanges"; blocks: ExchangeBlockData[] }).blocks[0]!;
  expect(block).toMatchObject({
    segmentId: "x:x_in1",
    askedBy: "peer",
    peerSlug: "ceo",
    direction: "both",
    status: "done",
    entryIds: [id(1), id(2), id(3)],
  });

  // Historical unlinked incoming ask with no live exchangeMeta -> defaults to "done", never stuck "waiting".
  const histAsk = incomingAsk(10, "09:00", "x_old", "ceo", "Old request.");
  const histParts = plan([histAsk]);
  expect(
    (histParts[0] as { kind: "exchanges"; blocks: ExchangeBlockData[] }).blocks[0],
  ).toMatchObject({
    askedBy: "peer",
    status: "done",
  });

  // AGT-647 r1 (Finding 1): reused task must NOT pull older historical TaskEntry into a later peer's exchange.
  const askAlpha = incomingAsk(20, "13:30", "x_alpha", "alpha", "Check invoice.");
  const oldTaskRes: TaskEntry = {
    id: id(21),
    ts: at("13:34"),
    kind: "task",
    task: "t_reused",
    thread: "thr_reused",
    event: "result",
    title: "Check invoice",
    model: "",
    audience: "internal",
    returnedTo: "Alpha Desk",
    text: "Invoice checked.",
  };
  const askBeta = incomingAsk(22, "14:54", "x_beta", "beta", "Check schedule.");
  const reusedTasks = [
    { ref: "t_reused", exchange: { id: "x_beta", asker: "beta" } },
  ] as unknown as Task[];
  const enrichedReused = withExchangeMeta([askAlpha, oldTaskRes, askBeta], {
    selfSlug: "finance",
    ownExchanges: [],
    peerExchanges: () => [],
    peerName: (s) => (s === "alpha" ? "Alpha Desk" : s === "beta" ? "Beta Desk" : s),
    tasks: reusedTasks,
  });
  const reusedParts = plan(enrichedReused);
  const reusedBlocks = (reusedParts[0] as { kind: "exchanges"; blocks: ExchangeBlockData[] })
    .blocks;
  expect(reusedBlocks.map((b) => [b.exchangeId, b.entryIds])).toEqual([
    ["x_alpha", [id(20), id(21)]],
    ["x_beta", [id(22)]],
  ]);

  // AGT-647 r1 (Finding 4): "read ... and did not reply." joins exchange as "read" -> done;
  // pruned outgoing ask without exchangeMeta shows done (time only), never eternal Waiting.
  const silentAsk = relayOut(30, "10:00", "x_silent", "pr", "FYI update.");
  const silentNotice: PublicEntry = {
    id: id(31),
    ts: at("10:01"),
    kind: "notice",
    level: "info",
    text: "«PR» read «FYI update.» and did not reply.",
    eventKey: "x_silent:answer",
  };
  const prunedAsk = relayOut(32, "10:05", "x_pruned", "pr", "Old pruned ask.");
  const silentParts = plan([silentAsk, silentNotice, prunedAsk]);
  const silentBlocks = (silentParts[0] as { kind: "exchanges"; blocks: ExchangeBlockData[] })
    .blocks;
  expect(silentBlocks[0]).toMatchObject({
    exchangeId: "x_silent",
    status: "done",
    summary: "Read, no reply",
    entryIds: [id(30), id(31)],
  });
  expect(silentBlocks[0]?.steps.map((s) => s.kind)).toEqual(["ask", "read"]);
  expect(silentBlocks[1]).toMatchObject({
    exchangeId: "x_pruned",
    status: "done",
  });
});

test("AGT-647: user-message and day barriers create continuation segments and answered-below status", () => {
  const ask = relayOut(1, "00:26", "x_bar", "comm", "Check timeline.");
  const userMsg = you(2, "00:35");
  const lateReply = resultIn(3, "00:52", "x_bar", "comm", "Timeline confirmed.");

  const parts = plan([ask, userMsg, lateReply]);
  expect(parts.map((p) => p.kind)).toEqual(["exchanges", "talk", "exchanges"]);
  const seg0 = (parts[0] as { kind: "exchanges"; blocks: ExchangeBlockData[] }).blocks[0]!;
  const seg1 = (parts[2] as { kind: "exchanges"; blocks: ExchangeBlockData[] }).blocks[0]!;
  expect(seg0).toMatchObject({
    segmentId: "x:x_bar",
    segmentIndex: 0,
    status: "answered-below",
    continuedAtTs: lateReply.ts,
    nextSegmentId: "x:x_bar:1",
  });
  expect(seg1).toMatchObject({
    segmentId: "x:x_bar:1",
    segmentIndex: 1,
    status: "done",
    continuedFromTs: ask.ts,
    prevSegmentId: "x:x_bar",
  });

  // Day boundary barrier splits similarly.
  const d1 = relayOut(10, "23:55", "x_day", "comm", "Night ask.", {
    ts: at("23:55", "2026-12-25"),
  });
  const d2 = resultIn(11, "00:05", "x_day", "comm", "Morning reply.", {
    ts: at("00:05", "2026-12-26"),
  });
  const dayParts = plan([d1, d2], (ts) => ts.slice(0, 10));
  expect(dayParts.map((p) => p.kind)).toEqual(["exchanges", "exchanges"]);
  expect(
    (dayParts[0] as { kind: "exchanges"; blocks: ExchangeBlockData[] }).blocks[0]?.status,
  ).toBe("answered-below");
  expect(
    (dayParts[1] as { kind: "exchanges"; blocks: ExchangeBlockData[] }).blocks[0]?.continuedFromTs,
  ).toBe(d1.ts);
});

test("AGT-647: all 8 statuses, pinned rule, and talk/forUser exclusion", () => {
  const questionStep: PublicEntry = {
    id: id(12),
    ts: at("11:02"),
    kind: "user",
    text: "Which account should I check?",
    sender: {
      kind: "agent",
      slug: "comm",
      exchange: { id: "x_q", asker: "self", depth: 1, chain: ["self"], origin: "agent" },
      returnOf: { kind: "question", title: null },
    },
    replyTo: null,
    exchangeMeta: { state: "accepted" },
  } as PublicEntry;

  const returnedNotice: PublicEntry = {
    id: id(14),
    ts: at("11:05"),
    kind: "notice",
    level: "info",
    text: "Not done: «Check». No reply.",
    eventKey: "x_fail:returned",
  };

  const forUserReturn: PublicEntry = {
    id: id(20),
    ts: at("11:10"),
    kind: "user",
    text: "Direct result for the user.",
    forUser: true,
    sender: {
      kind: "agent",
      slug: "comm",
      exchange: { id: "x_for_user", asker: "self", depth: 1, chain: ["self"], origin: "user" },
      returnOf: { kind: "result", title: "Direct" },
    },
    replyTo: null,
  } as PublicEntry;

  const parts = plan([
    relayOut(1, "11:00", "x_drop", "comm", "Drop me.", { dropped: "cancelled" }),
    relayOut(2, "11:00", "x_unsent", "comm", "Wait for A.", { unsent: { waitsFor: "Task A" } }),
    relayOut(11, "11:01", "x_q", "comm", "Check account."),
    questionStep,
    relayOut(13, "11:04", "x_fail", "comm", "Will fail."),
    returnedNotice,
    forUserReturn,
  ]);

  const blocks = (parts[0] as { kind: "exchanges"; blocks: ExchangeBlockData[] }).blocks;
  expect(blocks.map((b) => [b.exchangeId, b.status])).toEqual([
    ["x_drop", "dropped"],
    ["x_unsent", "unsent"],
    ["x_q", "question"],
    ["x_fail", "failed"],
  ]);
  expect(blocks[0]?.droppedReason).toBe("cancelled");
  expect(blocks[1]?.waitsFor).toBe("Task A");
  // forUser entry stays talk and is never pulled into an exchange block.
  expect(parts[1]).toEqual({ kind: "talk", entry: forUserReturn });

  // Pinned rule matches Designer section 4.
  expect(isPinnedExchange("waiting")).toBe(true);
  expect(isPinnedExchange("working")).toBe(true);
  expect(isPinnedExchange("question")).toBe(true);
  expect(isPinnedExchange("unsent")).toBe(true);
  expect(isPinnedExchange("failed")).toBe(true);
  expect(isPinnedExchange("done")).toBe(false);
  expect(isPinnedExchange("dropped")).toBe(false);
  expect(isPinnedExchange("answered-below")).toBe(false);
});
