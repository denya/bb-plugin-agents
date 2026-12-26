// AGT-556 (D8): one answer, not the returned result and then the reply that
// repeats it. SPEC v2, acceptance 15–19. Synthetic data only.

import { expect, test } from "bun:test";
import { DESK_RETURN_RULE, markCarried } from "./chatReturn.ts";
import { chatTier, feedPlan, READING_MAX_MS, settledReturn } from "./chatTier.ts";
import { answerPage, markAnswers } from "./oneAnswer.ts";
import { LATE_PREFIX, peerFold } from "./peerLine.ts";
import { fence } from "./seed.ts";
import type { ExchangeItem, PublicEntry } from "./types.ts";

const DAY = "2026-12-16";
const at = (hm: string) => `${DAY}T${hm}:00.000Z`;
const id = (n: number) => `c_${String(n).padStart(6, "0")}`;
const NOW = Date.parse(at("15:30"));

const you = (n: number, hm: string): PublicEntry =>
  ({
    id: id(n),
    ts: at(hm),
    kind: "user",
    text: "Draft the letter to the registry, please.",
    sender: { kind: "user" },
    replyTo: null,
  }) as PublicEntry;

/** A draft of 2 000 characters with a line the user never needs to see twice. */
const DRAFT = `VERDICT: ok\n⚠ Second check: the reviewer model was not available.\n\n${"Dear registry, we ask you to confirm the entry. ".repeat(42)}`;

const exchange = { id: "x_1", asker: "desk", depth: 1, chain: ["desk"], origin: "user" };
const ret = (n: number, hm: string, over: Record<string, unknown> = {}): PublicEntry =>
  ({
    id: id(n),
    ts: at(hm),
    kind: "user",
    text: DRAFT,
    sender: {
      kind: "agent",
      slug: "scribe",
      exchange,
      returnOf: { kind: "result", title: "Letter to the registry" },
    },
    replyTo: null,
    ...over,
  }) as PublicEntry;

const ask = (n: number, hm: string): PublicEntry =>
  ({
    id: id(n),
    ts: at(hm),
    kind: "relay",
    dir: "out",
    peer: "scribe",
    text: "Draft the letter to the registry.",
    title: null,
    exchange: "x_1",
  }) as PublicEntry;

const reply = (n: number, hm: string, over: Record<string, unknown> = {}): PublicEntry =>
  ({
    id: id(n),
    ts: at(hm),
    kind: "agent",
    text: `The draft is ready.\n\n${"Dear registry, we ask you to confirm the entry. ".repeat(20)}`,
    audience: "user",
    ...over,
  }) as PublicEntry;

/** The details of a report, as lib/reportSources.ts writes a source into them. */
const source = (text: string) => fence(`Scribe · letter\n${text}`.replaceAll("<", "&lt;"));

const items = [
  { id: "x_1", depth: 1, userSource: { entryId: id(1) } },
] as unknown as ExchangeItem[];
const noTasks = new Map();
const plan = (entries: PublicEntry[], xs: ExchangeItem[] = items, now = NOW) =>
  feedPlan(answerPage(markAnswers(markCarried(entries, xs))), { tasks: noTasks, now });
const row = (n: number) => ({ kind: "row" as const, id: id(n) });
const shown = (entries: PublicEntry[], n: number, xs: ExchangeItem[] = items) =>
  markCarried(entries, xs).find((e) => e.id === id(n))?.returnShown;

const tierAt = (entries: PublicEntry[], n: number, now: number) =>
  chatTier(settledReturn(markCarried(entries, items).find((e) => e.id === id(n))!, now));

