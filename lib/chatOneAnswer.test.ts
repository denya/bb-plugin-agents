import { expect, test } from "bun:test";
import { chatTier } from "./chatTier.ts";
import { fakeRuntime } from "./fakes.ts";
import {
  answerFiles,
  answerLink,
  answerPage,
  answerSources,
  answerVis,
  assignment,
  deskLink,
  markAnswers,
  visibleParts,
} from "./oneAnswer.ts";
import { chatList } from "./ops.ts";
import type { AgentEntry, PublicEntry, Task, TaskEntry } from "./types.ts";
import { countsForUnread, unreadSummary } from "./unread.ts";

const narrow = {
  ref: "t_narrow",
  revision: 1,
  answer: assignment([], "c_000001", "t_narrow", {}),
} as Task;
const wide = {
  ref: "t_broadr",
  revision: 1,
  answer: assignment([narrow], "c_000002", "t_broadr", {
    answerOf: narrow.ref,
    coversAnswer: true,
  }),
} as Task;
function result(t: Task, id: string, text: string): TaskEntry {
  return {
    kind: "task",
    task: t.ref,
    id,
    ts: "2026-01-01",
    title: "Audit",
    thread: `thread-${t.ref}`,
    model: "",
    audience: "user",
    event: "result",
    text,
    answer: answerLink(t),
  };
}
const a = result(narrow, "c_000003", "TIE × 2");
const b = {
  ...result(wide, "c_000004", "TIE × 2 · 28 pages · 16 URLs · no edits"),
  files: [{ url: "https://example.com/", label: "Audit" }],
};
const page = (entries: PublicEntry[]) => answerPage(markAnswers(entries));
for (const [first, last] of [
  [a, b],
  [b, a],
] as const)
  test(`scope expansion in either order: ${first.task}`, () => {
    expect(page([first])[0]?.text).toBe(first.text);
    const events = JSON.parse(JSON.stringify([first, last]));
    const out = page(events);
    expect(out).toHaveLength(1);
    expect(out[0]?.id).toBe(first.id);
    expect(out[0]?.parts?.map((p) => p.kind === "task" && p.thread)).toEqual([
      first.thread,
      last.thread,
    ]);
    expect(visibleParts(out[0]!.parts!)).toMatchObject([b]);
    expect(markAnswers(events).filter(countsForUnread)).toHaveLength(1);
    expect(first.answerAnchor).toBeUndefined();
  });
test("desk before and after the worker, stale reply, failures and actions", () => {
  const desk: AgentEntry = {
    kind: "agent",
    id: "c_000010",
    ts: a.ts,
    audience: "user",
    answer: deskLink([a], "wake:t_narrow:1"),
    text: "TIE × 2",
  };
  expect(desk.answer?.source).toBe(a.id);
  expect(deskLink([a], "wake:t_narrow:2")).toBeUndefined();
  expect(visibleParts(page([a, desk])[0]!.parts!)).toMatchObject([desk]);
  expect(visibleParts(page([a, b, desk])[0]!.parts!)).toMatchObject([b]);
  const early = { ...desk, answer: { root: narrow.answer!.root }, text: "Scope confirmed" };
  expect(visibleParts(page([early, a, b])[0]!.parts!)).toMatchObject([early, b]);
  const correction = {
    ...a,
    id: "correction",
    answer: { root: narrow.answer!.root, revision: 2 },
    text: "Correction: 3 links, one inaccessible.",
  };
  expect(visibleParts(page([a, b, correction, desk])[0]!.parts!)).toMatchObject([b, correction]);
  const failure = { ...b, event: "failed" as const, text: "Network failure" };
  // AGT-637: a failure is news: it starts its own block, also right under the answer.
  expect(page([a, failure])).toMatchObject([a, failure]);
  const progress = { ...desk, id: "progress", answer: undefined, text: "Audit in progress" };
  const ordered = markAnswers([early, progress, a, failure]);
  // AGT-637: neither the result nor the stop rises above the message before them.
  const all = [early.id, progress.id, a.id, failure.id];
  expect(answerPage(ordered).map((e) => e.id)).toEqual(all);
  expect(ordered.filter(countsForUnread).map((e) => e.id)).toEqual(all);
  // A later display filter cannot fold them into the first answer or duplicate them.
  expect(
    answerPage(ordered.filter((e) => e.id !== progress.id))
      .flatMap((e) => e.parts ?? [e])
      .map((e) => e.id),
  ).toEqual([early.id, a.id, failure.id]);
  const question = {
    ...a,
    id: "q",
    event: "needs_you" as const,
    audience: "action" as const,
    needsType: "question" as const,
  };
  expect(page([a, question, b])[1]).toEqual(question);
  expect(page([a, { ...b, audience: "internal" }])).toHaveLength(2);
  expect(page([a, { ...b, answer: undefined }])).toHaveLength(2);
});
test("separate turns, opt out, related routine work and independent runs", () => {
  const run = (run: string) =>
    ({ ref: "t_runner", revision: 1, routine: { id: "daily", run } }) as Task;
  const first = run("one");
  const child = { ...wide, answer: assignment([first], "wake:t_runner:1", wide.ref, {}) };
  const independent = {
    ...wide,
    answer: assignment([], "c_000001", wide.ref, { independentAnswer: true }),
  };
  const next = { ...wide, answer: assignment([], "c_000002", wide.ref, {}) };
  expect(
    page([
      a,
      ...[first, child, run("two"), independent, next].map((t, i) => result(t, String(i), a.text!)),
    ]),
  ).toHaveLength(5);
  expect(answerLink({ ...narrow, revision: 2, tellTurn: "c_000099" })?.root).toBe("c_000099");
});
test("public window keeps original id, files and read state on late delivery and replay", async () => {
  const { rt } = await fakeRuntime({});
  for (const row of [a, b, b]) {
    const { id, ts, ...payload } = row;
    await rt.store.append("s", { ...payload, eventKey: id });
    const view = chatList(rt, { slug: "s", limit: 1 });
    if (row === a) rt.store.require("s").agent.readCursor = view.entries[0]!.id;
  }
  const events = rt.store.view("s");
  expect(events).toHaveLength(2);
  const view = chatList(rt, { slug: "s", limit: 1, around: events[1]!.id });
  expect(view.entries[0]?.id).toBe(events[0]!.id);
  expect(view.entries[0]?.parts).toHaveLength(2);
  expect(view.unread.count).toBe(0);
});

