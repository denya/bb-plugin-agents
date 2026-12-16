// AGT-310: each agent has a worker model of its own. Order for a worker task:
// an explicit model › the routing row for the kind ›
// the agent's worker model › the plugin default › BB picks. A model that cannot
// run code steps down for code work with a visible line.
import { expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineCli } from "@get-bb/plugin-sdk";
import { moreCommands } from "./cliMore.ts";
import { fakeRuntime, startTurn, testSettings } from "./fakes.ts";
import { nextLink, parseRows } from "./fallback.ts";
import { newClientKey } from "./ids.ts";
import { migrateAgent, migrateAll, workerModelFrom } from "./migrate.ts";
import { summarize, updateAgent } from "./ops.ts";
import { MINUTE } from "./routine-time.ts";
import { saveRoutine, sweepRoutines } from "./routines.ts";
import { buildSeed } from "./seed.ts";
import { newAgentJson, Store } from "./store.ts";
import { startTask, workerChoice } from "./tasks.ts";
import type { AgentJson, UserEntry } from "./types.ts";

const CATALOGS: Record<string, { model: string; isDefault?: boolean; levels?: string[] }[]> = {
  "claude-code": [
    { model: "claude-opus-5-5", isDefault: true, levels: ["low", "medium", "high"] },
    { model: "claude-fable-5-2", levels: ["medium", "high"] },
  ],
  codex: [{ model: "gpt-x", isDefault: true, levels: ["low", "medium", "high"] }],
  "acp-antigravity": [{ model: "gemini-4-neon", isDefault: true, levels: ["low", "high"] }],
  "antigravity-plus": [
    { model: "gemini-4-neon", isDefault: true, levels: ["low", "medium", "high"] },
  ],
};
const providersFor = (available: string[]) => ({
  list: async () => available.map((id) => ({ id, available: true })),
  models: async ({ providerId }: { providerId: string }) => {
    const models = CATALOGS[providerId];
    if (!models) throw new Error("no such provider");
    return {
      models: models.map((m) => ({
        id: m.model,
        model: m.model,
        displayName: m.model,
        isDefault: !!m.isDefault,
        supportedReasoningEfforts: (m.levels ?? []).map((r) => ({ reasoningEffort: r })),
      })),
      modelLoadError: null,
    };
  },
});
const providers = providersFor(["claude-code", "codex", "acp-antigravity"]);
const NEON = { provider: "acp-antigravity", model: "gemini-4-neon", reasoning: "high" };
const OPUS = {
  defaultWorkerProvider: "claude-code",
  defaultWorkerModel: "claude-opus-5-5",
  defaultWorkerReasoning: "medium",
};

async function world(opts: { workerModel?: AgentJson["workerModel"] } = {}) {
  const f = await fakeRuntime(
    {
      spawn: async () => ({ id: `thr_w${Math.random()}` }),
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        environmentId: null,
        projectId: "proj_personal",
        status: "active",
      }),
    },
    { providers },
  );
  const { rt, store } = f;
  rt.settings = { ...testSettings, ...OPUS, maxWorkers: 0 };
  store.readRoutingDefaults = async () => ({ image: { provider: "codex" } });
  await store.create(newAgentJson({ slug: "sec", name: "Security" }), "");
  await store.create(newAgentJson({ slug: "dev", name: "Dev Team" }), "");
  store.require("sec").agent.workerModel = opts.workerModel === undefined ? NEON : opts.workerModel;
  return f;
}

async function turnFrom(
  rt: Awaited<ReturnType<typeof world>>["rt"],
  sender: UserEntry["sender"],
): Promise<void> {
  const e = await rt.store.append("sec", {
    kind: "user",
    text: "check it",
    clientKey: newClientKey(),
    sender,
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 1,
    intentSeq: 0,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  });
  startTurn(rt.store.require("sec").agent.frontDesk, e?.id ?? null);
}

