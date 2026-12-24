import { expect, test } from "bun:test";
import { answerPage, confirmedTurn, markAnswers } from "./oneAnswer.ts";
import { withReplyChain } from "./replyChain.ts";
import type { PublicEntry } from "./types.ts";

const id = (n: number) => `c_${String(n).padStart(6, "0")}`;
const ts = "2026-12-16T10:00:00.000Z";
const you = (n: number, text: string, over: Record<string, unknown> = {}) =>
  ({
    id: id(n),
    ts,
    kind: "user",
    text,
    sender: { kind: "user" },
    replyTo: null,
    attachments: [],
    ...over,
  }) as unknown as PublicEntry;
const desk = (n: number, text: string, over: Record<string, unknown> = {}) =>
  ({ id: id(n), ts, kind: "agent", text, audience: "user", ...over }) as PublicEntry;
const work = (n: number, event: string, over: Record<string, unknown> = {}) =>
  ({
    id: id(n),
    ts,
    kind: "task",
    task: "t_one",
    thread: null,
    title: "Order parts",
    model: "",
    audience: "user",
    event,
    text: event === "result" ? "Ordered." : undefined,
    ...over,
  }) as PublicEntry;
const chains = (entries: PublicEntry[]) =>
  Object.fromEntries(
    withReplyChain(answerPage(markAnswers(entries))).flatMap((e) =>
      e.chain ? [[e.id, e.chain]] : [],
    ),
  );

test("a late result leads to its question and the question to its newest answer", () => {
  const link = { root: id(1), revision: 1 };
  const chat = [
    you(1, "Order the parts"),
    work(2, "started"),
    desk(3, "On it.", { answer: { root: id(1) } }),
    work(4, "needs_you", { cardId: "card", audience: "action", answer: link }),
    desk(5, "It waits for your approval."),
    work(6, "result", { answer: link, reportRoot: id(1) }),
  ];
  // The acknowledgement right under the question needs no quote; the start line is no row.
  expect(chains(chat)).toEqual({
    [id(1)]: { from: { id: id(6), count: 2 } },
    [id(6)]: { to: { id: id(1), text: "Order the parts" } },
  });
  // Question and answer with nothing between them: the chain is visible already.
  expect(chains(chat.slice(0, 3))).toEqual({});
  // The plugin's own progress lines are no answer.
  const progress = desk(3, "Order parts · in progress", {
    answer: { root: id(1) },
    progress: true,
  });
  expect(chains(chat.map((e) => (e.id === id(3) ? progress : e)))[id(1)]).toEqual({
    from: { id: id(6), count: 1 },
  });
  // Nor are the older ones, stored without the mark.
  const older = desk(3, "Order parts · in progress", { answer: { root: id(1) } });
  expect(chains(chat.map((e) => (e.id === id(3) ? older : e)))[id(1)]).toEqual({
    from: { id: id(6), count: 1 },
  });
});

test("a follow-up's result answers the follow-up, not the first question of that work", () => {
  const chat = [
    you(1, "Order the parts"),
    you(2, "And a spare?", { replyTo: "t_one" }),
    desk(3, "One moment.", { about: "t_one", answer: { root: id(1) } }),
    desk(4, "Checking stock."),
    work(5, "result", { answer: { root: id(1), revision: 2 }, reportRoot: id(2) }),
    desk(6, "A spare is ordered.", { answer: { root: id(1), source: id(5) } }),
  ];
  // The block of the result and the reply that read it is one answer.
  expect(chains(chat)).toEqual({
    [id(2)]: { from: { id: id(5), count: 2 } },
    [id(5)]: { to: { id: id(2), text: "And a spare?" } },
  });
});

