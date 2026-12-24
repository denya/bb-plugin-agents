// A result is published in the language the worker wrote it in (AGT-645).

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import type { TurnOutcome } from "./turns.ts";
import type { Task } from "./types.ts";

const EN =
  "Recorded three transactions in BudgetApp: Taxi 12.40 €, Grocer 31.05 €, Courier 18.90 €.";
const RU = "Внёс три операции в учёт: такси 12,40 €, продукты 31,05 €, доставка 18,90 €.";

type Outcome = (slug: string, task: Task, o: TurnOutcome) => Promise<void>;

test("a result in another script than its task's language is published as it is, with no message to the worker", async () => {
  const sends: Array<Record<string, unknown>> = [];
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({ id: a.threadId, environmentId: null }),
    storageLocation: async () => ({ storageRootPath: "/nowhere" }),
    send: async (a: Record<string, unknown>) => {
      sends.push(a);
      return { delivery: "sent", messageSequence: 1 };
    },
    interactions: { list: async () => [] },
  });
  const task = {
    ref: "t_lang01",
    revision: 1,
    title: "BudgetApp",
    state: "running",
    threadId: "thr_w",
    environmentId: "env_x",
    eventCursor: 0,
    wake: false,
    pick: null,
    model: "w",
    reasoning: "medium",
    kind: "scratch",
    brief: "Внеси скриншоты\nResult language: Russian",
    createdAt: new Date().toISOString(),
  } as unknown as Task;
  rt.store.require("s").tasks.tasks = [task];
  const onOutcome = (rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.bind(rt);
  const results = () => rt.store.view("s").filter((e) => e.kind === "task" && e.event === "result");

  for (const [i, [language, text]] of (
    [
      ["Russian", EN],
      ["English", RU],
    ] as const
  ).entries()) {
    Object.assign(task, { state: "running", result: null, revision: i + 1, language });
    await onOutcome("s", task, {
      turnId: `u${i}`,
      status: "completed",
      text: `STATUS: done\n${text}`,
      error: null,
      seq: 5 + i,
    });
    expect(task.state).toBe("done");
    expect(task.result?.text).toBe(text);
    expect(results()).toHaveLength(i + 1);
    expect(results().at(-1)).toMatchObject({ text });
  }
  expect(sends).toEqual([]);
});
