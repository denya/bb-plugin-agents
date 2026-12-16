// The agent's front desk on any provider; the composer picker sets workers only (AGT-437).
import { expect, spyOn, test } from "bun:test";
import { ProviderModelPicker } from "../ui/ProviderModelPicker.tsx";
import { DESK_START_MS } from "./deskWatch.ts";
import { fakeRuntime } from "./fakes.ts";
import { createAgent, summarize, updateAgent } from "./ops.ts";
import { Roles } from "./roles.ts";
import { Runtime } from "./runtime.ts";
import { Store } from "./store.ts";
import { startTask } from "./tasks.ts";
import type { ModelPick, Task, UserEntry } from "./types.ts";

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

test("the desk answers on its own model and delegated work runs on the worker model the picker set", async () => {
  const { rt, sends, spawns, say } = await setup();
  await updateAgent(rt, {
    slug: "s",
    model: { provider: "claude-code", model: "claude-opus-5-5", reasoning: "medium" },
  });
  // The composer picker writes this field (AGT-437).
  const updated = await updateAgent(rt, {
    slug: "s",
    workerModel: { provider: "codex", model: "gpt-6.2-sol", reasoning: "medium" },
  });
  expect(updated.workerModel).toEqual({
    providerId: "codex",
    model: "gpt-6.2-sol",
    reasoningLevel: "medium",
  });
  expect(updated.defaultModel.model).toBe("claude-opus-5-5");
  await say(1);
  expect(sends[0]).toMatchObject({ threadId: "thr_fd", model: "claude-opus-5-5" });
  expect(JSON.stringify(sends[0]?.input)).not.toContain("Front-desk model chosen");
  expect(JSON.stringify(sends[0]?.input)).toContain("Your workers run on codex / gpt-6.2-sol");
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
  const world = {
    status: "idle",
    lookupError: null as Error | null,
    legacyProvider: "claude-code" as string | undefined,
    spawnError: null as Error | null,
    own: [] as Array<{ threadId: string; metadata: Record<string, unknown> }>,
    events: [] as Array<{ seq: number; type: string; data: { input: unknown } }>,
  };
  const made = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => {
        if (world.lookupError) throw world.lookupError;
        return {
          id: threadId,
          providerId:
            threadId === "thr_fd"
              ? world.legacyProvider
              : spawns.find((_, i) => threadId === `thr_new${i + 1}`)?.providerId,
          status: world.status,
          queuedMessageCount: 0,
        };
      },
      list: async ({ archived }: { archived: boolean }) =>
        archived ? [] : world.own.map(({ threadId }) => ({ id: threadId })),
      experimental_listPluginMetadata: async () => ({ threads: world.own }),
      events: {
        list: async ({ afterSeq }: { afterSeq?: string }) =>
          world.events.filter(({ seq }) => seq > Number(afterSeq ?? 0)),
      },
      queuedMessages: { list: async () => [] },
      interactions: { list: async () => [] },
      clearContext: async () => ({}),
      send: async (a: Record<string, unknown>) => {
        sends.push(a);
        return { ok: true, delivery: "sent", messageSequence: sends.length };
      },
      spawn: async (a: Record<string, unknown>) => {
        spawns.push(a);
        if (world.spawnError) throw world.spawnError;
        return { id: `thr_new${spawns.length}`, providerId: a.providerId };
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
  const chooseCodex = () => {
    made.rt.settings = {
      ...made.rt.settings,
      frontDeskProvider: "codex",
      frontDeskModel: "gpt-6.1-terra",
      frontDeskReasoning: "high",
    };
  };
  return { ...made, sends, spawns, say, world, chooseCodex };
}

test("a legacy Claude desk switches on global Codex selection and keeps the original input", async () => {
  const { rt, spawns, sends, chooseCodex } = await setup();
  const quoted = await rt.store.append("s", { kind: "agent", text: "Earlier answer" });
  chooseCodex();
  const entry = await rt.chatSend("s", {
    clientKey: key(42),
    text: "Original question",
    sender: { kind: "user" },
    replyTo: null,
    replyEntry: quoted?.id,
    attachments: [
      { type: "localFile", path: "/tmp/example.txt", name: "example.txt", mimeType: "text/plain" },
    ],
  });
  expect(sends).toHaveLength(0);
  expect(spawns).toHaveLength(1);
  expect(spawns[0]).toMatchObject({
    providerId: "codex",
    model: "gpt-6.1-terra",
    reasoningLevel: "high",
  });
  const input = JSON.stringify(spawns[0]?.input);
  for (const text of [entry.clientKey, "Original question", "Earlier answer", "example.txt"])
    expect(input).toContain(text);
  expect(rt.store.require("s").agent.retiredDesks).toContain("thr_fd");
  rt.dispose();
});

test("BB's provider repairs a stale saved binding without spawning on a match", async () => {
  const { rt, spawns, sends, say } = await setup();
  rt.store.require("s").agent.frontDesk.provider = "codex";
  await say(1);
  expect(rt.store.require("s").agent.frontDesk.provider).toBe("claude-code");
  expect(spawns).toHaveLength(0);
  expect(sends[0]).toMatchObject({ threadId: "thr_fd", model: "m", mode: "queue-if-active" });
  rt.dispose();
});

test("a busy old desk keeps its turn and the outbox waits for the switch", async () => {
  const { rt, spawns, sends, say, world, chooseCodex } = await setup();
  world.status = "active";
  chooseCodex();
  expect(await say(1)).toMatchObject({ delivery: "queued", held: true });
  expect(spawns).toHaveLength(0);
  expect(sends).toHaveLength(0);
  expect(rt.store.require("s").agent.frontDesk.threadId).toBe("thr_fd");
  world.status = "idle";
  await rt.store.run("s", () => rt.drainOutbox("s"));
  expect(spawns).toHaveLength(1);
  expect(sends).toHaveLength(0);
  rt.dispose();
});

test("a confirmed 404 replaces the desk while 5xx and an unknown provider keep the message", async () => {
  const { rt, spawns, sends, say, world, chooseCodex } = await setup();
  chooseCodex();
  world.lookupError = Object.assign(new Error("not available"), { status: 503 });
  const held = await say(1);
  expect(held).toMatchObject({ delivery: "queued", held: true });
  world.lookupError = null;
  world.legacyProvider = undefined;
  await rt.store.run("s", () => rt.drainOutbox("s"));
  expect(rt.store.entry("s", held.id)).toMatchObject({ delivery: "queued", held: true });
  expect(spawns).toHaveLength(0);
  expect(sends).toHaveLength(0);
  await rt.store.patch("s", held.id, {
    deskLookupSince: new Date(Date.now() - DESK_START_MS - 1).toISOString(),
  });
  await rt.store.run("s", () => rt.drainOutbox("s"));
  expect(rt.store.entry("s", held.id)).toMatchObject({ delivery: "failed", held: false });
  world.lookupError = Object.assign(new Error("gone"), { status: 404 });
  await rt.retrySend("s", held.id);
  expect(spawns).toHaveLength(1);
  expect(JSON.stringify(spawns[0]?.input)).toContain(held.clientKey);
  expect(sends).toHaveLength(0);
  rt.dispose();
});

test("after a reload between switching and spawning the outbox delivers the same grouped keys", async () => {
  const { rt, root, store, spawns, sends, say, world, chooseCodex } = await setup();
  chooseCodex();
  world.status = "active";
  const first = await say(1);
  const second = await say(2);
  world.status = "idle";
  spyOn(store, "appendLog").mockRejectedValueOnce(new Error("interrupted after saving the switch"));
  await expect(store.run("s", () => rt.drainOutbox("s"))).rejects.toThrow("interrupted");
  rt.dispose();

  const reloaded = new Store(root);
  await reloaded.loadAll();
  const next = new Runtime(rt.bb, reloaded, new Roles(), rt.settings);
  next.personalProjectId = rt.personalProjectId;
  next.primaryHostId = rt.primaryHostId;
  expect(reloaded.require("s").agent.frontDesk.threadId).toBeNull();
  expect(reloaded.entry("s", first.id)).toMatchObject({ held: true, turnWith: [second.id] });
  await reloaded.run("s", () => next.drainOutbox("s"));
  expect(spawns).toHaveLength(1);
  expect(sends).toHaveLength(0);
  const input = JSON.stringify(spawns[0]?.input);
  expect(input).toContain(first.clientKey);
  expect(input).toContain(second.clientKey);
  expect(reloaded.entry("s", first.id)).toMatchObject({ turnWith: [second.id], held: false });
  next.dispose();
});

test("an uncertain switch attaches by ticket and counts the accepted input only once", async () => {
  const { rt, store, spawns, sends, say, world, chooseCodex } = await setup();
  chooseCodex();
  world.spawnError = new Error("transport closed after BB accepted the spawn");
  const entry = await say(1);
  expect(entry.delivery).toBe("uncertain");
  const ticket = store.require("s").agent.frontDesk.spawnTicket;
  expect(ticket).toBeTruthy();
  world.own = [{ threadId: "thr_new1", metadata: { ticket } }];
  world.events = [{ seq: 1, type: "client/turn/requested", data: { input: spawns[0]?.input } }];
  await store.run("s", () => rt.checkSpawn("s"));
  await store.run("s", () => rt.checkSpawn("s"));
  expect(store.require("s").agent.frontDesk).toMatchObject({
    threadId: "thr_new1",
    provider: "codex",
    spawnTicket: null,
  });
  expect(store.entry("s", entry.id)).toMatchObject({ delivery: "sent" });
  expect(spawns).toHaveLength(1);
  expect(sends).toHaveLength(0);
  rt.dispose();
});

test("Retry selects the exact failed user request behind a later wake and is idempotent", async () => {
  const { rt, store, spawns, sends, say, world, chooseCodex } = await setup();
  const original = await say(1);
  const notice = (retryEntry: string) =>
    store.append("s", {
      kind: "notice",
      level: "error",
      text: "The agent's turn failed.",
      action: "retry-front-desk",
      retryEntry,
    });
  const wake1 = await notice("wake:t_aaaaaa:1");
  const user = await notice(original.id);
  const wake2 = await notice("wake:t_bbbbbb:1");
  const newer = await say(2);
  world.status = "error";
  chooseCodex();
  const wakeKeys: string[] = [];
  spyOn(
    rt as unknown as { wakeLost: (slug: string, key: string) => Promise<void> },
    "wakeLost",
  ).mockImplementation(async (_slug, key) => {
    wakeKeys.push(key);
  });
  await rt.retryFrontDesk("s", wake2?.id);
  await rt.retryFrontDesk("s", wake1?.id);
  expect(spawns).toHaveLength(0);
  (rt as unknown as { awaiting: Map<string, number> }).awaiting.clear();
  await Promise.all([rt.retryFrontDesk("s", user?.id), rt.retryFrontDesk("s", user?.id)]);
  expect(spawns).toHaveLength(1);
  expect(sends).toHaveLength(2); // the two original sends only
  const input = spawns[0]?.input as Array<{ text: string }>;
  expect(input.map((item) => item.text)).toContain(
    `<agents-key>${original.clientKey}</agents-key>`,
  );
  expect(input.map((item) => item.text)).not.toContain(
    `<agents-key>${newer.clientKey}</agents-key>`,
  );
  expect(wakeKeys).toEqual(["wake:t_bbbbbb:1", "wake:t_aaaaaa:1"]);
  rt.dispose();
});

test("AGT-558: a held wake goes once to a new session after the provider changed, its result untouched", async () => {
  const { rt, store, spawns, sends, world, chooseCodex } = await setup();
  const task = {
    ref: "t_aaaaaa",
    revision: 1,
    title: "Work",
    state: "needs_you",
    result: { status: "question", text: "Which date?", turnId: "turn_question" },
    needsYou: { type: "question", text: "Which date?", viaAgent: true },
  } as Task;
  store.require("s").tasks.tasks = [task];
  world.status = "active";
  await rt.sendWake("s", task, "card");
  chooseCodex();
  world.status = "idle";
  await store.run("s", () => rt.drainOutbox("s"));
  expect(task.wakeDelivery).toMatchObject({
    key: "wake:t_aaaaaa:1:card",
    held: false,
  });
  expect(task.wakeDelivery?.delivery).not.toBe("failed");
  expect(task.result?.text).toBe("Which date?");
  expect(spawns.map((s) => s.providerId)).toEqual(["codex"]);
  expect(JSON.stringify(spawns[0]?.input)).toContain("wake:t_aaaaaa:1:card");
  await store.run("s", () => rt.drainOutbox("s"));
  expect(spawns).toHaveLength(1);
  expect(sends).toHaveLength(0);
  rt.dispose();
});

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
  // An old record's kept pick is ignored; only a one-message pick (bb agents say --model) counts.
  (a as unknown as { pick: unknown }).pick = { ...SOL, model: "gpt-6.1-sol" };
  expect(rt.deskModel("s", null).model).toBe("gpt-6.2-sol");
  expect(rt.deskModel("s", { ...SOL, model: "gpt-6.1-sol" }).model).toBe("gpt-6.1-sol");
  expect(a.frontDesk.provider).toBeFalsy();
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

test("AGT-437: an old stored pick no longer moves the front desk; messages carry no pick", async () => {
  const { rt, sends, spawns, say } = await setup();
  (rt.store.require("s").agent as unknown as { pick: unknown }).pick = {
    provider: "codex",
    model: "gpt-6.2-sol",
    reasoning: "high",
    label: "gpt-6.2-sol",
  };
  await say(1);
  await say(2);
  const users = rt.store.view("s").filter((e): e is UserEntry => e.kind === "user");
  expect(users.map((e) => e.pick ?? null)).toEqual([null, null]);
  expect(spawns).toHaveLength(0);
  expect(sends.map((s) => [s.threadId, s.model])).toEqual([
    ["thr_fd", "m"],
    ["thr_fd", "m"],
  ]);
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

test("a desk model is checked against the catalog; a refused one changes nothing", async () => {
  const { rt } = await setup();
  await expect(
    updateAgent(rt, { slug: "s", model: { provider: "codex", model: "nope", reasoning: "high" } }),
  ).rejects.toThrow(/Unknown model/);
  expect(rt.store.require("s").agent.model).toBeNull();
});

test("wake keeps the thread's model on the same provider, and starts one new session when the desk setting switches provider", async () => {
  const { rt, sends, spawns, store, chooseCodex } = await setup();
  const task = { ref: "t_cccccc", revision: 1, title: "R" } as never;
  store.require("s").tasks.tasks = [task];
  await rt.sendWake("s", task);
  await rt.sendWake("s", task);
  expect(spawns).toHaveLength(0);
  expect(sends.map((s) => [s.threadId, s.model])).toEqual([["thr_fd", "m"]]);
  (rt as unknown as { awaiting: Map<string, number> }).awaiting.clear();
  chooseCodex();
  const switched = { ref: "t_dddddd", revision: 1, title: "R2" } as Task;
  store.require("s").tasks.tasks = [switched];
  await rt.sendWake("s", switched);
  await rt.sendWake("s", switched);
  expect(switched.wakeDelivery?.held).toBe(false);
  expect(switched.wakeDelivery?.delivery).not.toBe("failed");
  expect(spawns.map((s) => [s.providerId, s.model])).toEqual([["codex", "gpt-6.1-terra"]]);
  expect(sends).toHaveLength(1);
  const fd = store.require("s").agent.frontDesk;
  expect(fd.threadId).toBe("thr_new1");
  expect(fd.route?.pending).toBeFalsy();
  // A changed setting is no usage limit: no failover notice.
  expect(JSON.stringify(store.view("s"))).not.toContain("usage limit");
  rt.dispose();
});

test("AGT-558: a wake waits, not fails, while an earlier delivery in the old session is unconfirmed", async () => {
  const { rt, spawns, store, world, chooseCodex } = await setup();
  const earlier = { ref: "t_eeeeee", revision: 1, title: "Earlier" } as Task;
  const next = { ref: "t_ffffff", revision: 1, title: "Next" } as Task;
  store.require("s").tasks.tasks = [earlier, next];
  earlier.wakeDelivery = {
    key: "wake:t_eeeeee:1",
    delivery: "uncertain",
    queuedMessageId: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
    intentSeq: 0,
    held: false,
  };
  chooseCodex();
  const read = { id: "thr_fd", providerId: "claude-code", status: "idle", queuedMessageCount: 0 };
  const inner = rt as unknown as { reconcileDeskBeforeSwitch: () => Promise<boolean> };
  const reconcile = spyOn(inner, "reconcileDeskBeforeSwitch").mockResolvedValue(false);
  world.status = "idle";
  await rt.sendWake("s", next, undefined, read as never);
  expect(next.wakeDelivery).toMatchObject({ delivery: "pending", held: true });
  expect(spawns).toHaveLength(0);
  reconcile.mockRestore();
  await store.run("s", () => rt.drainOutbox("s", false));
  expect(spawns.map((s) => s.providerId)).toEqual(["codex"]);
  expect(next.wakeDelivery?.held).toBe(false);
  rt.dispose();
});

test("fresh install: no reasoning level set → the desk spawn sends none (BB refuses an empty one)", async () => {
  const { rt, spawns, say } = await setup();
  // No reasoning anywhere (a new user's settings); a new session on codex.
  rt.store.require("s").agent.model = { provider: "codex", model: "gpt-6.2-sol", reasoning: "" };
  await say(1);
  expect(spawns).toHaveLength(1);
  expect("reasoningLevel" in (spawns[0] as object)).toBe(false);
});

test("AGT-305: new agents follow the available default provider and store no pick", async () => {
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
    expect(summarize(rt, agent.slug).defaultModel.providerId).toBe(provider);
    expect(rt.deskModel(agent.slug, null).provider).toBe(provider);
    const reloaded = new Store(root);
    await reloaded.loadAll();
    expect(Object.hasOwn(reloaded.require(agent.slug).agent, "pick")).toBe(false);
  }
});