test("linked run and audit share only the exact finding, with or without a coverage hint", () => {
  const finding = "TIE — заменить две ссылки.";
  const limit = "Одну страницу проверить не удалось.";
  const audit = "Проверены 28 страниц, 16 адресов. Исправить меню.";
  for (const covers of [true, false])
    for (const reverse of [true, false])
      for (const extra of ["", limit]) {
        const first = {
          ...a,
          text: [finding, extra].join(" ").trim(),
          answer: { root: "run:one", revision: 1 },
        };
        const second = {
          ...b,
          text: `${finding} ${audit}`,
          answer: { ...(covers ? b.answer : {}), root: "run:one" },
        };
        const events = reverse ? [second, first] : [first, second];
        const shown = visibleParts(page(events)[0]!.parts!)
          .map((p) => p.text)
          .join(" ");
        expect(shown.split(finding)).toHaveLength(2);
        expect(shown).toContain(audit);
        if (extra) expect(shown).toContain(limit);
        expect(first.text).toContain(finding);
      }
  const before = "**Было** — https://example.com/a\n\n**Станет** — https://example.com/b";
  const to = "[old](https://example.com/a) → [new](https://example.com/b)";
  const rendered = visibleParts([
    { ...a, text: `${before}\n\n${limit}` },
    { ...b, text: to },
  ]);
  expect(rendered.map((p) => p.text)).toEqual([limit, to]);
});
test("one task link per worker, all versions, one chip per file target", () => {
  const revision = {
    ...b,
    id: "next",
    answer: { ...b.answer!, revision: 2 },
    text: "После уточнения проверены 29 страниц.",
  };
  const events = [a, b, revision];
  expect(answerSources(events)).toEqual([[a], [b, revision]]);
  expect(answerFiles(events)).toEqual([revision]);
  expect(visibleParts([revision, b, a]).map((p) => p.text)).toEqual([revision.text, a.text]);
  expect(
    answerFiles([
      b,
      { ...revision, files: [{ url: "https://example.com/other", label: "Audit" }] },
    ]),
  ).toHaveLength(2);
});

