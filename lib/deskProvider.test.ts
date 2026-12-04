// The agent's front desk on any provider, and a composer pick that stays.
import { expect, spyOn, test } from "bun:test";
import { ProviderModelPicker } from "../ui/ProviderModelPicker.tsx";
import { fakeRuntime } from "./fakes.ts";
import { createAgent, setAgentPick, summarize, updateAgent } from "./ops.ts";
import { Store } from "./store.ts";
import { startTask } from "./tasks.ts";
import type { ModelPick, UserEntry } from "./types.ts";

const SOL: ModelPick = {
  provider: "codex",
  model: "gpt-6.2-sol",
  reasoning: "high",
  label: "GPT-6.2-Sol · high",
};

const catalog = async ({ providerId }: { providerId: string }) => ({
  models:
    providerId === "codex"
      ? [
          {
            id: "gpt-6.2-sol",
            model: "gpt-6.2-sol",
            displayName: "GPT-6.2-Sol",
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "medium" }],
          },
        ]
      : [
          {
            id: "claude-opus-5-5",
            model: "claude-opus-5-5",
            displayName: "Opus 5.5",
            isDefault: true,
            supportedReasoningEfforts: [],
          },
        ],
  modelLoadError: null,
});

test("the composer sends to the Opus desk and delegated work runs on the configured Sol worker", async () => {
  const { rt, sends, spawns, say } = await setup();
  const pick = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "medium" };
  await setAgentPick(rt, "s", pick);
  const updated = await updateAgent(rt, {
    slug: "s",
    workerModel: { provider: "codex", model: "gpt-6.2-sol", reasoning: "medium" },
  });
  expect(updated.pick).toEqual(pick);
  expect((await setAgentPick(rt, "s", pick)).workerModel).toEqual({
    providerId: "codex",
    model: "gpt-6.2-sol",
    reasoningLevel: "medium",
  });
  await say(1);
  expect(sends[0]).toMatchObject({ threadId: "thr_fd", model: "claude-opus-5-5" });
  expect(JSON.stringify(sends[0]?.input)).toContain(
    "Front-desk model chosen by the user: Opus 5.5",
  );
  expect(JSON.stringify(sends[0]?.input)).toContain("Workers use their own model settings");
  const task = {
    title: "Draft",
    brief: "Write a draft.",
    kind: "text" as const,
    where: { mode: "scratch" as const },
  };
  await startTask(rt, "s", task);
  const sol = rt.store.require("s").tasks.tasks.at(-1);
  expect(sol).toMatchObject({ provider: "codex", model: "gpt-6.2-sol", modelSource: "agent" });
  expect(sol?.pick).toBeUndefined();
  expect(spawns[0]).toMatchObject({ providerId: "codex", model: "gpt-6.2-sol" });
  await startTask(rt, "s", {
    ...task,
    title: "Explicit draft",
    provider: "claude-code",
    model: "claude-opus-5-5",
  });
  expect(rt.store.require("s").tasks.tasks.at(-1)).toMatchObject({
    provider: "claude-code",
    model: "claude-opus-5-5",
    modelSource: "explicit",
  });
  expect(spawns[1]).toMatchObject({ providerId: "claude-code", model: "claude-opus-5-5" });
});

const key = (n: number) => `ck_${String(n).padStart(16, "0")}`;

/** A runtime whose front desk thr_fd (claude-code, old record) is idle. */
async function setup() {
  const sends: Array<Record<string, unknown>> = [];
  const spawns: Array<Record<string, unknown>> = [];
  const made = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: "idle",
        queuedMessageCount: 0,
      }),
      queuedMessages: { list: async () => [] },
      interactions: { list: async () => [] },
      clearContext: async () => ({}),
      send: async (a: Record<string, unknown>) => {
        sends.push(a);
        return { ok: true, delivery: "sent", messageSequence: sends.length };
      },
      spawn: async (a: Record<string, unknown>) => {
        spawns.push(a);
        return { id: `thr_new${spawns.length}` };
      },
    },
    { providers: { models: catalog, list: async () => [] } },
  );
  const say = async (n: number) => {
    // Each turn ends before the next message: the desk is free again.
    (made.rt as unknown as { awaiting: Map<string, number> }).awaiting.clear();
    return made.rt.chatSend("s", {
      clientKey: key(n),
      text: `m${n}`,
      attachments: [],
      replyTo: null,
      sender: { kind: "user" },
    });
  };
  return { ...made, sends, spawns, say };
}

