// A model pick reaches front-desk turns and wakes. Workers keep their own model.

import { expect, test } from "bun:test";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { updateAgent } from "./ops.ts";
import { Store } from "./store.ts";
import { resolveModel, startTask, tellTask } from "./tasks.ts";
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

test("the desk pick leaves explicit and image worker models alone", async () => {
  const { rt } = await fakeRuntime({}, { providers: { models: catalog, list: async () => [] } });
  rt.settings = { ...rt.settings, maxWorkers: 0 };
  rt.store.require("s").agent.frontDesk.turnPick = FABLE;
  const brief = { title: "Draft", brief: "Write it.", where: { mode: "scratch" as const } };
  await startTask(rt, "s", { ...brief, kind: "text", provider: "codex", model: "gpt-6.2-sol" });
  await startTask(rt, "s", { ...brief, kind: "image", provider: "codex", model: "gpt-6.2-sol" });
  const tasks = rt.store.require("s").tasks.tasks;
  expect(tasks).toHaveLength(2);
  for (const task of tasks) {
    expect(task).toMatchObject({
      provider: "codex",
      model: "gpt-6.2-sol",
      modelSource: "explicit",
    });
    expect(task.pick).toBeUndefined();
  }
});

test("an Opus desk choice keeps each requested ensemble model on its own catalog entry", async () => {
  const catalogs: Record<string, string[]> = {
    codex: ["gpt-6-astra", "gpt-6.2-astra", "gpt-spark"],
    "claude-code": [
      "fable",
      "claude-fable-5-1",
      "claude-fable-5-2",
      "claude-opus-5-5",
      "claude-spark",
    ],
    "acp-antigravity": ["gemini-pro-orchestrator-neon", "gemini-4-neon"],
  };
  let catalogFailure: "error" | "throw" | undefined;
  const { rt } = await fakeRuntime(
    {},
    {
      providers: {
        models: async ({ providerId }: { providerId: string }) => {
          if (providerId === "claude-code" && catalogFailure === "throw")
            throw new Error("offline");
          return {
            models: (catalogs[providerId] ?? []).map((model) => ({
              id: model,
              model,
              displayName: model,
            })),
            modelLoadError: providerId === "claude-code" && catalogFailure ? "offline" : null,
          };
        },
        list: async () => Object.keys(catalogs).map((id) => ({ id, available: true })),
      },
    },
  );
  rt.settings = { ...rt.settings, maxWorkers: 0 };
  rt.store.require("s").agent.frontDesk.turnPick = {
    provider: "claude-code",
    model: "claude-opus-5-5",
    reasoning: "medium",
    label: "Opus 5.5",
  };
  const brief = {
    brief: "Design it.",
    kind: "architecture" as const,
    where: { mode: "scratch" as const },
  };
  for (const model of ["Fable", "Neon", "astra"])
    await startTask(rt, "s", { ...brief, title: model, model });

  const workers = rt.store.require("s").tasks.tasks;
  expect(workers.map(({ provider, model, modelSource }) => [provider, model, modelSource])).toEqual(
    [
      ["claude-code", "claude-fable-5-2", "explicit"],
      ["acp-antigravity", "gemini-4-neon", "explicit"],
      ["codex", "gpt-6.2-astra", "explicit"],
    ],
  );
  await expect(startTask(rt, "s", { ...brief, title: "Ambiguous", model: "6" })).rejects.toThrow(
    /Ambiguous model.*codex\/gpt-6-astra.*codex\/gpt-6.2-astra/,
  );
  await expect(
    startTask(rt, "s", { ...brief, title: "Missing", model: "Imaginary" }),
  ).rejects.toThrow(/Unknown model.*Valid models:.*codex\/gpt-6.2-astra/);
  await expect(
    startTask(rt, "s", { ...brief, title: "Ambiguous spark", model: "spark" }),
  ).rejects.toThrow(/Ambiguous model.*codex\/gpt-spark.*claude-code\/claude-spark/);
  for (const failure of ["error", "throw"] as const) {
    catalogFailure = failure;
    await expect(
      startTask(rt, "s", { ...brief, title: "Incomplete spark", model: "spark" }),
    ).rejects.toThrow(/catalogs are unavailable: claude-code/);
  }
  expect(workers).toHaveLength(3);
  expect(await resolveModel(rt, { ...brief, provider: "codex", model: "gpt-spark" })).toMatchObject(
    { provider: "codex", model: "gpt-spark" },
  );
  expect(await resolveModel(rt, { ...brief, model: "Astra" })).toMatchObject({
    provider: "codex",
    model: "gpt-6.2-astra",
  });
  catalogs.codex = ["gpt-6-astra"];
  await expect(
    startTask(rt, "s", { ...brief, title: "Unavailable", model: "Astra" }),
  ).rejects.toThrow(/gpt-6.2-astra.*unavailable.*Valid models:.*codex\/gpt-6-astra/);
});