const fromDev = {
  kind: "agent",
  slug: "dev",
  exchange: { id: "x_1", asker: "dev", depth: 1, chain: ["dev", "sec"] },
} as UserEntry["sender"];
const judge = {
  title: "Audit",
  brief: "Audit it.",
  kind: "judge" as const,
  where: { mode: "scratch" as const },
};
const last = (rt: Awaited<ReturnType<typeof world>>["rt"]) =>
  rt.store.require("sec").tasks.tasks.at(-1);

test("1: the agent's worker model runs a judge task with no model: Neon, high, source agent", async () => {
  const { rt } = await world();
  await turnFrom(rt, { kind: "user" });
  await startTask(rt, "sec", judge);
  expect(last(rt)).toMatchObject({
    provider: "acp-antigravity",
    model: "gemini-4-neon",
    reasoning: "high",
    modelSource: "agent",
  });
});

test("2 (AGT-437): the composer picker writes the worker model; no context reset; new work from the user and from another agent runs on it; running work keeps its model", async () => {
  const { rt } = await world();
  const a = rt.store.require("sec").agent;
  a.frontDesk.threadId = "thr_desk";
  a.seedDirty = false;
  await turnFrom(rt, { kind: "user" });
  await startTask(rt, "sec", judge);
  const before = last(rt);
  expect(before).toMatchObject({ model: "gemini-4-neon", modelSource: "agent" });
  // The picker sends exactly this (ui/Composer.tsx setWorkers).
  await updateAgent(rt, {
    slug: "sec",
    workerModel: { provider: "claude-code", model: "claude-fable-5-2", reasoning: "high" },
  });
  expect(a.seedDirty).toBe(false);
  const built = JSON.stringify(
    (rt as unknown as { buildInput: (slug: string, o: unknown) => unknown }).buildInput("sec", {
      sender: { kind: "user" },
      replyToRef: null,
      attachments: [],
      key: "k1",
      wakeRef: null,
      text: "next",
    }),
  );
  expect(built).toContain("Your workers run on claude-code / claude-fable-5-2 (high)");
  // The front desk is not touched by the picker.
  expect(summarize(rt, "sec").defaultModel.model).not.toBe("claude-fable-5-2");
  await turnFrom(rt, { kind: "user" });
  await startTask(rt, "sec", judge);
  expect(last(rt)).toMatchObject({ model: "claude-fable-5-2", modelSource: "agent" });
  await turnFrom(rt, fromDev);
  await startTask(rt, "sec", judge);
  expect(last(rt)).toMatchObject({ model: "claude-fable-5-2", modelSource: "agent" });
  // AGT-558 (D-124): earlier work goes on on the agent's current model, also after finished turns.
  if (!before) throw new Error("no task");
  before.workingModel = NEON;
  for (let i = 0; i < 2; i++) {
    const again = await workerChoice(rt, "sec", before);
    expect(again).toMatchObject({ model: "claude-fable-5-2", reasoning: "high", source: "agent" });
    before.modelSource = again.source;
  }
});

test("2b (AGT-558): work started on the plugin default follows the agent's first own model and a changed default", async () => {
  const { rt } = await world({ workerModel: null });
  await turnFrom(rt, { kind: "user" });
  await startTask(rt, "sec", judge);
  const before = last(rt);
  expect(before).toMatchObject({ model: "claude-opus-5-5", modelSource: "default" });
  if (!before) throw new Error("no task");
  before.workingModel = { provider: "claude-code", model: "claude-opus-5-5", reasoning: "medium" };
  rt.settings = {
    ...rt.settings,
    defaultWorkerProvider: "codex",
    defaultWorkerModel: "gpt-x",
    defaultWorkerReasoning: "low",
  };
  expect(await workerChoice(rt, "sec", before)).toMatchObject({
    model: "gpt-x",
    reasoning: "low",
    source: "default",
  });
  await updateAgent(rt, { slug: "sec", workerModel: NEON });
  expect(await workerChoice(rt, "sec", before)).toMatchObject({
    model: "gemini-4-neon",
    source: "agent",
  });
});