test("acceptance 15: the reply that holds the return in its details is the one answer", () => {
  const chain = [
    you(1, "15:24"),
    ask(2, "15:24"),
    ret(3, "15:26"),
    reply(4, "15:27", { reportRoot: id(1), details: `Checked twice.\n\n${source(DRAFT)}` }),
  ];
  // The message, the exchange block, the answer. The return is no row at all.
  expect(plan(chain)).toEqual([row(1), { kind: "exchanges", ids: ["x:x_1"] }, row(4)]);
  expect(shown(chain, 3)).toEqual({ as: "hidden", by: id(4) });
  // The log is the same: the mark is on the page's copy.
  expect(chain[2]).not.toHaveProperty("returnShown");
  // The service words before a late return are not part of what the details hold.
  const late = [...chain.slice(0, 2), ret(3, "15:26", { text: LATE_PREFIX + DRAFT }), chain[3]!];
  expect(shown(late, 3)).toEqual({ as: "hidden", by: id(4) });
  // Details written into the reply's text under the DETAILS line count the same.
  const inline = [
    ...chain.slice(0, 3),
    reply(4, "15:27", {
      reportRoot: id(1),
      text: `The draft is ready.\n\nDETAILS:\n${source(DRAFT)}`,
    }),
  ];
  expect(shown(inline, 3)).toEqual({ as: "hidden", by: id(4) });
  // A marked answer without the source in it but with substance: grouped in the exchange block.
  const bare = [...chain.slice(0, 3), reply(4, "15:27", { reportRoot: id(1) })];
  expect(shown(bare, 3)).toEqual({ as: "line", by: id(4) });
  expect(plan(bare)).toEqual([row(1), { kind: "exchanges", ids: ["x:x_1"] }, row(4)]);
  expect(peerFold(markCarried(bare, items)[2]!)?.tag).toBe("result");
});

test("acceptance 16: until the agent answers, the return is a quiet line, not a message", () => {
  const chain = [you(1, "15:24"), ask(2, "15:24"), ret(3, "15:29")];
  expect(shown(chain, 3)).toEqual({ as: "reading" });
  expect(plan(chain)).toEqual([row(1), { kind: "exchanges", ids: ["x:x_1"] }]);
  // The answer takes its place.
  const answered = [...chain, reply(4, "15:30", { reportRoot: id(1), details: source(DRAFT) })];
  expect(plan(answered)).toEqual([row(1), { kind: "exchanges", ids: ["x:x_1"] }, row(4)]);
});

test("acceptance 17: a silent or failed desk never hides the result; a late answer leaves one", () => {
  // The desk's turn said nothing: the return is the answer, shown once.
  const silent = [you(1, "15:00"), ask(2, "15:00"), ret(3, "15:02", { forUser: true })];
  expect(shown(silent, 3)).toBeUndefined();
  expect(plan(silent)).toEqual([row(1), { kind: "exchanges", ids: ["x:x_1"] }, row(3)]);
  // No answer within ten minutes: a full message.
  const stuck = [you(1, "15:00"), ask(2, "15:00"), ret(3, "15:02")];
  expect(plan(stuck, items, Date.parse(at("15:02")) + READING_MAX_MS - 1)).toEqual([
    row(1),
    { kind: "exchanges", ids: ["x:x_1"] },
  ]);
  expect(plan(stuck, items, Date.parse(at("15:02")) + READING_MAX_MS)).toEqual([
    row(1),
    { kind: "exchanges", ids: ["x:x_1"] },
    row(3),
  ]);
  // The answer comes after all: only the answer stays in the conversation.
  const late = [...stuck, reply(4, "15:40", { reportRoot: id(1), details: source(DRAFT) })];
  expect(plan(late, items, Date.parse(at("15:41")))).toEqual([
    row(1),
    { kind: "exchanges", ids: ["x:x_1"] },
    row(4),
  ]);
  // A second return after which the earlier answer was replaced in place: it
  // stands above the return and still carries it, ten minutes later too.
  const second = "The registry also needs the annex. ".repeat(20);
  const replaced = [
    you(1, "15:00"),
    ask(2, "15:00"),
    ret(3, "15:02"),
    reply(4, "15:03", { reportRoot: id(1), details: `${source(DRAFT)}\n\n${source(second)}` }),
    ret(5, "15:20", {
      text: second,
      sender: {
        ...(ret(5, "15:20") as { sender: object }).sender,
        returnOf: { kind: "result", title: "Annex" },
      },
    }),
  ];
  expect(plan(replaced, items, Date.parse(at("16:00")))).toEqual([
    row(1),
    { kind: "exchanges", ids: ["x:x_1"] },
    row(4),
  ]);
});

