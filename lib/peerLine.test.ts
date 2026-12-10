// Folded messages between agents: which entries fold and their one-line summary.

import { expect, test } from "bun:test";
import { resolveLineHeight } from "../ui/resultPreview.ts";
import {
  answeredAsks,
  cardResult,
  duplicateReturnEntries,
  isRequestReturn,
  PEER_SUMMARY_MAX,
  peerFold,
  peerSummary,
  withoutBbPrefix,
} from "./peerLine.ts";
import type { PublicEntry, UserEntry } from "./types.ts";

const user = (sender: UserEntry["sender"]): PublicEntry => ({
  id: "c_000001",
  ts: "2026-11-30T00:00:00.000Z",
  kind: "user",
  text: "hi",
  clientKey: "ck_aaaaaaaaaaaaaaaa",
  sender,
  replyTo: null,
  attachments: [],
  delivery: "sent",
  queuedMessageId: null,
  messageSequence: null,
  intentSeq: null,
  stateRange: null,
  historyFor: null,
  tasksHash: null,
});
const exchange = { id: "x_1", asker: "peer", depth: 1, chain: ["peer"] };

test("the user's own messages and the agent's replies stay open", () => {
  expect(peerFold(user({ kind: "user" }))).toBeNull();
  expect(
    peerFold({ id: "c_000002", ts: "", kind: "agent", text: "Done." } as PublicEntry),
  ).toBeNull();
});

test("asks, answers, thread and CLI messages fold while results use the result preview", () => {
  expect(peerFold(user({ kind: "agent", slug: "forge", exchange }))).toEqual({
    from: "peer",
    tag: "ask",
    title: null,
  });
  expect(
    peerFold(
      user({
        kind: "agent",
        slug: "forge",
        exchange,
        returnOf: { kind: "result", title: "Fix the build" },
      }),
    ),
  ).toBeNull();
  expect(peerFold(user({ kind: "agent-thread", threadId: "thr_x" }))?.from).toBe("peer");
  expect(peerFold(user({ kind: "cli" }))?.from).toBe("peer");
  const relay = (dir: "out" | "in"): Extract<PublicEntry, { kind: "relay" }> => ({
    id: "c_000003",
    ts: "",
    kind: "relay",
    dir,
    peer: "forge",
    text: "x",
    title: null,
    exchange: "x_1",
  });
  expect(peerFold(relay("out"))?.from).toBe("self");
  expect(peerFold(relay("in"))?.from).toBe("peer");
  expect(peerFold({ ...relay("in"), result: true })).toBeNull();
});

test("routed results stay open (AGT-257); a failed routed send folds", () => {
  const task = (event: string, link: boolean): PublicEntry =>
    ({
      id: "c_000004",
      ts: "",
      kind: "task",
      task: "t1",
      thread: null,
      event,
      title: "T",
      model: "",
      ...(link ? { link: { threadId: "thr_y", title: "Other thread" } } : {}),
    }) as PublicEntry;
  expect(peerFold(task("result", true))).toBeNull();
  expect(peerFold(task("failed", true))?.from).toBe("self");
  expect(peerFold(task("review", true))).toBeNull();
  expect(peerFold(task("result", false))).toBeNull();
});

test("the summary is the first sentence without markup", () => {
  expect(
    peerSummary(
      "[bb message from thread:thr_ab]\n\n## Done\n**Build passes** on main. Next I deploy.",
    ),
  ).toBe("Done: Build passes on main. Next I deploy.");
  expect(peerSummary("OK. The [report](https://x.y/r) is ready.")).toBe("OK. The report is ready.");
  expect(peerSummary("Lead asks: Fix _the_ build in thr_ab_cd.\n\nSource")).toBe(
    "Fix the build in thr_ab_cd.",
  );
  expect(peerSummary('::agents-vis{id="v_0123456789ab_0"}\n- one\n- two')).toBe("one two");
});

test("a long summary ends on a word", () => {
  const s = peerSummary("word ".repeat(100));
  expect(s.length).toBeLessThanOrEqual(PEER_SUMMARY_MAX + 1);
  expect(s.endsWith("word…")).toBe(true);
});

