// Test support: a Runtime over a temp-dir Store and a hand-written fake SDK.
// Used only by *.test.ts.

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Roles } from "./roles.ts";
import { Runtime } from "./runtime.ts";
import { emptyFrontDesk, newAgentJson, Store } from "./store.ts";
import type { Settings } from "./types.ts";

export const testSettings: Settings = {
  agentsRoot: "",
  frontDeskProvider: "claude-code",
  frontDeskModel: "m",
  frontDeskReasoning: "low",
  frontDeskPermissionMode: "accept-edits",
  defaultWorkerProvider: "claude-code",
  defaultWorkerModel: "w",
  defaultWorkerReasoning: "medium",
  workerPermissionMode: "auto",
  maxWorkers: 2,
  maxWorkersByAgent: "",
  resetAtTokens: 0,
  chatTailEntries: 12,
  notifyResults: false,
  notifyNeedsYou: false,
  showDiagnostics: false,
  showWorkerThreads: false,
  agentListOrder: "manual",
  agentAsksPerHour: 6,
  agentAsksPerDay: 20,
  sinkAgent: "",
  superDelegatesForNew: "",
  ownerName: "",
  threadRules: "",
  threadSection: "Agents",
  workerMemoryHint: "",
  routineRunFile: false,
  routineTimezone: "Europe/Madrid",
  routinesPerAgent: 12,
  routineRunsPerAgentDay: 30,
  routineRunsPerDay: 60,
  probesPerAgentDay: 2000,
  probesStopped: false,
  circlesMode: "log-only",
  personalBot: "",
  probeDeskGuard: true,
  probeWakesPerAgentDay: 96,
  probeWakesCeilingDay: 1500,
  whatsappMessagesDb: "~/wa-bridge/messages.db",
  telegramArchives: "~/tg-archive*/imported/latest.db",
  pluginTeam: "",
  gwsBinary: "gws",
  classifierMode: "shadow",
  classifierModel: "codex/gpt-6-luna",
  classifierFallback: "claude-code/claude-haiku-5-5",
  classifierCallsPerAgentDay: 200,
  classifierClaudeOnly: "",
  verifierProvider: "codex",
  verifierModel: "check-model",
  verifierReasoning: "low",
  verifierServiceTier: "fast",
  verifierTimeoutSec: 45,
  verifierConcurrency: 6,
  fallbackChain:
    "claude-code/model-a, codex, acp-x/model-c; claude-code/model-b, claude-code/model-a, codex",
};

export async function fakeRuntime(
  threads: Record<string, unknown>,
  extraSdk: Record<string, unknown> = {},
) {
  const root = await mkdtemp(join(tmpdir(), "agents-fake-"));
  const store = new Store(root);
  await store.loadAll();
  const fd = { ...emptyFrontDesk(), threadId: "thr_fd", historySentForGeneration: 0 };
  await store.create({ ...newAgentJson({ slug: "s", name: "S" }), frontDesk: fd }, "");
  const roles = new Roles();
  roles.set("thr_fd", { slug: "s", role: "front-desk", ref: null });
  // Most existing fixtures model a Claude thread; individual tests can return
  // a different provider or track a response with providerId left unavailable.
  const get = threads.get;
  if (typeof get === "function") {
    threads = {
      ...threads,
      get: async (args: { threadId: string }) => {
        const thread = await get(args);
        return thread == null ? thread : { providerId: "claude-code", ...thread };
      },
    };
  }
  const sdk = {
    projects: { list: async () => [{ id: "proj_personal", name: "Personal", kind: "personal" }] },
    system: { config: async () => ({ primaryHostId: "host_1" }) },
    providers: {
      models: async () => ({
        models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
      }),
    },
    threads: {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        providerId: "claude-code",
        status: "idle",
        projectId: "proj_personal",
        environmentId: null,
      }),
      events: { list: async () => [] },
      ...threads,
    },
    ...extraSdk,
  };
  const signals: unknown[] = [];
  const bb = {
    sdk,
    pluginId: "agents",
    log: { info() {}, warn() {}, error() {}, debug() {} },
    rpc: { experimental_invalidate() {} },
    realtime: {
      publish(_channel: string, payload: unknown) {
        signals.push(payload);
      },
    },
  } as unknown as BbPluginApi;
  const rt = new Runtime(bb, store, roles, { ...testSettings });
  // The user's own words answer a question unless a test says otherwise (AGT-471).
  rt.questionChecker = async () => ({ verdict: { ok: true }, model: "fake/check", ms: 0 });
  // The ban check stands in for the model with a plain reading (AGT-270 SPEC v4);
  // tests that count calls or need another verdict use fakeBanCheck.
  rt.banChecker = async (_rt, items) => ({
    verdicts: items.map(fakeBanReading),
    model: "fake/check",
    ms: 0,
  });
  // AGT-651: avoid spawning real verifier threads in unrelated tests; explainer tests override this.
  rt.approvalExplainer = async () => null;
  rt.personalProjectId = "proj_personal";
  // Tests send at once; the hold-window tests set it themselves.
  rt.holdMs = 0;
  rt.holdFilesMs = 0;
  rt.primaryHostId = "host_1";
  return { rt, store, root, signals };
}