test("2c (AGT-558): a model chosen for the work outlives a changed setting, a second turn and a restart", async () => {
  const { rt, root } = await world();
  await turnFrom(rt, { kind: "user" });
  const fable = { provider: "claude-code", model: "claude-fable-5-2", reasoning: "medium" };
  await startTask(rt, "sec", { ...judge, ...fable });
  const t = last(rt);
  if (!t) throw new Error("no task");
  t.workingModel = fable;
  await updateAgent(rt, {
    slug: "sec",
    workerModel: { provider: "claude-code", model: "claude-opus-5-5", reasoning: "high" },
  });
  const kept = { model: "claude-fable-5-2", reasoning: "medium", source: "explicit" };
  expect(await workerChoice(rt, "sec", t)).toMatchObject(kept);
  expect(await workerChoice(rt, "sec", t)).toMatchObject(kept);
  await rt.store.saveTasks("sec");
  const again = new Store(root);
  await again.loadAll();
  const restored = again.task("sec", t.ref);
  if (!restored) throw new Error("not saved");
  expect(await workerChoice(rt, "sec", restored)).toMatchObject(kept);
  // A seat without a pin, and a desk pick.
  const seat = { ...t, workerModelPin: undefined, strictModel: true as const };
  expect((await workerChoice(rt, "sec", seat)).model).toBe("claude-fable-5-2");
  const pick = { ...fable, label: "Fable" };
  const picked = { ...t, workerModelPin: undefined, workingModel: undefined, pick };
  expect(await workerChoice(rt, "sec", picked)).toMatchObject({
    model: "claude-fable-5-2",
    source: "pick",
  });
});

test("2d (AGT-558): loading corrects an explicit source with no recorded choice, once", async () => {
  const { rt, store } = await world();
  await turnFrom(rt, { kind: "user" });
  await startTask(rt, "sec", judge);
  await startTask(rt, "sec", { ...judge, title: "Audit 2" });
  const [relabelled, chosen] = store.require("sec").tasks.tasks;
  if (!relabelled || !chosen) throw new Error("no tasks");
  relabelled.modelSource = "explicit";
  relabelled.workingModel = NEON;
  chosen.modelSource = "explicit";
  const opts = { hindsightConfigured: false, frontDeskProvider: "claude-code" };
  expect(await migrateAgent(store, "sec", 1, opts)).toContain("model source of 2 task(s)");
  expect(relabelled).toMatchObject({ modelSource: "agent" });
  expect(relabelled.workerModelPin).toBeUndefined();
  expect(chosen).toMatchObject({ modelSource: "explicit", workerModelPin: NEON });
  const before = JSON.stringify(store.require("sec").tasks);
  expect((await migrateAgent(store, "sec", 1, opts)).join()).not.toContain("model source");
  expect(JSON.stringify(store.require("sec").tasks)).toBe(before);
});

test("3: an explicit model in the call beats the agent's worker model", async () => {
  const { rt } = await world();
  await turnFrom(rt, fromDev);
  await startTask(rt, "sec", { ...judge, provider: "claude-code", model: "claude-fable-5-2" });
  expect(last(rt)).toMatchObject({ model: "claude-fable-5-2", modelSource: "explicit" });
});

test("4: an explicit worker model wins even when the desk has a pick", async () => {
  const { rt } = await world();
  await turnFrom(rt, { kind: "user" });
  rt.store.require("sec").agent.frontDesk.turnPick = {
    provider: "codex",
    model: "gpt-x",
    reasoning: "low",
    label: "gpt-x",
  } as never;
  await startTask(rt, "sec", { ...judge, provider: "claude-code", model: "claude-fable-5-2" });
  expect(last(rt)).toMatchObject({ model: "claude-fable-5-2", modelSource: "explicit" });
});