test("the agent's answer to another agent's ask folds; its replies to the user stay open", () => {
  const ask = { ...user({ kind: "agent", slug: "lead", exchange }), id: "c_000010" };
  const agent = (id: string, extra = {}) =>
    ({ id, ts: "", kind: "agent", text: "x", ...extra }) as PublicEntry;
  const started = { id: "c_000012", ts: "", kind: "task", event: "started" } as PublicEntry;
  const result = { id: "c_000014", ts: "", kind: "task", event: "result" } as PublicEntry;
  const entries = [
    ask,
    agent("c_000011"),
    started,
    agent("c_000013"),
    result,
    agent("c_000015"),
    { ...user({ kind: "user" }), id: "c_000016" },
    agent("c_000017"),
  ];
  const answered = answeredAsks(entries);
  expect([...answered.keys()]).toEqual(["c_000011", "c_000013"]);
  expect(peerFold(entries[1] as PublicEntry, answered)).toMatchObject({
    from: "self",
    tag: "answer",
    peer: "lead",
  });
  expect(peerFold(entries[5] as PublicEntry, answered)).toBeNull();
  expect(peerFold(agent("c_000020", { answers: "lead" }))?.peer).toBe("lead");
  // A return of our own ask wakes us; the reply after it is for the user.
  const ret = {
    ...user({ kind: "agent", slug: "lead", exchange, returnOf: { kind: "answer", title: null } }),
    id: "c_000030",
  };
  expect(answeredAsks([ret, agent("c_000031")]).size).toBe(0);
});

test("a short first sentence takes the next one", () => {
  expect(peerSummary("Bug for the backlog. The model picker drops the provider. More here.")).toBe(
    "Bug for the backlog. The model picker drops the provider.",
  );
  expect(peerSummary("OK.")).toBe("OK.");
});

test("a long history summarises fast", () => {
  const text = `${"Word ".repeat(5000)}end.`;
  const t = performance.now();
  for (let i = 0; i < 1000; i++) peerSummary(text);
  expect(performance.now() - t).toBeLessThan(500);
});

test("a heading alone takes the next paragraph", () => {
  expect(peerSummary("## Status\n\nAll three fixes are merged.")).toBe(
    "Status: All three fixes are merged.",
  );
});

// AGT-121: a thread's message in the chat shows without BB's line.
test("withoutBbPrefix drops only the leading BB line", () => {
  expect(withoutBbPrefix("[bb message from thread:thr_ab]\n\nDone.")).toBe("Done.");
  expect(withoutBbPrefix("Done. [bb message from thread:x]")).toBe(
    "Done. [bb message from thread:x]",
  );
});

test("a historical return notice and its wake yield one neutral row", () => {
  const notice = {
    id: "c_000005",
    ts: "2026-12-03T19:00Z",
    kind: "notice",
    level: "info",
    text: "Not done: the peer returned the request.",
    eventKey: `${exchange.id}:returned`,
  } as const;
  const wake = {
    ...user({
      kind: "agent",
      slug: "peer",
      exchange,
      returnOf: { kind: "returned", title: null },
    }),
    id: "c_000006",
  };
  const unrelated = { ...notice, id: "c_000004", eventKey: "x_else:returned" };
  expect(duplicateReturnEntries([notice, unrelated, wake])).toEqual(new Set([notice.id]));
  expect(duplicateReturnEntries([notice]).size).toBe(0);
  expect(isRequestReturn(wake)).toBe(true);
  expect(isRequestReturn(notice)).toBe(true);
  expect(peerFold(wake)).toBeNull();
  expect(peerFold(notice)).toBeNull();
});