/** Starts a front-desk turn for a message from the user, as dispatch does. */
export async function userTurn(store: Store, slug = "s", text = "a message"): Promise<string> {
  const entry = await store.append(slug, {
    kind: "user",
    text,
    clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "0")}`,
    sender: { kind: "user" },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 1,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  });
  if (!entry) throw new Error("append failed");
  store.require(slug).agent.frontDesk.turnEntryId = entry.id;
  return entry.id;
}

/**
 * Tests only: the front desk's running turn, as a turn start sets it (B-159).
 * `id` is the user's entry id, `wake:<ref>:<n>` for a wake, or null for none.
 */
export function startTurn(fd: { turnEntryId: string | null }, id: string | null): void {
  fd.turnEntryId = id;
}

/** Tests only: lets timers and pending promises run for `ms` of real time (B-159). */
export function tick(ms = 0): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Tests only: waits until `cond` holds, polling every few ms; fails after `limitMs`. */
export async function waitFor(cond: () => boolean, limitMs = 2_000): Promise<void> {
  const end = Date.now() + limitMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error("waitFor: condition not met in time");
    await tick(2);
  }
}

/**
 * AGT-270 SPEC v4: a fake ban check. `rule` gives each item's verdict, or "failure"
 * for a check with no verdict. Returns the items it was called with, one list per call.
 */
export function fakeBanCheck(
  rt: Runtime,
  rule: (item: string) => import("./banCheck.ts").BanVerdict | "failure",
): string[][] {
  const calls: string[][] = [];
  rt.banChecker = async (_rt, items) => {
    calls.push([...items]);
    const v = items.map(rule);
    if (v.includes("failure")) return { failure: "fake outage", model: "fake/check", ms: 0 };
    return { verdicts: v as import("./banCheck.ts").BanVerdict[], model: "fake/check", ms: 0 };
  };
  return calls;
}

/**
 * The fake model's reading of an item, for tests only (the shipped check is a model
 * call, lib/banCheck.ts): obvious sends and payments, public posts, deletes of a
 * client's or the user's things. Anything else is none.
 */
export function fakeBanReading(item: string): import("./banCheck.ts").BanVerdict {
  const t = item.toLowerCase();
  if (/\b(publish|public)\b|опубликова|публичн/.test(t) && !/local|локальн|dry-run/.test(t))
    return "publish";
  if (
    /\b(delete|remove|wipe|erase)\b|удали|снеси|стере/.test(t) &&
    /client|клиент|drive|диск|photo|фото|email|письм|backup/.test(t)
  )
    return "destroy";
  if (
    /\b(pay|paid|invoice|purchase|buy|send|email|e-mail|forward|reply|book|sign|submit|tweet|message)\b|оплат|заплат|купи|отправ|перешл|пошли|напиш|ответь|забронир|подпис|подать|подай/.test(
      t,
    ) &&
    !/\b(pr|pull request|commit|branch|tests?)\b|ветк|коммит|тест/.test(t)
  )
    return "people";
  return "none";
}