test("a late result the earlier answer does not hold is never lost in the block", () => {
  const first = reply(4, "15:03", { reportRoot: id(1), details: source(DRAFT) });
  const second = { text: "The registry also needs the annex. ".repeat(20) };
  const chain = [you(1, "15:00"), ask(2, "15:00"), ret(3, "15:02"), first, ret(5, "15:20", second)];
  const come = Date.parse(at("15:20"));
  // The agent reads it (merged into the exchange block), then if its turn fails it becomes a message again.
  expect(shown(chain, 5)).toEqual({ as: "reading" });
  expect(plan(chain, items, come + 5_000)).toEqual([
    row(1),
    { kind: "exchanges", ids: ["x:x_1"] },
    row(4),
  ]);
  expect(tierAt(chain, 5, come + 5_000)).toBe("activity");
  expect(tierAt(chain, 5, come + READING_MAX_MS)).toBe("talk");
  expect(plan(chain, items, come + READING_MAX_MS).at(-1)).toEqual(row(5));
});

test("a short result counts as held only as a source of its own", () => {
  const done = { text: "Done." };
  const chain = (details: string) => [
    you(1, "15:24"),
    ret(3, "15:26", done),
    reply(4, "15:27", { reportRoot: id(1), details }),
  ];
  expect(shown(chain(source("Done. Two lines were left out.")), 3)).toEqual({
    as: "line",
    by: id(4),
  });
  expect(shown(chain(`Checked.\n\n${source("Done.")}`), 3)).toEqual({ as: "hidden", by: id(4) });
});

test("acceptance 18: an old log has no marks; a reply stands for the return only when it is long enough", () => {
  const gone: ExchangeItem[] = [];
  const long = reply(4, "15:27", { audience: undefined });
  expect(long.kind === "agent" && long.text.length).toBeGreaterThan(600);
  const old = [you(1, "15:24"), ask(2, "15:24"), ret(3, "15:26"), long];
  expect(shown(old, 3, gone)).toEqual({ as: "line", by: id(4) });
  expect(plan(old, gone)).toEqual([row(1), { kind: "exchanges", ids: ["x:x_1"] }, row(4)]);
  // 80 characters against 2 000: the content would leave the screen, so the return stays.
  const short = [...old.slice(0, 3), reply(4, "15:27", { text: "Done, see the draft above." })];
  expect(shown(short, 3, gone)).toBeUndefined();
  expect(plan(short, gone, Date.parse(at("16:00")))).toEqual([
    row(1),
    { kind: "exchanges", ids: ["x:x_1"] },
    row(3),
    row(4),
  ]);
  // AGT-647: a compact 25% reply that carries the return's facts stands for it; a factless meta-reply does not.
  const numberedRet = ret(3, "15:26", {
    text: `Invoice 48 500 EUR due 28.12 for Northwind.\n\n${"Line details. ".repeat(40)}`,
  });
  const factSummary = reply(4, "15:27", {
    audience: undefined,
    text: "Northwind invoice is 48 500 EUR, due 28.12.",
  });
  expect(shown([you(1, "15:24"), ask(2, "15:24"), numberedRet, factSummary], 3, gone)).toEqual({
    as: "line",
    by: id(4),
  });
  const metaReply = reply(4, "15:27", {
    audience: undefined,
    text: "Forwarded to the thread for follow-up.",
  });
  expect(
    shown([you(1, "15:24"), ask(2, "15:24"), numberedRet, metaReply], 3, gone),
  ).toBeUndefined();
  // A step for the user is not a reply to the return.
  const step = [...old.slice(0, 3), reply(4, "15:27", { audience: "action" })];
  expect(plan(step, gone, Date.parse(at("16:00")))).toEqual([
    row(1),
    { kind: "exchanges", ids: ["x:x_1"] },
    row(3),
    row(4),
  ]);
  // The user wrote on before the agent did: that reply answers them.
  const moved = [...old.slice(0, 3), you(4, "15:27"), reply(5, "15:28")];
  expect(shown(moved, 3, gone)).toBeUndefined();
  expect(plan(moved, gone)).toEqual([
    row(1),
    { kind: "exchanges", ids: ["x:x_1"] },
    row(3),
    row(4),
    row(5),
  ]);
  // With the request on record, a reply marked for another request is not this one's answer.
  const other = [...old.slice(0, 3), reply(4, "15:27", { reportRoot: "c_000099" })];
  expect(shown(other, 3)).toEqual({ as: "reading" });
});

