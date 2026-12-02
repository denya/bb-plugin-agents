// B-065 (AGT-61): a worker's native question (AskUserQuestion) is sent back
// once per revision as «end with STATUS: question»; no yellow card.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { NATIVE_QUESTION_REDIRECT, type Runtime } from "./runtime.ts";
import type { Task } from "./types.ts";

const question = (id: string, origin: Record<string, string> | null) => ({
  id,
  createdAt: 1,
  status: "pending",
  ...(origin ? { origin } : {}),
  payload: {
    kind: "user_question",
    questions: [{ id: "q1", prompt: "Which day?", allowFreeText: true, multiSelect: false }],
  },
});
const provider = { kind: "provider", providerId: "claude-code" };

async function setup(extra: Partial<Task> = {}) {
  const resolved: Array<{ interactionId: string; resolution: unknown }> = [];
  const { rt, store } = await fakeRuntime({
    interactions: {
      list: async () => [],
      resolve: async (a: { interactionId: string; resolution: unknown }) => {
        resolved.push(a);
      },
    },
  });
  const task = {
    ref: "t1",
    title: "Plan the trip",
    state: "running",
    threadId: "thr_w",
    revision: 1,
    createdAt: "2026-11-30T01:00:00Z",
    needsYou: null,
    ...extra,
  } as unknown as Task;
  store.require("s").tasks.tasks.push(task);
  rt.roles.set("thr_w", { slug: "s", role: "worker", ref: "t1" });
  return { rt, task, resolved };
}
const settle = (rt: Runtime) => rt.store.run("s", async () => undefined);

test("a provider's native question is answered back once per revision; the second shows the card", async () => {
  const { rt, task, resolved } = await setup();
  rt.onInteractionPending({ id: "thr_w" } as never, question("int_1", provider) as never);
  await settle(rt);
  expect(task.state).toBe("running");
  expect(resolved).toHaveLength(1);
  expect(resolved[0]?.resolution).toEqual({
    kind: "user_answer",
    answers: { q1: { selected: [], freeText: NATIVE_QUESTION_REDIRECT } },
  });
  // A question with no origin is a provider's too; it is the second this revision.
  rt.onInteractionPending({ id: "thr_w" } as never, question("int_2", null) as never);
  await settle(rt);
  expect(resolved).toHaveLength(1);
  expect(task.state).toBe("needs_you");
});

test("a plugin's question card and the user's own thread are never answered", async () => {
  const plugin = await setup();
  plugin.rt.onInteractionPending(
    { id: "thr_w" } as never,
    question("int_p", { kind: "plugin", pluginId: "x" }) as never,
  );
  await settle(plugin.rt);
  expect(plugin.resolved).toHaveLength(0);
  const routed = await setup({ route: { threadId: "thr_w" } } as unknown as Partial<Task>);
  routed.rt.onInteractionPending({ id: "thr_w" } as never, question("int_r", provider) as never);
  await settle(routed.rt);
  expect(routed.resolved).toHaveLength(0);
});
