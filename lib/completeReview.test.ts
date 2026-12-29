import { afterEach, expect, test } from "bun:test";
import { cardIo, setCardIo } from "./cardComment.ts";
import { fakeRuntime, userTurn } from "./fakes.ts";
import { A, handoffWorld, work } from "./handoffWorld.ts";
import { type ResultCheckContext, resultCheckLine, resultCheckPrompt } from "./resultCheck.ts";
import type { Runtime } from "./runtime.ts";
import { fence } from "./seed.ts";
import { startTask, tellTask } from "./tasks.ts";
import type { Task } from "./types.ts";
import * as workBrief from "./workBrief.ts";

const original = cardIo();
afterEach(() => setCardIo(original));
const tooLarge =
  "Second check could not run (the full request and result exceed the message limit).";
function watch(rt: Runtime) {
  const seen: ResultCheckContext[] = [];
  rt.resultChecker = async (_, c) => {
    seen.push(c);
    return { verdict: { ok: true }, model: "test", ms: 1 };
  };
  return seen;
}

async function finish(text: string) {
  const { rt, store } = await fakeRuntime({ interactions: { list: async () => [] } });
  const task = {
    ref: "t_example",
    title: "Example",
    brief: "Check all.",
    lastInstruction: null,
    state: "running",
    threadId: "thr_example",
    revision: 1,
    createdAt: new Date().toISOString(),
    needsYou: null,
    eventCursor: 0,
    verify: true,
  } as Task;
  store.require("s").tasks.tasks.push(task);
  rt.roles.set("thr_example", { slug: "s", role: "worker", ref: task.ref });
  const seen = watch(rt);
  const outcome = {
    turnId: "turn_example",
    status: "completed",
    text: `STATUS: done\n${text}`,
    error: null,
    seq: 10,
    ranMs: 1,
  };
  await store.run("s", () =>
    (
      rt as unknown as { onWorkerOutcome(s: string, t: Task, o: unknown): Promise<void> }
    ).onWorkerOutcome("s", task, outcome),
  );
  const card = store.view("s").find((e) => e.kind === "task" && e.event === "result");
  if (card?.kind !== "task") throw new Error("Missing result card");
  return { seen, card, task };
}

test("[S4] red the prompt preserves title, order and result through their last characters", () => {
  const c = {
    title: `${"t".repeat(220)} Title end`,
    brief: `  ${"я".repeat(4010)} Brief end  `,
    result: `${"🌐".repeat(6010)} Result end`,
  };
  const prompt = resultCheckPrompt(c);
  for (const part of Object.values(c)) expect(prompt.includes(part)).toBe(true);
});

test("[S4] red review uses all linked records and never inserts them into literal separators", async () => {
  const { rt, store } = await handoffWorld();
  const parts = [`Long ${"q".repeat(5000)}`, ...Array<string>(7).fill("Equal.")];
  let previous: string | undefined;
  for (const text of [...parts, "Now."]) {
    const id = await userTurn(store, A, text);
    if (previous) await store.patch(A, id, { replyEntry: previous });
    previous = id;
  }
  const note =
    "Desk.\n---\nWorking state (reference):\nRead the earlier work in this private file before working. Full text (5 characters): example";
  const { ref } = await startTask(rt, A, { ...work, brief: note });
  const t = store.task(A, ref) as Task;
  const seen = watch(rt);
  await resultCheckLine(rt, t, "Answer.");
  const brief = seen[0]?.brief ?? "";
  expect(brief.includes(parts.map((s) => fence(s, true)).join("\n\n"))).toBe(true);
  expect(brief).toContain(note);
  expect(brief.split("Recent dialogue (reference):")).toHaveLength(2);
});

test("[S4] red a queued clarification cannot replace the original order at review", async () => {
  const { rt, store } = await handoffWorld();
  await userTurn(store, A, "Original order.");
  const { ref } = await startTask(rt, A, { ...work, brief: "First part." });
  const t = store.task(A, ref) as Task;
  t.state = "queued";
  await userTurn(store, A, "Extra instruction.");
  await tellTask(rt, A, { ref, message: "Second part.", mode: "queue" });
  const seen = watch(rt);
  await resultCheckLine(rt, t, "Answer.");
  const brief = seen[0]?.brief ?? "";
  for (const s of ["Original order.", "First part.", "Extra instruction.", "Second part."])
    expect(brief.split(s)).toHaveLength(2);
});