test("acceptance 19: a question and a failure in the same chain stay in sight", () => {
  const question = {
    id: id(4),
    ts: at("15:27"),
    kind: "agent",
    text: "Which address goes into the letter?",
    audience: "user",
    choice: { state: "open", question: "Which address?", options: [] },
  } as unknown as PublicEntry;
  const failed = {
    id: id(5),
    ts: at("15:28"),
    kind: "task",
    task: "t_1",
    thread: "thr_1",
    event: "failed",
    title: "Send the letter",
    model: "",
    audience: "user",
    text: "The mail service refused the login.",
  } as PublicEntry;
  const chain = [you(1, "15:24"), ask(2, "15:24"), ret(3, "15:26"), question, failed];
  // A question card is not an answer that stands for the result.
  expect(shown(chain, 3)).toEqual({ as: "reading" });
  expect(plan(chain).slice(-2)).toEqual([row(4), row(5)]);
  expect(chatTier(question)).toBe("talk");
  // A return of work no message of the user started is agent talk already: no mark.
  const agentBorn = ret(3, "15:26", {
    sender: {
      ...(ret(3, "15:26") as { sender: object }).sender,
      exchange: { ...exchange, origin: "agent" },
    },
  });
  expect(shown([you(1, "15:24"), agentBorn, reply(4, "15:27")], 3)).toBeUndefined();
});

test("the desk is told that the user reads its reply only", async () => {
  // Every reply to a return carries it: one with branches open, the last, a later one.
  const runtime = await Bun.file(new URL("./runtime.ts", import.meta.url)).text();
  expect(runtime.match(/\$\{DESK_RETURN_RULE\}/g)).toHaveLength(3);
  expect(runtime).not.toContain("REPLACES");
  expect(DESK_RETURN_RULE).toContain("The user sees only your reply");
  expect(DESK_RETURN_RULE).toContain("once and whole");
  expect(DESK_RETURN_RULE).toContain(
    "never write «Second check», a model's name or a verdict code",
  );
});

test("AGT-574: two answers to one request: each result belongs to the one that carries it", () => {
  const second = "The registry also needs the annex. ".repeat(20);
  const returned = (n: number, hm: string, text: string) => ret(n, hm, { text });
  const chain = [
    you(1, "15:00"),
    returned(2, "15:02", DRAFT),
    reply(3, "15:03", { reportRoot: id(1), details: source(DRAFT) }),
    returned(4, "15:10", second),
    reply(5, "15:11", { reportRoot: id(1), details: source(second) }),
  ];
  expect(shown(chain, 2)).toEqual({ as: "hidden", by: id(3) });
  expect(shown(chain, 4)).toEqual({ as: "hidden", by: id(5) });
  expect(plan(chain)).toEqual([row(1), row(3), row(5)]);
  // «The next step has started» does not stand for a result: it stays a message.
  const thin = [
    ...chain.slice(0, 2),
    reply(3, "15:03", { reportRoot: id(1), text: "The next step has started." }),
  ];
  expect(shown(thin, 2)).toBeUndefined();
  expect(plan(thin)).toEqual([row(1), row(2), row(3)]);
});