test("deskModel: message pick › kept pick › agent model › settings; old records keep the settings provider", async () => {
  const { rt } = await setup();
  const a = rt.store.require("s").agent;
  expect(rt.deskModel("s", null)).toEqual({
    provider: "claude-code",
    model: "m",
    reasoning: "low",
  });
  a.model = { model: "claude-opus-5-5", reasoning: "max" }; // no provider: an old record
  expect(rt.deskModel("s", null).provider).toBe("claude-code");
  a.model = { provider: "codex", model: "gpt-6.2-sol", reasoning: "high" };
  expect(rt.deskModel("s", null)).toEqual({
    provider: "codex",
    model: "gpt-6.2-sol",
    reasoning: "high",
  });
  a.pick = { ...SOL, model: "gpt-6.1-sol" };
  expect(rt.deskModel("s", null).model).toBe("gpt-6.1-sol");
  expect(rt.deskModel("s", SOL).model).toBe("gpt-6.2-sol");
  // The front desk's own provider: old records have none.
  expect(rt.deskProvider("s")).toBe("claude-code");
});

test("an agent's model on another provider is saved and moves the front desk to it", async () => {
  const { rt, sends, spawns, say } = await setup();
  const summary = await updateAgent(rt, {
    slug: "s",
    model: { provider: "codex", model: "gpt-6.2-sol", reasoning: "high" },
  });
  expect(summary.defaultModel).toEqual({
    providerId: "codex",
    model: "gpt-6.2-sol",
    reasoningLevel: "high",
  });
  expect(rt.store.require("s").agent.model?.provider).toBe("codex");

  await say(1);
  // BB cannot change a thread's provider: a new session on codex.
  expect(sends).toHaveLength(0);
  expect(spawns.map((s) => [s.providerId, s.model, s.reasoningLevel])).toEqual([
    ["codex", "gpt-6.2-sol", "high"],
  ]);
  const fd = rt.store.require("s").agent.frontDesk;
  expect([fd.threadId, fd.provider]).toEqual(["thr_new1", "codex"]);

  await say(2);
  await say(3);
  // The next turns stay there: same thread, same model.
  expect(spawns).toHaveLength(1);
  expect(sends.map((s) => [s.threadId, s.model])).toEqual([
    ["thr_new1", "gpt-6.2-sol"],
    ["thr_new1", "gpt-6.2-sol"],
  ]);
});

test("a composer pick stays for the next messages, survives a reload and is cleared by null", async () => {
  const { rt, root, sends, spawns, say, signals } = await setup();
  const before = signals.length;
  const kept = await setAgentPick(rt, "s", {
    providerId: "codex",
    model: "gpt-6.2-sol",
    reasoningLevel: "high",
  });
  expect(kept.pick).toEqual({ providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "high" });
  // Open pages refresh: the same signal as any other change of the agent.
  expect(JSON.stringify(signals.slice(before))).toContain("updated");

  // Saved to disk: a fresh store (a reload) still has it.
  const again = new Store(root);
  await again.loadAll();
  expect(again.require("s").agent.pick).toMatchObject({ provider: "codex", model: "gpt-6.2-sol" });

  await say(1);
  await say(2);
  await say(3);
  const users = rt.store.view("s").filter((e): e is UserEntry => e.kind === "user");
  expect(users.map((e) => e.pick?.model)).toEqual(["gpt-6.2-sol", "gpt-6.2-sol", "gpt-6.2-sol"]);
  expect(spawns.map((s) => s.providerId)).toEqual(["codex"]);
  expect(sends.map((s) => s.model)).toEqual(["gpt-6.2-sol", "gpt-6.2-sol"]);

  const cleared = await setAgentPick(rt, "s", null);
  expect(cleared.pick).toBeNull();
  expect(summarize(rt, "s").defaultModel.providerId).toBe("claude-code");
  await say(4);
  // Back to the default provider: one more new session, on claude-code.
  expect(spawns.map((s) => [s.providerId, s.model])).toEqual([
    ["codex", "gpt-6.2-sol"],
    ["claude-code", "m"],
  ]);
  // The new session gets the conversation so far.
  const text = JSON.stringify(spawns[1]?.input);
  expect(text).toContain("m1");
  expect(text).toContain("m3");
});

test("the picker forwards changes to the three saved fields and ignores echoed values", () => {
  const value = { providerId: "provider", model: "model", reasoningLevel: "high" };
  const changes: unknown[] = [];
  const picker = ProviderModelPicker({ value, onChange: (next) => changes.push(next) });
  picker.props.onChange({ ...value });
  picker.props.onChange({ ...value, serviceTier: "default" });
  expect(changes).toEqual([]);

  const edits = [
    { ...value, providerId: "other" },
    { ...value, model: "other" },
    { ...value, reasoningLevel: "low" },
  ];
  for (const edit of edits) picker.props.onChange(edit);
  expect(changes).toEqual(edits);
});