test("AGT-556: an answer block never crosses the user's message", () => {
  // One routine thread answers under the same root all day.
  const link = { root: "run:daily", revision: 1 };
  const at = (hm: string) => `2026-12-16T${hm}:00.000Z`;
  const run = (id: string, hm: string, text: string): TaskEntry => ({
    ...result(narrow, id, text),
    ts: at(hm),
    answer: link,
  });
  const you = (id: string, hm: string) =>
    ({
      id,
      ts: at(hm),
      kind: "user",
      text: "And now?",
      sender: { kind: "user" },
      replyTo: null,
    }) as PublicEntry;
  const desk = (id: string, hm: string, source: string): AgentEntry => ({
    id,
    ts: at(hm),
    kind: "agent",
    text: "Both are switched.",
    audience: "user",
    answer: { root: link.root, source },
  });
  const out = page([
    run("c_000010", "03:00", "Night report."),
    you("c_000011", "14:06"),
    you("c_000012", "14:06"),
    you("c_000013", "14:07"),
    run("c_000014", "14:08", "Switched."),
    desk("c_000015", "14:09", "c_000014"),
  ]);
  expect(out.map((e) => e.id)).toEqual([
    "c_000010",
    "c_000011",
    "c_000012",
    "c_000013",
    "c_000014",
  ]);
  expect(out[0]?.parts).toBeUndefined();
  expect(out[4]?.parts?.map((p) => p.id)).toEqual(["c_000014", "c_000015"]);
  // A message another agent passed on does not part the reply from the result it read.
  const relayed = {
    ...you("c_000021", "15:01"),
    sender: { kind: "agent", slug: "hub" },
  } as PublicEntry;
  const joined = page([
    run("c_000020", "15:00", "First."),
    relayed,
    desk("c_000022", "15:02", "c_000020"),
  ]);
  expect(joined.find((e) => e.id === "c_000020")?.parts?.map((p) => p.id)).toEqual([
    "c_000020",
    "c_000022",
  ]);
});

test("AGT-637: a later result stays below what was written before it", () => {
  const at = (hm: string) => `2026-12-16T${hm}:00.000Z`;
  const link = { root: "c_000001", revision: 1 };
  const ack: AgentEntry = {
    id: "c_000003",
    ts: at("14:18"),
    kind: "agent",
    text: "Passed on.",
    audience: "user",
    answer: { root: link.root },
  };
  const done: TaskEntry = { ...a, id: "c_000006", ts: at("14:33"), answer: link };
  const card: TaskEntry = {
    ...a,
    id: "c_000004",
    ts: at("14:23"),
    event: "needs_you",
    audience: "action",
    answer: link,
    cardId: "card-1",
  };
  const note: AgentEntry = {
    id: "c_000005",
    ts: at("14:24"),
    kind: "agent",
    text: "The work waits for your approval.",
    audience: "user",
  };
  const relay = {
    id: "c_000005",
    ts: at("14:24"),
    kind: "relay",
    dir: "out",
    peer: "hub",
    text: "A check.",
    exchange: "x_1",
  } as unknown as PublicEntry;
  const started: TaskEntry = { ...a, id: "c_000005", ts: at("14:24"), event: "started" };
  const ids = (entries: PublicEntry[]) => page(entries).map((e) => e.id);
  expect(ids([ack, card, note, done])).toEqual([ack.id, card.id, note.id, done.id]);
  // Even a line between agents keeps the order for a result.
  expect(ids([ack, relay, done])).toEqual([ack.id, relay.id, done.id]);
  expect(page([ack, card, note, done]).every((e) => !e.parts)).toBe(true);
  // A start of work is not a row: neighbours stay one answer.
  expect(ids([ack, started, done])).toEqual([ack.id, started.id]);
});

const say = (n: number, text: string, over: Partial<AgentEntry> = {}): AgentEntry => ({
  id: `c_${String(n).padStart(6, "0")}`,
  ts: "2026-12-16T10:00:00.000Z",
  kind: "agent",
  text,
  audience: "user",
  ...over,
});
const root = "c_000001";

test("AGT-637: a failure that comes after the read result is unread", () => {
  const chat = [
    say(2, "On it.", { answer: { root } }),
    say(3, "Still checking."),
    { ...a, id: "c_000004", answer: { root, revision: 1 } },
    { ...b, id: "c_000005", event: "failed" as const, answer: { root, revision: 2 } },
  ];
  const read = { cursor: "c_000004", ahead: [] };
  expect(unreadSummary(markAnswers(chat), read)).toMatchObject({ count: 1, firstId: "c_000005" });
});

test("AGT-637: a result its reply carries across a card shows once, in the reply", () => {
  const link = { root, revision: 1 };
  const early = say(2, "On it.", { answer: { root } });
  const card: TaskEntry = {
    ...a,
    id: "c_000004",
    task: "t_other",
    event: "needs_you",
    audience: "action",
    cardId: "card-1",
    text: "Allow the move?",
  };
  const summary = say(5, "Two parts are ordered, one is late.", {
    answer: { root, source: "c_000003" },
  });
  const done = { ...a, id: "c_000003", answer: link, text: "Ordered 2, late 1." };
  // `compact: "on"`, or a reply long enough to stand for the result: the same.
  for (const result of [{ ...done, compact: "on" as const }, done]) {
    const out = page([early, result, card, summary]);
    expect(out.map((e) => e.id)).toEqual([early.id, card.id, summary.id]);
    expect(visibleParts(out[0]!.parts!)).toEqual(out[0]!.parts!.slice(0, 1));
    expect(out[0]?.parts?.[1]?.carriedBy).toBe(summary.id);
    expect(out[2]?.text).toBe(summary.text);
    // Alone above the card it is a folded line, and the reply counts as the news.
    const alone = markAnswers([result, card, summary]);
    expect(chatTier(alone[0]!)).toBe("activity");
    expect(alone.filter(countsForUnread).map((e) => e.id)).toEqual([summary.id]);
  }
});