test("5: an ensemble seat (strictModel) with its model and no pick keeps the seat's model", async () => {
  const { rt } = await world();
  await turnFrom(rt, fromDev);
  await startTask(rt, "sec", {
    ...judge,
    provider: "claude-code",
    model: "claude-fable-5-2",
    strictModel: true,
  });
  expect(last(rt)).toMatchObject({
    model: "claude-fable-5-2",
    modelSource: "explicit",
    strictModel: true,
  });
});

test("6: the routing row for images beats the agent's worker model", async () => {
  const { rt } = await world();
  await turnFrom(rt, fromDev);
  await startTask(rt, "sec", { ...judge, kind: "image" });
  expect(last(rt)).toMatchObject({ provider: "codex", model: "gpt-x", modelSource: "routing" });
});

test("7: code work steps down from Neon to the plugin default with a visible line; a judge read stays on Neon", async () => {
  const { rt } = await world();
  const plan = rt.planWhere.bind(rt);
  rt.planWhere = (async (w: { mode: string }) =>
    w.mode === "read" ? { projectId: "proj_personal" } : plan(w as never)) as never;
  await turnFrom(rt, fromDev);
  await startTask(rt, "sec", { ...judge, kind: "code" });
  expect(last(rt)).toMatchObject({
    provider: "claude-code",
    model: "claude-opus-5-5",
    modelSource: "default",
    recoveryNote: "gemini-4-neon cannot run code work; runs on claude-opus-5-5",
  });
  await startTask(rt, "sec", {
    ...judge,
    title: "Read audit",
    where: { mode: "read", path: tmpdir() } as never,
  });
  expect(last(rt)).toMatchObject({ model: "gemini-4-neon", modelSource: "agent" });
});

test("7b: AGT-527: code work on antigravity-plus (Neon) stays on Neon without stepping down", async () => {
  const { rt } = await world({
    workerModel: { provider: "antigravity-plus", model: "gemini-4-neon", reasoning: "medium" },
  });
  await turnFrom(rt, fromDev);
  await startTask(rt, "sec", { ...judge, kind: "code" });
  expect(last(rt)).toMatchObject({
    provider: "antigravity-plus",
    model: "gemini-4-neon",
    reasoning: "medium",
    modelSource: "agent",
  });
  expect(last(rt)?.recoveryNote).toBeUndefined();
});

test("8: no worker model: the plugin default; an empty default lets BB pick", async () => {
  const { rt } = await world({ workerModel: null });
  await turnFrom(rt, fromDev);
  await startTask(rt, "sec", judge);
  expect(last(rt)).toMatchObject({
    model: "claude-opus-5-5",
    reasoning: "medium",
    modelSource: "default",
  });
  rt.settings = {
    ...rt.settings,
    defaultWorkerProvider: "",
    defaultWorkerModel: "",
    defaultWorkerReasoning: "",
  };
  await startTask(rt, "sec", { ...judge, title: "Audit 2" });
  expect(last(rt)).toMatchObject({ provider: "claude-code", model: "claude-opus-5-5" });
});

