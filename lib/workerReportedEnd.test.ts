// AGT-576: the provider ended a turn as failed after the worker's whole report
// (its error repeated the report): the work is done, with the whole text.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { answeredEnd, markWritten, reportedEnd, writtenEnd } from "./reportedEnd.ts";
import { type EventRowLike, reduceTurns, type TurnOutcome } from "./turns.ts";
import type { Task } from "./types.ts";

// It names a limit and a timeout: words of the report, not of the provider.
const REPORT = `The ledger is tidy; the usage limit and the timeout are in it.\n\n${"- One checked line of the ledger.\n".repeat(40)}\nTwo decisions wait for you at the end.`;
const item = (type: string, text?: string) => ({
  type: "item/completed",
  data: { item: { type, ...(text ? { text } : {}) } },
});
const turn = (items: object[], error: object): TurnOutcome => {
  const rows = [
    { type: "turn/started", data: {} },
    ...items,
    { type: "provider/error", data: error },
    { type: "turn/completed", data: { status: "failed" } },
  ].map((r, i) => ({ seq: i + 1, scope: { kind: "turn", turnId: "turn_1" }, ...r }));
  return reduceTurns(rows as EventRowLike[])[0] as TurnOutcome;
};
const echo = (text: string) => ({ message: "Provider error", detail: text });
const whole = [item("commandExecution"), item("agentMessage", REPORT), item("reasoning")];
const DONE = { rev: 2, status: "done" as const, files: ["/tmp/ledger.md"], sources: [] };

async function end(o: TurnOutcome, cliEnvelope: Task["cliEnvelope"] | null = DONE) {
  const { rt, store } = await fakeRuntime({ interactions: { list: async () => [] } });
  const task = {
    ref: "t1",
    title: "Ledger",
    brief: "b",
    state: "running",
    threadId: "thr_w",
    revision: 2,
    createdAt: "2026-12-17T10:00:00Z",
    needsYou: null,
    eventCursor: 0,
    ...(cliEnvelope ? { cliEnvelope } : {}),
  } as unknown as Task;
  store.require("s").tasks.tasks.push(task);
  rt.roles.set("thr_w", { slug: "s", role: "worker", ref: "t1" });
  await store.run("s", () =>
    (
      rt as unknown as { onWorkerOutcome: (s: string, t: Task, o: unknown) => Promise<void> }
    ).onWorkerOutcome("s", task, o),
  );
  const cards = store.view("s").filter((e) => e.kind === "task");
  return { task, cards, book: await rt.loadLimitBook() };
}

test("a marked report before a late provider error is a finished result with its whole text", async () => {
  for (const [text, cli] of [
    [REPORT, DONE],
    [`STATUS: done\n${REPORT}`, null],
  ] as const) {
    const o = turn([item("commandExecution"), item("agentMessage", text)], echo(text));
    const { task, cards, book } = await end(o, cli);
    expect(task.state).toBe("done");
    expect(task.result?.status).toBe("done");
    expect(task.result?.text).toEndWith("Two decisions wait for you at the end.");
    expect(task.cliEnvelope).toBeUndefined();
    expect(task.recovery ?? null).toBeNull();
    expect(book).toEqual({});
    expect(cards.map((c) => (c as { event?: string }).event)).not.toContain("failed");
    expect(JSON.stringify(cards)).toContain("Two decisions wait for you at the end.");
  }
});

test("a turn that broke off, a limit and an unmarked or older report stay failures", async () => {
  const at = (o: TurnOutcome, cliEnvelope: Task["cliEnvelope"] | null = DONE) =>
    reportedEnd({ revision: 2, ...(cliEnvelope ? { cliEnvelope } : {}) }, o).status;
  expect(at(turn(whole, echo(REPORT)))).toBe("completed");
  // `bb agents result done` ran, the report was never written.
  const interim = [item("agentMessage", "Writing it up."), item("commandExecution")];
  expect(at(turn(interim, echo("boom")))).toBe("failed");
  expect(at(turn(whole, { ...echo("x"), errorInfo: { category: "rate-limit" } }))).toBe("failed");
  // The provider's own last line is no report; the worker's STATUS: line is.
  for (const notice of ["You've hit your weekly limit", "API Error: 529", "Prompt is too long"])
    expect(at(turn([item("agentMessage", notice)], echo(notice)))).toBe("failed");
  const short = "Sent the form.\nSTATUS: done";
  expect(at(turn([item("agentMessage", short)], echo(short)), null)).toBe("completed");
  // A short report the model wrote itself counts; the events tell (`markWritten`).
  const own = { ...turn([item("agentMessage", "Sent.")], echo("Sent.")), written: true };
  expect(at(own)).toBe("completed");
  expect(at({ ...turn(whole, echo(REPORT)), written: false })).toBe("failed");
  expect(at(turn(whole, echo(REPORT)), null)).toBe("failed");
  expect(at(turn(whole, echo(REPORT)), { ...DONE, rev: 1 })).toBe("failed");
  // And the failed end is told as before.
  const { task } = await end(turn(interim, echo("boom")));
  expect(task.state).toBe("failed");
});

test("AGT-589: structured provider errors and streamed notices are never promoted or copied into details", async () => {
  const errText = "⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.";
  const categories = [
    "authentication",
    "bad-request",
    "insufficient-credits",
    "network",
    "overloaded",
    "rate-limit",
    "server-error",
    "timeout",
    "unauthorized",
    "unknown",
  ];
  for (const category of categories) {
    const o: TurnOutcome = {
      ...turn([item("agentMessage", "Some text")], {
        message: "Some text",
        errorInfo: { category },
      }),
      written: true,
    };
    expect(writtenEnd(o)).toBeNull();
    expect(answeredEnd(o).status).toBe("failed");
    expect(reportedEnd({ revision: 2, cliEnvelope: DONE }, o).status).toBe("failed");
  }

  // Even without errorCategory, streamed antigravity-plus notices with item/started stay failed.
  for (const notice of [
    `\n${errText}\n`,
    "⚠️ INTERNAL (code: 500): backend failed",
    "⚠ failed to construct executor: missing credentials",
  ]) {
    const rows = [
      { type: "turn/started", data: {} },
      { type: "item/started", data: { item: { id: "msg_1", type: "agentMessage" } } },
      {
        type: "item/completed",
        data: { item: { id: "msg_1", type: "agentMessage", text: notice } },
      },
      { type: "turn/completed", data: { status: "failed", error: { message: notice.trim() } } },
    ].map((r, i) => ({ seq: i + 1, scope: { kind: "turn", turnId: "turn_1" }, ...r }));
    const outcomes = reduceTurns(rows as EventRowLike[]);
    await markWritten(
      outcomes,
      async () => rows.filter((r) => r.type === "item/started") as EventRowLike[],
    );
    const o = outcomes[0] as TurnOutcome;
    expect(o.written).toBe(true);
    expect(writtenEnd(o)).toBeNull();
    expect(answeredEnd(o).status).toBe("failed");
    expect(reportedEnd({ revision: 2, cliEnvelope: DONE }, o).status).toBe("failed");
  }

  // Preserved AGT-576 behavior: a real model answer followed by a late unstructured error still completes.
  const realAnswer = "Here is the complete answer you asked for.";
  const okOutcome: TurnOutcome = {
    ...turn([item("agentMessage", realAnswer)], echo(realAnswer)),
    written: true,
  };
  expect(writtenEnd(okOutcome)).toBe(realAnswer);
  expect(answeredEnd(okOutcome).status).toBe("completed");
  expect(answeredEnd(okOutcome).text).toBe(realAnswer);
});
