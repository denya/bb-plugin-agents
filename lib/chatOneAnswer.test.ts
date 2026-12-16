import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import {
  answerFiles,
  answerLink,
  answerPage,
  answerSources,
  assignment,
  deskLink,
  markAnswers,
  visibleParts,
} from "./oneAnswer.ts";
import { chatList } from "./ops.ts";
import type { AgentEntry, PublicEntry, Task, TaskEntry } from "./types.ts";
import { countsForUnread } from "./unread.ts";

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
  expect(visibleParts(page([a, failure])[0]!.parts!)).toMatchObject([a, failure]);
  const progress = { ...desk, id: "progress", answer: undefined, text: "Audit in progress" };
  const ordered = markAnswers([early, progress, a, failure]);
  expect(answerPage(ordered).map((e) => e.id)).toEqual([early.id, progress.id, failure.id]);
  expect(countsForUnread(ordered.at(-1)!)).toBe(true);
  // A later display filter cannot fold the stop again or duplicate it.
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
  // A message another agent passed on does not break a block: only the user's own does.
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