test("9: an unknown worker model or level is refused and nothing is saved (RPC and CLI)", async () => {
  const { rt, store } = await world({ workerModel: null });
  await expect(updateAgent(rt, { slug: "sec", workerModel: { model: "nope" } })).rejects.toThrow();
  await expect(
    updateAgent(rt, { slug: "sec", workerModel: { ...NEON, reasoning: "medium" } }),
  ).rejects.toThrow(/no reasoning level "medium"/);
  expect(store.require("sec").agent.workerModel).toBeNull();
  const s = await updateAgent(rt, { slug: "sec", workerModel: { model: "gemini-4-neon" } });
  expect(store.require("sec").agent.workerModel).toEqual({
    provider: "acp-antigravity",
    model: "gemini-4-neon",
    reasoning: "",
  });
  expect(s.ownWorkerModel).toBe(true);
  const cli = defineCli({
    name: "agents",
    summary: "t",
    commands: moreCommands(rt, (x: string) => x),
  });
  const run = (argv: string[]) =>
    Promise.resolve()
      .then(() => cli.run(argv, { signal: new AbortController().signal }))
      .catch((e: unknown) => ({ exitCode: 1, stderr: String(e) }));
  expect((await run(["set", "sec", "--worker-provider", "codex"])).exitCode).not.toBe(0);
  const bad = await run(["set", "sec", "--worker-model", "nope"]);
  expect(bad.exitCode).not.toBe(0);
  const ok = await run([
    "set",
    "sec",
    "--worker-model",
    "gemini-4-neon",
    "--worker-provider",
    "acp-antigravity",
    "--worker-reasoning",
    "high",
  ]);
  expect(ok.exitCode).toBe(0);
  expect(store.require("sec").agent.workerModel).toEqual(NEON);
  expect((await run(["set", "sec", "--no-worker-model"])).exitCode).toBe(0);
  expect(store.require("sec").agent.workerModel).toBeNull();
  expect(summarize(rt, "sec")).toMatchObject({
    ownWorkerModel: false,
    workerModel: { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "medium" },
  });
});

test("10: a routine run with no model of its own runs on the agent's worker model", async () => {
  const NOW = Date.parse("2026-12-03T10:00:00.000Z");
  const { rt, store } = await world();
  rt.settings = {
    ...rt.settings,
    maxWorkers: 3,
    routineRunsPerAgentDay: 100,
    routineRunsPerDay: 100,
  };
  await turnFrom(rt, { kind: "user" });
  await saveRoutine(
    rt,
    "sec",
    {
      title: "Audit",
      label: "every 15 minutes",
      when: { type: "cron", cron: "*/15 * * * *" },
      brief: "Audit the log.",
      kind: "judge",
      confirmed: true,
    } as never,
    NOW,
  );
  await sweepRoutines(rt, NOW + 16 * MINUTE);
  const t = store.require("sec").tasks.tasks.find((x) => x.routine);
  expect(t).toMatchObject({ model: "gemini-4-neon", reasoning: "high", modelSource: "agent" });
});

test("11: migration copies the desk model once; a pick is erased, copied never; unset when no provider is known", async () => {
  const fd = (provider: string | null) => ({ provider }) as AgentJson["frontDesk"];
  expect(
    workerModelFrom({ model: { model: "m", reasoning: "high" }, frontDesk: fd(null) }, "codex"),
  ).toEqual({
    provider: "codex",
    model: "m",
    reasoning: "high",
  });
  expect(
    workerModelFrom({ model: { model: "m", reasoning: "high" }, frontDesk: fd(null) }, ""),
  ).toBeUndefined();
  expect(workerModelFrom({ model: null, frontDesk: fd("codex") }, "codex")).toBeNull();

  const root = await mkdtemp(join(tmpdir(), "agents-mig-"));
  const store = new Store(root);
  await store.loadAll();
  const old = (slug: string, extra: Partial<AgentJson>) => {
    const a = { ...newAgentJson({ slug, name: slug }), schema: 2, ...extra } as AgentJson;
    delete (a as Partial<AgentJson>).workerModel;
    return a;
  };
  await store.create(
    old("desk", {
      model: { model: "claude-opus-5-5", reasoning: "medium" },
      pick: { provider: "codex", model: "gpt-x", reasoning: "high", label: "gpt-x" },
    } as Partial<AgentJson>),
    "",
  );
  await store.create(old("none", { model: null }), "");
  await store.create(old("nowhere", { model: { model: "m", reasoning: "low" } }), "");
  await store.create(
    { ...newAgentJson({ slug: "set", name: "set" }), schema: 2, workerModel: NEON } as AgentJson,
    "",
  );
  const opts = { hindsightConfigured: false, frontDeskProvider: "claude-code" };
  await migrateAll(store, opts);
  // AGT-437: a kept composer pick is erased, copied nowhere.
  expect(Object.hasOwn(store.require("desk").agent, "pick")).toBe(false);
  expect(store.require("desk").agent.workerModel).toEqual({
    provider: "claude-code",
    model: "claude-opus-5-5",
    reasoning: "medium",
  });
  expect(store.require("none").agent.workerModel).toBeNull();
  expect(store.require("set").agent.workerModel).toEqual(NEON);
  // Kept on disk, and a second run changes nothing.
  const again = new Store(root);
  await again.loadAll();
  expect(again.require("desk").agent.workerModel?.model).toBe("claude-opus-5-5");
  expect(await again.run("desk", () => migrateAgent(again, "desk", 1, opts))).not.toContainEqual(
    expect.stringContaining("workerModel"),
  );
  // No provider anywhere: left unset and reported.
  const lone = new Store(await mkdtemp(join(tmpdir(), "agents-mig2-")));
  await lone.loadAll();
  await lone.create(old("nowhere", { model: { model: "m", reasoning: "low" } }), "");
  const notes = await migrateAll(lone, { hindsightConfigured: false, frontDeskProvider: "" });
  expect(lone.require("nowhere").agent.workerModel).toBeUndefined();
  expect(notes.join("\n")).toContain("workerModel left unset");
  // An unreadable agent file is skipped and reported.
  const broken = await mkdtemp(join(tmpdir(), "agents-mig3-"));
  const bs = new Store(broken);
  await bs.loadAll();
  await bs.create(old("ok", { model: null }), "");
  await writeFile(join(broken, "ok", "agent.json"), "{not json");
  const bs2 = new Store(broken);
  await bs2.loadAll();
  const n2 = await migrateAll(bs2, opts);
  expect(bs2.slugs()).not.toContain("ok");
  expect(n2.join("\n")).toContain("ok: skipped");
});