test("the stored question wins over the nearest one", () => {
  const first = { to: { id: id(1), text: "Order the parts" } };
  // An unrelated question stands right above the report on the first one.
  expect(
    chains([
      you(1, "Order the parts"),
      you(2, "What time is it?"),
      desk(3, "Ordered.", { reportRoot: id(1) }),
    ]),
  ).toEqual({ [id(1)]: { from: { id: id(3), count: 1 } }, [id(3)]: first });
  // A follow-up to that work, progress, then an answer that keeps the first root.
  const followUp = (replyTo: string | null) =>
    chains([
      you(1, "Order the parts"),
      you(2, "And a spare?", { replyTo }),
      desk(3, "Order parts · in progress", { progress: true }),
      desk(4, "A spare is ordered.", { about: "t_one", answer: { root: id(1) } }),
    ]);
  expect(followUp("t_one")[id(4)]).toEqual({ to: { id: id(2), text: "And a spare?" } });
  // Nothing in the entry names the follow-up: the root it states stands.
  expect(followUp(null)[id(4)]).toEqual(first);
});

test("a confirmed answer leads to the follow-up its key names", () => {
  const chat = (turn: string) =>
    chains([
      you(1, "Order the parts"),
      you(2, "And a spare?"),
      desk(3, "Order parts · in progress", { progress: true }),
      desk(4, "A spare is ordered.", {
        about: "t_one",
        answer: { root: id(1) },
        eventKey: `confirmed:${turn}:${id(1)}:k1`,
      }),
    ]);
  expect(chat(id(2))[id(4)]).toEqual({ to: { id: id(2), text: "And a spare?" } });
});

test("a confirmed answer whose key names no message of the user keeps its root", () => {
  // The turn is a wake, an entry of the desk, or one this chat does not hold.
  for (const turn of ["wake:t_one:1", id(3), id(9)])
    expect(
      chains([
        you(1, "Order the parts"),
        you(2, "And a spare?"),
        desk(3, "One moment."),
        desk(4, "A spare is ordered.", {
          about: "t_one",
          answer: { root: id(1) },
          eventKey: `confirmed:${turn}:${id(1)}:k1`,
        }),
      ])[id(4)],
    ).toEqual({ to: { id: id(1), text: "Order the parts" } });
});

test("the turn in a confirmed key", () => {
  expect(confirmedTurn(`confirmed:${id(2)}:${id(1)}:k1`)).toBe(id(2));
  expect(confirmedTurn(`confirmed:${id(2)}:run:daily:k1`)).toBe(id(2));
  for (const key of [`confirmed:wake:t_one:1:${id(1)}:k1`, `reply:${id(2)}:k1`, "confirmed:", ""])
    expect(confirmedTurn(key)).toBeUndefined();
  expect(confirmedTurn(undefined)).toBeUndefined();
});

test("two questions answered side by side keep a link each", () => {
  const link = { root: id(1), revision: 1 };
  expect(
    chains([
      you(1, "Order the parts"),
      you(2, "And a spare?"),
      work(3, "result", { answer: link, reportRoot: id(1) }),
      work(4, "result", { task: "t_two", answer: link, reportRoot: id(2) }),
    ]),
  ).toEqual({
    [id(1)]: { from: { id: id(3), count: 1 } },
    [id(2)]: { from: { id: id(4), count: 1 } },
    [id(3)]: { to: { id: id(1), text: "Order the parts" } },
    [id(4)]: { to: { id: id(2), text: "And a spare?" } },
  });
});

test("a line the page hides does not part a question from its answer", () => {
  const notice = { id: id(2), ts, kind: "notice", level: "info", text: "Waits.", settled: true };
  const chat = (over: Record<string, unknown>) =>
    chains([
      you(1, "Order the parts"),
      { ...notice, ...over } as unknown as PublicEntry,
      work(3, "result", { reportRoot: id(1) }),
    ]);
  expect(chat({})).toEqual({});
  expect(chat({ settled: undefined })[id(3)]).toBeDefined();
});

test("the user's reply marks the message it answers; lines and unknown roots carry no chain", () => {
  const chat = [
    desk(1, "Which colour?"),
    desk(2, "By the way, the shop is closed."),
    you(3, "Blue", { replyEntry: id(1), quote: { by: "agent", label: "", text: "Which colour?" } }),
    desk(4, "Noted."),
    work(5, "result", { reportRoot: id(3), compact: "on" }),
    work(6, "result", { reportRoot: id(3), audience: "internal" }),
    work(7, "result", { answer: { root: "run:daily" } }),
  ];
  expect(chains(chat)).toEqual({ [id(1)]: { from: { id: id(3), count: 1 } } });
});