test("card pings expose their card and outcome without the comment pointer", () => {
  const entry = user({
    kind: "agent",
    slug: "peer",
    exchange,
    ping: "card:peer>forge#AGT-310",
    returnOf: { kind: "result", title: null },
  });
  const ping =
    "Card AGT-310: comment by «Security», verdict ok. Comment 01M909. Look: bb tasks show AGT-310.";
  expect(cardResult({ ...entry, text: ping } as PublicEntry)).toEqual({
    card: "AGT-310",
    verdict: "ok",
  });
  expect(
    cardResult({ ...entry, text: `Late, the request was already closed: ${ping}` } as PublicEntry),
  ).toEqual({ card: "AGT-310", verdict: "ok" });
  const answer = {
    ...user({
      kind: "agent",
      slug: "forge",
      exchange,
      ping: "card:peer>forge#AGT-393",
      returnOf: { kind: "answer", title: null },
    }),
    text: "Card AGT-393: comment by «Dev Team», verdict info. Comment 01M909. Look: bb tasks show AGT-393.",
  } as PublicEntry;
  expect(peerFold(answer)?.tag).toBe("answer");
  expect(cardResult(answer)).toEqual({ card: "AGT-393", verdict: "info" });
  expect(cardResult({ ...entry, text: "Исправил три ошибки." } as PublicEntry)).toBeNull();
  expect(cardResult({ ...user({ kind: "user" }), text: ping } as PublicEntry)).toBeNull();
});

test("resolveLineHeight handles CSS normal and invalid values without NaN (P2-3)", () => {
  expect(resolveLineHeight("21px", "14px")).toBe(21);
  expect(resolveLineHeight("normal", "14px")).toBeCloseTo(19.6);
  expect(resolveLineHeight("normal", "auto")).toBe(20);
});

// AGT-504 (D-100): what needs the user never folds; agent talk folds into one line.
const agentMsg = (id: string, over: Record<string, unknown> = {}): PublicEntry =>
  ({ id, ts: "2026-12-10T22:16:00.000Z", kind: "agent", text: "x", ...over }) as PublicEntry;
const ask = (id: string, slug = "hub"): PublicEntry => ({
  ...(user({
    kind: "agent",
    slug,
    exchange: { id: "x_9", asker: slug, depth: 1, chain: [slug] },
  }) as UserEntry),
  id,
});

test("AGT-504 test 12: the incident: a desk card after another agent's ask never folds; the ask and the answer fold", () => {
  const card = agentMsg("c_card", {
    text: "Создать карточку?",
    choice: { id: "c_x", question: "Создать карточку?", options: [], state: "open" },
  });
  const reply = agentMsg("c_reply", { answers: "hub", text: "Создал." });
  const entries = [ask("c_ask"), card, reply];
  const answered = answeredAsks(entries);
  expect(peerFold(card, answered)).toBeNull();
  expect(peerFold(entries[0] as PublicEntry, answered)?.tag).toBe("ask");
  expect(peerFold(reply, answered)?.tag).toBe("answer");
});

test("AGT-504 test 13: answeredAsks guesses only before the chat's first reply that carries `answers`", () => {
  const legacy = [ask("c_a1"), agentMsg("c_r1")];
  const later = [ask("c_a2"), agentMsg("c_r2", { answers: "hub" }), ask("c_a3"), agentMsg("c_r3")];
  const answered = answeredAsks([...legacy, ...later]);
  expect(answered.get("c_r1")).toBe("hub");
  expect(answered.has("c_r3")).toBe(false);
  expect(peerFold(agentMsg("c_r3"), answered)).toBeNull();
});

test("AGT-504 test 15: results of agents' own requests fold; the user's own requests stay open", () => {
  const result = (origin?: string, extra: Partial<UserEntry> = {}) =>
    ({
      ...(user({
        kind: "agent",
        slug: "forge",
        exchange: { ...exchange, ...(origin ? { origin } : {}) },
        returnOf: { kind: "result", title: "Fix" },
      } as UserEntry["sender"]) as UserEntry),
      ...extra,
    }) as PublicEntry;
  expect(peerFold(result("agent"))?.tag).toBe("result");
  expect(peerFold(result("routine"))?.tag).toBe("result");
  expect(peerFold(result("user"))).toBeNull();
  // No origin recorded (older entries): when in doubt, open.
  expect(peerFold(result())).toBeNull();
  // §4.6: a return the desk said nothing about is shown open.
  expect(peerFold(result("agent", { forUser: true }))).toBeNull();
  const relay = {
    id: "c_rel",
    ts: "",
    kind: "relay",
    dir: "in",
    peer: "forge",
    text: "the answer",
    title: null,
    exchange: "x_1",
  } as PublicEntry;
  expect(peerFold(relay)).not.toBeNull();
  expect(peerFold({ ...relay, forUser: true } as PublicEntry)).toBeNull();
});
