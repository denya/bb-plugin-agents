// A model pick reaches work, follow-ups and wakes.

import { expect, test } from "bun:test";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { updateAgent } from "./ops.ts";
import { startTask, tellTask } from "./tasks.ts";
import type { ModelPick, Task } from "./types.ts";

const FABLE: ModelPick = {
  provider: "claude-code",
  model: "claude-fable-5-2",
  reasoning: "high",
  label: "Fable 5.2 · high",
};
const SOL: ModelPick = {
  provider: "codex",
  model: "gpt-6.2-sol",
  reasoning: "high",
  label: "Sol 6.2 · high",
};

const catalog = async ({ providerId }: { providerId: string }) => ({
  models:
    providerId === "codex"
      ? [{ id: "gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "Sol", isDefault: true }]
      : [
          {
            id: "claude-fable-5-2",
            model: "claude-fable-5-2",
            displayName: "Fable 5.2",
            isDefault: false,
          },
          {
            id: "claude-sonnet-5-5",
            model: "claude-sonnet-5-5",
            displayName: "Sonnet 5.5",
            isDefault: true,
          },
        ],
  modelLoadError: null,
});

test("a picked turn starts work on the pick, except images; the task stores the pick", async () => {
  const { rt } = await fakeRuntime({}, { providers: { models: catalog, list: async () => [] } });
  rt.settings = { ...rt.settings, maxWorkers: 0 }; // keep the task queued: no spawn in a unit test
  rt.store.require("s").agent.frontDesk.turnPick = FABLE;
  const brief = { title: "Draft", brief: "Write it.", where: { mode: "scratch" as const } };
  await startTask(rt, "s", { ...brief, kind: "text", provider: "codex", model: "gpt-6.2-sol" });
  await startTask(rt, "s", { ...brief, kind: "image", provider: "codex", model: "gpt-6.2-sol" });
  const [text, image] = rt.store.require("s").tasks.tasks;
  expect(text).toMatchObject({
    provider: "claude-code",
    model: "claude-fable-5-2",
    reasoning: "high",
    pick: FABLE,
  });
  expect(image).toMatchObject({ provider: "codex", model: "gpt-6.2-sol" });
  expect(image?.pick).toEqual(FABLE);
});

test("follow-ups always name the model; a pick on another provider is not applied", async () => {
  const sends: Array<Record<string, unknown>> = [];
  const { rt } = await fakeRuntime({ send: async (a: Record<string, unknown>) => sends.push(a) });
  const task = {
    ref: "t_aaaaaa",
    title: "Draft",
    state: "running",
    threadId: "thr_w",
    provider: "claude-code",
    model: "claude-sonnet-5-5",
    modelLabel: "Sonnet 5.5",
    reasoning: "low",
    route: undefined,
  } as unknown as Task;
  rt.store.require("s").tasks.tasks.push(task);
  const fd = rt.store.require("s").agent.frontDesk;

  fd.turnPick = FABLE;
  await tellTask(rt, "s", { ref: task.ref, message: "a", mode: "queue" });
  fd.turnPick = SOL;
  const other = await tellTask(rt, "s", { ref: task.ref, message: "b", mode: "queue" });
  fd.turnPick = null;
  await tellTask(rt, "s", { ref: task.ref, message: "c", mode: "queue" });

  expect(sends.map((s) => [s.model, s.reasoningLevel])).toEqual([
    ["claude-fable-5-2", "high"],
    ["claude-sonnet-5-5", "low"],
    ["claude-sonnet-5-5", "low"],
  ]);
  expect(other.note).toContain("kept it");
});

test("a wake carries the task's pick into the dispatcher's turn", async () => {
  const sends: Array<Record<string, unknown>> = [];
  const { rt } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status: "idle", queuedMessageCount: 0 }),
    queuedMessages: { list: async () => [] },
    interactions: { list: async () => [] },
    send: async (a: Record<string, unknown>) => {
      sends.push(a);
      return { delivery: "sent", messageSequence: 1 };
    },
  });
  for (const pick of [FABLE, SOL]) {
    const task = {
      ref: "t_bbbbbb",
      revision: sends.length + 1,
      title: "R",
      pick,
    } as unknown as Task;
    rt.store.require("s").tasks.tasks = [task];
    startTurn(rt.store.require("s").agent.frontDesk, null);
    (rt as unknown as { awaiting: Map<string, number> }).awaiting.clear();
    await rt.sendWake("s", task);
    expect(rt.store.require("s").agent.frontDesk.turnPick).toEqual(pick);
  }
  // Same provider as the dispatcher: the pick's model; another provider: the default.
  expect(sends.map((s) => s.model)).toEqual(["claude-fable-5-2", "m"]);
});

test("an agent's model is checked against the catalog; a refused update changes nothing", async () => {
  const models = async () => ({
    models: [
      {
        id: "claude-sonnet-5-5",
        model: "claude-sonnet-5-5",
        displayName: "Sonnet 5.5",
        isDefault: true,
        supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }],
      },
    ],
    modelLoadError: null,
  });
  const { rt } = await fakeRuntime({}, { providers: { models, list: async () => [] } });
  await expect(
    updateAgent(rt, { slug: "s", name: "Renamed", model: { model: "nope", reasoning: "low" } }),
  ).rejects.toThrow(/Unknown model/);
  await expect(
    updateAgent(rt, { slug: "s", model: { model: "claude-sonnet-5-5", reasoning: "max" } }),
  ).rejects.toThrow(/no reasoning level/);
  expect(rt.store.require("s").agent).toMatchObject({ name: "S", model: null });
  await updateAgent(rt, { slug: "s", model: { model: "claude-sonnet-5-5", reasoning: "low" } });
  expect(rt.store.require("s").agent.model).toEqual({
    provider: "claude-code",
    model: "claude-sonnet-5-5",
    reasoning: "low",
  });
});