test("follow-ups use the worker model with any desk pick", async () => {
  const sends: Array<Record<string, unknown>> = [];
  const { rt } = await fakeRuntime(
    { send: async (a: Record<string, unknown>) => sends.push(a) },
    {
      providers: {
        models: async () => ({ models: [{ id: "claude-sonnet-5-5", model: "claude-sonnet-5-5" }] }),
      },
    },
  );
  const task = {
    ref: "t_aaaaaa",
    title: "Draft",
    state: "running",
    threadId: "thr_w",
    provider: "claude-code",
    model: "claude-sonnet-5-5",
    modelSource: "explicit",
    modelLabel: "Sonnet 5.5",
    reasoning: "low",
    workerModelPin: { provider: "claude-code", model: "claude-sonnet-5-5", reasoning: "low" },
    where: { mode: "scratch" },
    route: undefined,
  } as unknown as Task;
  rt.store.require("s").tasks.tasks.push(task);
  const fd = rt.store.require("s").agent.frontDesk;

  fd.turnPick = FABLE;
  await tellTask(rt, "s", { ref: task.ref, message: "a", mode: "queue" });
  fd.turnPick = SOL;
  await tellTask(rt, "s", { ref: task.ref, message: "b", mode: "queue" });
  fd.turnPick = null;
  await tellTask(rt, "s", { ref: task.ref, message: "c", mode: "queue" });

  expect(sends.map((s) => [s.model, s.reasoningLevel])).toEqual([
    ["claude-sonnet-5-5", "low"],
    ["claude-sonnet-5-5", "low"],
    ["claude-sonnet-5-5", "low"],
  ]);
});

test("AGT-437: a worker wake runs on the desk's own model; an old stored pick and a task's legacy pick are ignored", async () => {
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
      pick: pick === FABLE ? SOL : FABLE,
    } as unknown as Task;
    (rt.store.require("s").agent as unknown as { pick: unknown }).pick = pick;
    rt.store.require("s").tasks.tasks = [task];
    const fd = rt.store.require("s").agent.frontDesk;
    startTurn(fd, null);
    fd.turnPick = null;
    (rt as unknown as { awaiting: Map<string, number> }).awaiting.clear();
    await rt.sendWake("s", task);
    expect(rt.store.require("s").agent.frontDesk.turnPick).toBeNull();
  }
  expect(sends.map((s) => s.model)).not.toContain("claude-fable-5-2");
  expect(sends.map((s) => s.model)).not.toContain(SOL.model);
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

test("the turn's pick is on disk, so a restart keeps it", async () => {
  const { rt, root } = await fakeRuntime({});
  const fd = rt.store.require("s").agent.frontDesk;
  startTurn(fd, "c_000003");
  fd.turnPick = FABLE;
  await rt.store.saveAgent("s");
  const again = new Store(root);
  await again.loadAll();
  expect(again.require("s").agent.frontDesk.turnPick?.model).toBe("claude-fable-5-2");
});