test("13: the state names the agent's worker model, or the plugin default when unset; the seed does not", async () => {
  const { rt } = await world();
  const input = () =>
    JSON.stringify(
      (rt as unknown as { buildInput: (slug: string, o: unknown) => unknown }).buildInput("sec", {
        sender: { kind: "user" },
        replyToRef: null,
        attachments: [],
        key: "k1",
        wakeRef: null,
        text: "hi",
      }),
    );
  expect(input()).toContain(
    "Your workers run on acp-antigravity / gemini-4-neon (high) unless a rule or the user",
  );
  rt.store.require("sec").agent.workerModel = null;
  expect(input()).toContain("Your workers run on claude-code / claude-opus-5-5 (medium)");
  await rt.rebuildSeed("sec");
  expect(rt.seeds.get("sec")).not.toContain("Your workers run on");
  const bare = buildSeed({
    name: "x",
    identity: "",
    notes: [],
    state: "",
    bindings: [],
    projectName: () => null,
  });
  expect(bare).toContain("sets your workers' model");
  expect(bare).not.toContain("sets the front desk only");
  expect(bare).not.toContain("state line beats the rules");
});

test("12: a limit moves a source-agent task along its row; strictModel never moves; avoid holds", async () => {
  const { rt } = await world();
  await turnFrom(rt, fromDev);
  await startTask(rt, "sec", judge);
  const t = last(rt);
  if (!t) throw new Error("no task");
  expect(t.modelSource).toBe("agent");
  const rows = parseRows("claude-code/claude-opus-5-5, codex, acp-antigravity/gemini-4-neon");
  // Neon is the last link: the row starts again from the top (ADR-0041).
  const moved = nextLink({ task: t, rows, scope: "account", isBooked: () => false });
  expect(moved.link).toMatchObject({ provider: "claude-code", model: "claude-opus-5-5" });
  expect(
    nextLink({
      task: { ...t, avoid: ["claude-code"] },
      rows,
      scope: "account",
      isBooked: () => false,
    }).link,
  ).toMatchObject({ provider: "codex" });
  expect(
    nextLink({ task: { ...t, strictModel: true }, rows, scope: "account", isBooked: () => false })
      .link,
  ).toBeNull();
});
