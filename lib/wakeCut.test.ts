// AGT-515: the state block shows a result's start only. A cut one says so and
// how to read it, and a wake about it tells the front desk to read it first.
// Seen 2026-12-11: a desk answered the user from 300 of a result's 727 characters.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { buildFrontDeskInput, CUT_RESULT_LINE, WAKE_CARD_LINE } from "./stateblock.ts";
import { newAgentJson } from "./store.ts";
import { readTask } from "./tasks.ts";
import type { PublicEntry, Task, TaskEntry } from "./types.ts";

const entry = (text: string, extra: Partial<TaskEntry> = {}): TaskEntry => ({
  id: "c_000002",
  ts: "2026-12-11T09:22:00.000Z",
  kind: "task",
  task: "t_aaaaaa",
  thread: null,
  event: "result",
  title: "Buyers",
  model: "m",
  text,
  ...extra,
});

const mark = (n: number) => `… [cut: ${n} characters; full text: agents_task_read t_aaaaaa]`;

/** The input of a wake about t_aaaaaa; `history`: a fresh desk thread. */
function wake(entries: PublicEntry[], history = false, seen: string | null = null) {
  const agent = newAgentJson({ slug: "s", name: "S" });
  if (seen) agent.stateCursor = seen;
  agent.frontDesk.historySentForGeneration = agent.frontDesk.generation - (history ? 1 : 0);
  return buildFrontDeskInput({
    agent,
    entries,
    tasks: [],
    tailEntries: 20,
    now: Date.parse("2026-12-11T09:23:00.000Z"),
    sender: { kind: "user" },
    replyToRef: null,
    attachments: [],
    correlationKey: "wake:t_aaaaaa:1",
    wakeRef: "t_aaaaaa",
    userText: null,
    agentOnly: true,
    resultCard: "pending",
  }).items.map((i) => i.text);
}

const wakeItem = (items: string[]) => items.find((t) => t.startsWith("<agents-wake>")) ?? "";

test("a new result over 300 characters is marked as cut and the wake says to read it first", () => {
  for (const extra of [
    {},
    { event: "review" },
    { event: "failed" },
    { event: "needs_you", needsType: "question" },
  ] as Array<Partial<TaskEntry>>) {
    const long = wake([entry("x".repeat(301), extra)]);
    expect(long.join("\n")).toContain(`${"x".repeat(299)}${mark(301)}`);
    expect(wakeItem(long)).toBe(
      `<agents-wake>act on: ref t_aaaaaa</agents-wake>\n${CUT_RESULT_LINE}\n${WAKE_CARD_LINE.pending}`,
    );
    const short = wake([entry("x".repeat(300), extra)]).join("\n");
    expect(short).toContain("x".repeat(300));
    expect(short).not.toContain("[cut:");
    expect(short).not.toContain(CUT_RESULT_LINE);
  }
});

test("the history tail marks a result over 400, and the wake rule follows what is shown", () => {
  const long = wake([entry("y".repeat(401))], true);
  expect(long.join("\n")).toContain(`${"y".repeat(399)}${mark(401)}`);
  expect(wakeItem(long)).toContain(CUT_RESULT_LINE);
  // 301 to 400 characters are whole in the history: no mark, so no rule.
  const whole = wake([entry("y".repeat(400))], true).join("\n");
  expect(whole).toContain("y".repeat(400));
  expect(whole).not.toContain("[cut:");
  expect(whole).not.toContain(CUT_RESULT_LINE);
  // An earlier turn already showed it (the user wrote in between): the wake still says it.
  const seen = wake([entry("y".repeat(301))], false, "c_000002");
  expect(seen.join("\n")).not.toContain("301 characters");
  expect(wakeItem(seen)).toContain(CUT_RESULT_LINE);
  // Another work's cut result does not make this wake's own short one a fragment.
  const other = wake([
    entry("z".repeat(900), { task: "t_bbbbbb" }),
    entry("Done.", { id: "c_000003" }),
  ]);
  expect(wakeItem(other)).not.toContain(CUT_RESULT_LINE);
});

test("agents_task_read with the mark's ref gives the whole result, its last line too", async () => {
  const { rt } = await fakeRuntime({});
  const text = `${"Line of the report.\n".repeat(100)}LAST-FACT 4417`;
  rt.store.require("s").tasks.tasks.push({
    ref: "t_aaaaaa",
    title: "Buyers",
    kind: "text",
    where: { mode: "scratch" },
    state: "done",
    modelLabel: "m",
    needsYou: null,
    lastInstruction: null,
    result: { status: "done", text, turnId: null },
  } as unknown as Task);
  const shown = wake([entry(text)]).join("\n");
  expect(shown).not.toContain("LAST-FACT");
  const ref = /full text: agents_task_read (t_[a-z0-9]+)\]/.exec(shown)?.[1] ?? "";
  expect(await readTask(rt, "s", ref)).toContain("LAST-FACT 4417");
});