test("replayed and concurrent picks write and notify once per change, including clear", async () => {
  const { rt } = await setup();
  const save = spyOn(rt.store, "saveAgent");
  const signal = spyOn(rt, "signal");
  const pick = { providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "high" };
  await setAgentPick(rt, "s", null);
  const copies = await Promise.all([
    setAgentPick(rt, "s", pick),
    setAgentPick(rt, "s", { ...pick }),
  ]);
  expect(copies.map((a) => a.pick)).toEqual([pick, pick]);
  expect(save).toHaveBeenCalledTimes(1);
  expect(signal).toHaveBeenCalledTimes(1);
  await setAgentPick(rt, "s", null);
  expect((await setAgentPick(rt, "s", null)).pick).toBeNull();
  expect(save).toHaveBeenCalledTimes(2);
  expect(signal).toHaveBeenCalledTimes(2);
});

test("a clear received during pin validation takes effect after the pin", async () => {
  const { rt } = await setup();
  const gate = Promise.withResolvers<void>();
  const validate = rt.validatePick.bind(rt);
  spyOn(rt, "validatePick").mockImplementationOnce(async (input) => {
    await gate.promise;
    return validate(input);
  });
  const pin = setAgentPick(rt, "s", {
    providerId: "codex",
    model: "gpt-6.2-sol",
    reasoningLevel: "high",
  });
  const clear = setAgentPick(rt, "s", null);
  gate.resolve();
  await Promise.all([pin, clear]);
  expect(summarize(rt, "s").pick).toBeNull();
});

test("a failed save can be retried with the same pick", async () => {
  const { rt } = await setup();
  const pick = { providerId: "codex", model: "gpt-6.2-sol", reasoningLevel: "high" };
  const save = spyOn(rt.store, "saveAgent").mockRejectedValueOnce(new Error("disk full"));
  const signal = spyOn(rt, "signal");
  await expect(setAgentPick(rt, "s", pick)).rejects.toThrow("disk full");
  expect(summarize(rt, "s").pick).toBeNull();
  expect(signal).not.toHaveBeenCalled();
  expect((await setAgentPick(rt, "s", pick)).pick).toEqual(pick);
  expect(save).toHaveBeenCalledTimes(2);
  expect(signal).toHaveBeenCalledTimes(1);
});

test("a pick is checked against the catalog; a refused pick changes nothing", async () => {
  const { rt } = await setup();
  await expect(
    setAgentPick(rt, "s", { providerId: "codex", model: "nope", reasoningLevel: "high" }),
  ).rejects.toThrow(/Unknown model/);
  await expect(
    updateAgent(rt, { slug: "s", model: { provider: "codex", model: "nope", reasoning: "high" } }),
  ).rejects.toThrow(/Unknown model/);
  expect(rt.store.require("s").agent.pick ?? null).toBeNull();
  expect(rt.store.require("s").agent.model).toBeNull();
});

test("a wake never moves the session: on another provider the thread keeps its model", async () => {
  const { rt, sends, spawns } = await setup();
  const task = { ref: "t_cccccc", revision: 1, title: "R", pick: SOL } as never;
  rt.store.require("s").tasks.tasks = [task];
  await rt.sendWake("s", task);
  expect(spawns).toHaveLength(0);
  // The agent's own model is on the thread's provider: it is used.
  expect(sends.map((s) => [s.threadId, s.model])).toEqual([["thr_fd", "m"]]);
});

test("fresh install: no reasoning level set → the desk spawn sends none (BB refuses an empty one)", async () => {
  const { rt, spawns, say } = await setup();
  // No reasoning anywhere (a new user's settings); a new session on codex.
  rt.store.require("s").agent.model = { provider: "codex", model: "gpt-6.2-sol", reasoning: "" };
  await say(1);
  expect(spawns).toHaveLength(1);
  expect("reasoningLevel" in (spawns[0] as object)).toBe(false);
});

test("AGT-305: new agents follow the available default provider and keep an empty pick", async () => {
  for (const claudeAvailable of [false, true]) {
    const { rt, root } = await fakeRuntime(
      {},
      {
        providers: {
          list: async () => [
            { id: "codex", available: true },
            { id: "claude-code", available: claudeAvailable },
          ],
          models: catalog,
        },
      },
    );
    rt.settings = { ...rt.settings, frontDeskProvider: "", frontDeskModel: "" };
    await rt.refreshDesk();
    await rt.refreshDesk();
    const agent = await createAgent(rt, { name: "Inbox", role: "", bindings: [] });
    const provider = claudeAvailable ? "claude-code" : "codex";
    expect(agent.defaultModel.providerId).toBe(provider);
    expect(agent.defaultModelWhy).toContain(claudeAvailable ? "first available" : "unavailable");
    expect(agent.pick).toBeNull();
    expect(summarize(rt, agent.slug).pick).toBeNull();
    expect(rt.deskModel(agent.slug, null).provider).toBe(provider);
    const reloaded = new Store(root);
    await reloaded.loadAll();
    expect(reloaded.require(agent.slug).agent.pick ?? null).toBeNull();
  }
});