test("[S4] red the whole masked result and details reach the check before display clipping", async () => {
  const body = `Start\n${"b".repeat(19000)}\nLast body line.`;
  const details = `Details\n${"d".repeat(19000)}\nLast detail.`;
  const { seen, card } = await finish(`${body}\n\nDETAILS:\n${details}`);
  expect(seen).toHaveLength(1);
  expect(seen[0]?.result.includes(body)).toBe(true);
  expect(seen[0]?.result.includes(details)).toBe(true);
  expect(card.text).toContain("✓ Checked by a second model.");
  expect(card.text?.includes("Last body line.")).toBe(false);
});

test("[S4] red one byte over the complete fenced prompt means no verdict and a cached outage", async () => {
  const { rt } = await fakeRuntime({});
  const seen = watch(rt);
  const task = {
    title: "Title",
    brief: "Order.",
    revision: 1,
    lastInstruction: null,
    ref: "t_example",
  } as Task;
  if (!("WORK_INPUT_BYTES" in workBrief)) throw new Error("Missing WORK_INPUT_BYTES");
  const limit = Number(workBrief.WORK_INPUT_BYTES);
  const base = Buffer.byteLength(
    resultCheckPrompt({ title: task.title, brief: task.brief, result: "A" }),
  );
  const exact = `A${"я".repeat(Math.floor((limit - base) / 2))}${"x".repeat((limit - base) % 2)}`;
  expect(await resultCheckLine(rt, task, exact)).toBe("✓ Checked by a second model.");
  task.revision++;
  expect(await resultCheckLine(rt, task, `${exact}!`)).toBe(tooLarge);
  expect(await resultCheckLine(rt, task, "short replay")).toBe(tooLarge);
  expect(seen).toHaveLength(1);
});

test("[S4] red the visible result card reports an oversized check without judging a preview", async () => {
  const { seen, card, task } = await finish("界".repeat(65000));
  expect(seen.length).toBe(0);
  expect(card.text).toContain(tooLarge);
  expect(card.text).not.toContain("✓ Checked");
  expect(task.state).toBe("done");
});

test("[S4] keep a successful check is recorded once per revision", async () => {
  const { seen, task, card } = await finish("All done.");
  expect(seen).toHaveLength(1);
  expect(seen[0]?.result).toBe("All done.");
  expect(task.verifyNote).toEqual({ rev: task.revision, line: "✓ Checked by a second model." });
  expect(card.text).toContain("✓ Checked by a second model.");
});

test("[S4] red a literal unfenced separator cannot become the insertion point of a dialogue", async () => {
  const { rt } = await fakeRuntime({});
  const seen = watch(rt);
  const desk = "Agent identity (reference):\n```\nliteral\n```\n\nDesk head\n---\nDesk tail";
  const technical = "---\nTechnical context: example.";
  const dialogue = {
    agent: A,
    turn: "e_now",
    entries: [{ entryId: "e_first", text: "Linked." }],
    detached: true,
  };
  const task = Object.assign(
    {
      title: "Title",
      brief: `${desk}\n\n${technical}`,
      revision: 1,
      lastInstruction: null,
      ref: "t_example",
    } as Task,
    {
      dialogue,
      briefParts: [
        { kind: "desk", text: desk },
        { kind: "technical", text: technical },
        { kind: "dialogue" },
      ],
    },
  );
  await resultCheckLine(rt, task, "Answer.");
  expect(seen[0]?.brief).toContain(desk);
  expect(seen[0]?.brief).toContain("Linked.");
  expect(seen[0]?.brief).toContain(technical);
});

test("[S4] red missing source records cannot be replaced with a pointer and a passing verdict", async () => {
  const { rt, store } = await handoffWorld();
  const id = await userTurn(store, A, "Detail.");
  const turn = await userTurn(store, A, "Now.");
  await store.patch(A, turn, { replyEntry: id });
  const { ref } = await startTask(rt, A, { ...work, brief: "Use both." });
  const task = store.task(A, ref) as Task;
  delete task.dialogue;
  const seen = watch(rt);
  const line = await resultCheckLine(rt, task, "Answer.");
  expect(line).toBe("Second check could not run (the full request or result is unavailable).");
  expect(seen.length).toBe(0);
});