test("AGT-637: what the page draws decides what stands between two parts", () => {
  const result: TaskEntry = { ...a, id: "c_000003", answer: { root, revision: 1 } };
  const summary = say(5, "Two links are wrong.", { answer: { root, source: result.id } });
  const notice = {
    id: "c_000004",
    ts: result.ts,
    kind: "notice",
    level: "info",
    text: "An approval waits.",
    settled: true,
  } as unknown as PublicEntry;
  expect(page([result, notice, summary]).map((e) => e.id)).toEqual([result.id, notice.id]);
  // The agent's own note about the user's request shows as a message: nothing moves over it.
  const note = say(4, "I asked for one more check.", { audience: "internal", ownNote: true });
  expect(page([result, note, summary]).map((e) => e.id)).toEqual([result.id, note.id, summary.id]);
  // A plain internal note folds away: the reply joins the result it read (AGT-556).
  const folded = say(4, "Noted.", { audience: "internal" });
  expect(page([result, folded, summary]).map((e) => e.id)).toEqual([result.id, folded.id]);
});

// The reply that read a compact result, with a row for the user between the two.
for (const [state, row] of [
  ["an open approval", { choice: "open" }],
  ["a closed approval", { choice: "closed" }],
  ["a visible notice", { kind: "notice", level: "info", text: "Read access was added." }],
] as const)
  test(`AGT-637: a summary stays below ${state}`, () => {
    const ask = {
      id: "c_000001",
      ts: a.ts,
      kind: "user",
      text: "Check the links",
      sender: { kind: "user" },
      replyTo: null,
      attachments: [],
    } as unknown as PublicEntry;
    const link = { root, revision: 1 };
    const result: TaskEntry = { ...a, id: "c_000003", compact: "on", answer: link };
    const between =
      "choice" in row
        ? say(4, "May I change the links?", {
            choice: {
              id: "ch_1",
              question: "approval: change the links",
              options: ["Yes", "No"],
              state: row.choice,
            } as unknown as AgentEntry["choice"],
          })
        : ({ id: "c_000004", ts: a.ts, ...row } as unknown as PublicEntry);
    const summary = say(5, "Two links are wrong.", { answer: { root, source: result.id } });
    const order = page([ask, result, between, summary]).map((e) => e.id);
    expect(order.slice(-2)).toEqual([between.id, summary.id]);
  });

test("AGT-647: folded card files and vis stay visible under standalone reply and AnswerMessage", () => {
  const file1 = { url: "https://example.com/report.pdf", label: "Report" };
  const file2 = { url: "https://example.com/sheet.xlsx", label: "Sheet" };
  const link = { root, revision: 1 };
  // Standalone carrying reply (compact: "on" separated by a card or standalone wake).
  const folded: TaskEntry = {
    ...a,
    id: "c_000010",
    compact: "on",
    text: `Invoices 48 500 EUR due 28.12.\n\n${"Details. ".repeat(20)}`,
    files: [file1, file2],
    vis: ["v_chart1", "v_shared"],
  };
  const standaloneReply = say(11, "Invoices total 48 500 EUR, due 28.12.", {
    about: folded.task,
    vis: ["v_shared"],
  });
  const marked = markAnswers([folded, standaloneReply]);
  const carrier = marked[1] as AgentEntry;
  expect(carrier.carriedFiles).toEqual([file1, file2]);
  expect(carrier.carriedVis).toEqual(["v_chart1"]);
  // Stored entries are never mutated.
  expect(standaloneReply.carriedFiles).toBeUndefined();
  expect(standaloneReply.carriedVis).toBeUndefined();

  // AnswerMessage path: answerVis preserves vis from summarized TaskEntry, deduplicated.
  const linkedTask: TaskEntry = {
    ...a,
    id: "c_000020",
    answer: link,
    text: `Quarterly summary: 15 420 EUR on 23.12.\n\n${"Details. ".repeat(20)}`,
    files: [file1],
    vis: ["v_a", "v_b"],
  };
  const linkedReply = say(21, "Summary: 15 420 EUR on 23.12.", {
    answer: { root, source: linkedTask.id },
    vis: ["v_b"],
  });
  const parts = page([linkedTask, linkedReply])[0]!.parts!;
  expect(visibleParts(parts).map((p) => p.id)).toEqual([linkedReply.id]);
  expect(answerFiles(parts).flatMap((p) => p.files ?? [])).toEqual([file1]);
  expect(answerVis(parts)).toEqual(["v_a"]);
});
