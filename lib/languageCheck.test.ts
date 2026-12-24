// The language check before a result is published (money-ux plan step 4).

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { expectedLanguage, wrongScript } from "./language.ts";
import type { TurnOutcome } from "./turns.ts";
import type { Task } from "./types.ts";

const EN =
  "Recorded three transactions in BudgetApp: Taxi 12.40 €, Grocer 31.05 €, Courier 18.90 €.";
const RU = "Внёс три операции в BudgetApp: Taxi 12,40 €, Grocer 31,05 €, Courier 18,90 €.";

test("wrongScript: Russian due, English prose is wrong; tables, code and links do not count", () => {
  expect(wrongScript(EN, "Russian")).toBe(true);
  expect(wrongScript(RU, "Russian")).toBe(false);
  expect(
    wrongScript(`${RU}\n\n| Payee | Amount |\n|---|--:|\n| Taxi Co SL | 12.40 € |`, "Russian"),
  ).toBe(false);
  expect(wrongScript(`${RU}\n\`\`\`\nconst total = sumTransactions(list)\n\`\`\``, "Russian")).toBe(
    false,
  );
  expect(wrongScript("Внёс три операции, категории известные, вопросов нет.", "English")).toBe(
    true,
  );
  expect(wrongScript(EN, "Spanish")).toBe(false);
  // Too little text, or no language due: says nothing.
  expect(wrongScript("Done: BudgetApp ok", "Russian")).toBe(false);
  expect(wrongScript(EN, null)).toBe(false);
});

test("expectedLanguage: the follow-up's language, else the brief's last line", () => {
  expect(expectedLanguage({ brief: "Do X\nResult language: Russian" })).toBe("Russian");
  expect(expectedLanguage({ brief: "Do X\nResult language: Russian", language: "Spanish" })).toBe(
    "Spanish",
  );
  expect(expectedLanguage({ brief: "Do X" })).toBeNull();
});

type Outcome = (slug: string, task: Task, o: TurnOutcome) => Promise<void>;

test("an English result in a Russian task is not published; one retry; the second one is", async () => {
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
    // Left by an earlier build: neither says anything now.
    brief: "Внеси скриншоты\nReply language check: x\nResult language: Russian",
    draftLanguage: "Spanish",
    createdAt: new Date().toISOString(),
  } as unknown as Task;
  rt.store.require("s").tasks.tasks = [task];
  const onOutcome = (rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.bind(rt);
  const results = () => rt.store.view("s").filter((e) => e.kind === "task" && e.event === "result");

  await onOutcome("s", task, {
    turnId: "u1",
    status: "completed",
    text: `STATUS: done\n${EN}`,
    error: null,
    seq: 5,
  });
  expect(results()).toHaveLength(0);
  expect(task.state).toBe("running");
  expect(sends).toHaveLength(1);
  expect(sends[0]?.threadId).toBe("thr_w");
  expect(JSON.stringify(sends[0]?.input)).toContain("in Russian");

  const draft = '```json\n{"draft": "Good morning, Friday works for us."}\n```\n';
  await onOutcome("s", task, {
    turnId: "u2",
    status: "completed",
    text: `${draft}STATUS: done\n${EN}`,
    error: null,
    seq: 9,
  });
  expect(results()).toHaveLength(1);
  expect(task.state).toBe("done");
  expect(sends).toHaveLength(1);
});
