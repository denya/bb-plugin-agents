// B-146/B-147 in the runtime: W1 ending (live and reconcile), the limit
// fallback on the same thread and on a new one, W3 nudge, W4 stop+continue,
// the caps, a transient error waiting for provider-retry.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { caseDispatch } from "./caseDelivery.ts";
import { caseWorld } from "./caseFakes.ts";
import { caseFile } from "./caseJournal.ts";
import { fakeRuntime, userTurn } from "./fakes.ts";
import { DESK_TEXT_HEADING, USER_INSTRUCTION_HEADING } from "./handoffPhrases.ts";
import { observe, resource } from "./quota.ts";
import { Roles } from "./roles.ts";
import { Runtime } from "./runtime.ts";
import { fence } from "./seed.ts";
import { keyFor } from "./stateDb.ts";
import { Store } from "./store.ts";
import { closeTask, retryTask, startTask, tellTask } from "./tasks.ts";
import type { TurnOutcome } from "./turns.ts";
import type { ChatEntry, Task } from "./types.ts";
import { STALL_MS } from "./watchdog.ts";

const CATALOG: Record<string, string[]> = {
  "claude-code": ["claude-opus-5-5", "claude-fable-5-2"],
  codex: ["gpt-6.2-sol", "gpt-6.3-astra"],
  "acp-antigravity": ["gemini-4-neon"],
};
const providers = {
  list: async () =>
    Object.keys(CATALOG).map((id) => ({
      id,
      available: true,
      capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
    })),
  models: async ({ providerId }: { providerId: string }) => ({
    models: (CATALOG[providerId] ?? []).map((m, i) => ({
      id: m,
      model: m,
      displayName: m,
      isDefault: i === 0,
      sessionOptions: [],
    })),
    modelLoadError: null,
  }),
};

interface Calls {
  send: Array<Record<string, unknown>>;
  stop: string[];
  spawn: Array<Record<string, unknown>>;
  retry: string[];
  deleted: string[];
}

async function setup(
  thread: Record<string, unknown> | ((id: string) => unknown),
  opts: {
    queued?: Array<{
      id: string;
      originPluginId?: string;
      payload?: { kind: string; retryOfTurnRequestId?: string };
    }>;
    newest?: number;
    getFails?: number;
  } = {},
) {
  const calls: Calls = { send: [], stop: [], spawn: [], retry: [], deleted: [] };
  const { rt, store } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => {
        if (opts.getFails) {
          const e = new Error("fail") as Error & { status: number };
          e.status = opts.getFails;
          throw e;
        }
        if (typeof thread === "function") return thread(threadId);
        return { id: threadId, environmentId: "env_1", projectId: "proj_personal", ...thread };
      },
      list: async () => [],
      send: async (a: Record<string, unknown>) => {
        calls.send.push(a);
        return {};
      },
      stop: async ({ threadId }: { threadId: string }) => {
        calls.stop.push(threadId);
        return {};
      },
      retry: async ({ threadId }: { threadId: string }) => {
        calls.retry.push(threadId);
        return {};
      },
      spawn: async (a: Record<string, unknown>) => {
        calls.spawn.push(a);
        return { id: `thr_new${calls.spawn.length}` };
      },
      queuedMessages: {
        list: async () => opts.queued ?? [],
        delete: async ({ queuedMessageId }: { queuedMessageId: string }) => {
          calls.deleted.push(queuedMessageId);
          return {};
        },
      },
      events: {
        list: async (a: { order?: string }) =>
          a.order === "desc"
            ? [{ seq: 9, type: "item/completed", createdAt: opts.newest ?? Date.now() }]
            : [
                {
                  seq: 4,
                  type: "item/completed",
                  scope: { kind: "turn", turnId: "u1" },
                  data: { item: { type: "agentMessage", text: "Half of the table is filled." } },
                },
              ],
      },
    },
    {
      providers: { ...providers },
      environments: {
        get: async () => ({
          id: "env_1",
          hostId: "host_1",
          status: "ready",
          lifecycle: { phase: "active" },
        }),
      },
    },
  );
  const task = {
    ref: "t_rec001",
    revision: 1,
    title: "Fill the table",
    kind: "text",
    state: "running",
    threadId: "thr_w",
    spawnTicket: null,
    spawnTicketAt: null,
    projectId: "proj_personal",
    environmentId: "env_1",
    hostId: "host_1",
    provider: "claude-code",
    model: "claude-opus-5-5",
    modelLabel: "Opus 5.5",
    reasoning: "medium",
    where: { mode: "scratch" },
    sources: [],
    attachments: [],
    authorised: [],
    wake: false,
    wakeDelivery: null,
    brief: "Fill the table.",
    lastInstruction: null,
    eventCursor: 0,
    needsYou: null,
    result: null,
    stoppedByPlugin: false,
    createdAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    closedAt: null,
  } as unknown as Task;
  store.require("s").tasks.tasks = [task];
  rt.roles.set("thr_w", { slug: "s", role: "worker", ref: task.ref });
  // The minute a limit waits for provider-retry: tests decide at once.
  rt.limitDecideMs = 0;
  (rt as unknown as { scheduleDecision: () => void }).scheduleDecision = () => {};
  return { rt, store, task, calls };
}

type Outcome = (slug: string, task: Task, o: TurnOutcome) => Promise<void>;
const outcome = async (rt: Runtime, task: Task, o: Partial<TurnOutcome>, decide = true) => {
  // Match the live event queue: the zero-delay decision must wait for the outcome write.
  await rt.store.run("s", async () => {
    await (rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.call(rt, "s", task, {
      turnId: "u1",
      status: "failed",
      text: "",
      error: null,
      seq: 5,
      ...o,
    });
    if (decide) await rt.decideLimits("s");
  });
};
const cards = (rt: Runtime) =>
  rt.store.view("s").filter((e: ChatEntry) => e.kind === "task") as Array<
    ChatEntry & { event: string; text?: string }
  >;

test("W1 via reconcile: an archived thread ends the work stopped, once", async () => {
  const { rt, task } = await setup({
    status: "idle",
    archivedAt: "2026-12-01T00:00:00Z",
    deletedAt: null,
  });
  await rt.watchTasks("s");
  await rt.watchTasks("s");
  expect(task.state).toBe("stopped");
  expect(task.result?.text).toBe("Ended: its thread was archived.");
  const stopped = cards(rt).filter((e) => e.event === "stopped");
  expect(stopped.length).toBe(1);
  expect(stopped[0]?.text).toContain("archived");
  expect(rt.roles.get("thr_w")).toBeUndefined();
});

test("W1: a 404 ends it; a 503 is no proof (B-156)", async () => {
  const gone = await setup({}, { getFails: 404 });
  await gone.rt.watchTasks("s");
  expect(gone.task.state).toBe("stopped");
  const flaky = await setup({}, { getFails: 503 });
  await flaky.rt.watchTasks("s");
  expect(flaky.task.state).toBe("running");
});

test("W1 live: the archive event ends running work stopped; a finished one is closed", async () => {
  const { rt, task } = await setup({ status: "idle" });
  rt.onThreadGone({ id: "thr_w", archivedAt: "x", deletedAt: null } as never);
  await rt.store.run("s", async () => {});
  expect(task.state).toBe("stopped");
  const done = await setup({ status: "idle" });
  done.task.state = "done";
  done.rt.onThreadGone({ id: "thr_w", archivedAt: "x", deletedAt: null } as never);
  await done.rt.store.run("s", async () => {});
  expect(done.task.state as string).toBe("closed");
});

test("Fable limit: the same thread goes on on Opus; no failed card", async () => {
  const { rt, task, calls } = await setup(
    { status: "idle" },
    {
      queued: [
        {
          id: "q_retry",
          originPluginId: "provider-retry",
          payload: { kind: "retry", retryOfTurnRequestId: "origin" },
        },
      ],
    },
  );
  // The owner's rows (set in their settings since B-169).
  rt.settings = {
    ...rt.settings,
    fallbackChain:
      "claude-code/claude-opus-5-5, codex, acp-antigravity/gemini-4-neon; claude-code/claude-fable-5-2, claude-code/claude-opus-5-5, codex",
  };
  task.model = "claude-fable-5-2";
  task.modelLabel = "Fable 5.2";
  await outcome(rt, task, {
    retrySource: "origin",
    error: "You've hit your Fable limit · resets Dec 2 at 3am (Europe/Madrid).",
    errorCategory: "rate-limit",
  });
  expect(task.state).toBe("running");
  expect(task.model).toBe("claude-opus-5-5");
  expect(calls.send[0]).toMatchObject({ threadId: "thr_w", model: "claude-opus-5-5" });
  // provider-retry's wait on the old model is deleted: the work moves now.
  expect(calls.deleted).toEqual(["q_retry"]);
  expect(calls.spawn.length).toBe(0);
  expect(cards(rt).some((e) => e.event === "failed")).toBe(false);
  expect(task.recoveryNote).toContain("runs on claude-opus-5-5");
});

test("weekly limit: a new thread on Codex in the same workspace, with the handover; the old one is fenced", async () => {
  const { rt, task, calls } = await setup({ status: "idle" });
  task.pick = {
    provider: "claude-code",
    model: "claude-opus-5-5",
    reasoning: "medium",
    label: "Opus",
  };
  await outcome(rt, task, {
    error: "You've hit your weekly limit · resets 3am (Europe/Madrid)",
    errorCategory: "rate-limit",
    blocked: { resetsAtMs: Date.now() + 3_600_000 },
  });
  expect(calls.stop).toEqual(["thr_w"]);
  expect(calls.spawn.length).toBe(1);
  expect(calls.spawn[0]).toMatchObject({
    providerId: "codex",
    model: "gpt-6.2-sol",
    environment: { type: "reuse", environmentId: "env_1" },
  });
  const brief = JSON.stringify(calls.spawn[0]?.input);
  expect(brief).toContain("Half of the table is filled.");
  expect(brief).toContain("do not repeat");
  expect(task.threadId).toBe("thr_new1");
  expect(rt.roles.get("thr_w")).toBeUndefined();
  expect(task.recoveryNote).toContain("your pick");
  expect(task.attempts?.length).toBe(1);
  // limits.json books claude-code until the reset.
  const book = JSON.parse(await Bun.file(`${rt.store.root}/limits.json`).text());
  expect(book["claude-code"]).toBeGreaterThan(Date.now());
});

// A chain whose only model is the task's own: exhausted at the first limit.
const ONLY_OWN = { fallbackChain: "claude-code/claude-opus-5-5" };

test("B-165: chain exhausted, no queued retry, unknown reset: parked 30 min, then 2 h, then the end with the limit wake", async () => {
  const { rt, task, calls } = await setup({ status: "idle" });
  rt.settings = { ...rt.settings, ...ONLY_OWN };
  let wakes = 0;
  rt.sendWake = async () => {
    wakes++;
  };
  const limit = () =>
    outcome(rt, task, { error: "You've hit your weekly limit", errorCategory: "rate-limit" });
  await limit();
  expect(task.state).toBe("running");
  expect(task.recovery).toMatchObject({ phase: "waiting", step: "park" });
  const first = Date.parse(task.recovery?.until as string) - Date.now();
  expect(Math.round(first / 60_000)).toBe(30);
  expect(task.recoveryNote).toContain("goes on by itself at");
  // The watchdog leaves it alone; the time comes: the same thread goes on.
  await rt.decideLimits("s", Date.now() + 29 * 60_000);
  expect(calls.send.length).toBe(0);
  await rt.decideLimits("s", Date.now() + 31 * 60_000);
  expect(task.recovery).toBeNull();
  expect(JSON.stringify(calls.send.at(-1))).toContain("The usage limit has reset");
  expect(calls.spawn).toEqual([]);
  await limit();
  expect(Math.round((Date.parse(task.recovery?.until as string) - Date.now()) / 60_000)).toBe(120);
  await rt.decideLimits("s", Date.now() + 121 * 60_000);
  await limit();
  expect(task.state).toBe("failed");
  expect(wakes).toBe(1);
});

test("B-165: a known reset within 24 h parks until reset + 2 min; one beyond 24 h fails at once", async () => {
  const { rt, task } = await setup({ status: "idle" });
  rt.settings = { ...rt.settings, ...ONLY_OWN };
  const reset = Date.now() + 3 * 3_600_000;
  await outcome(rt, task, {
    error: "You've hit your weekly limit",
    errorCategory: "rate-limit",
    blocked: { resetsAtMs: reset },
  });
  expect(Date.parse(task.recovery?.until as string)).toBe(reset + 2 * 60_000);
  const far = await setup({ status: "idle" });
  far.rt.settings = { ...far.rt.settings, ...ONLY_OWN };
  far.rt.sendWake = async () => {};
  await outcome(far.rt, far.task, {
    error: "You've hit your weekly limit",
    errorCategory: "rate-limit",
    blocked: { resetsAtMs: Date.now() + 30 * 3_600_000 },
  });
  expect(far.task.state).toBe("failed");
});

test("no chain left but provider-retry queued its retry: the work waits for the reset", async () => {
  const { rt, task } = await setup(
    { status: "idle" },
    {
      queued: [
        {
          id: "q1",
          originPluginId: "provider-retry",
          payload: { kind: "retry", retryOfTurnRequestId: "origin" },
        },
      ],
    },
  );
  rt.settings = { ...rt.settings, fallbackChain: "" };
  await outcome(rt, task, {
    retrySource: "origin",
    error: "You've hit your weekly limit",
    errorCategory: "rate-limit",
  });
  expect(task.state).toBe("running");
  expect(task.recoveryNote).toContain("waits for the limit reset");
});

test("a transient error waits for provider-retry; nothing is spawned or retried at once", async () => {
  const { rt, task, calls } = await setup({ status: "idle" });
  await outcome(rt, task, { error: "Overloaded" });
  expect(task.state).toBe("running");
  expect(task.recovery?.phase).toBe("waiting");
  expect(calls.retry.length + calls.spawn.length).toBe(0);
});

test("W3: idle without a result → one nudge → failed", async () => {
  const { rt, task, calls } = await setup(
    { status: "idle", queuedMessageCount: 0 },
    { newest: Date.now() - 5 * 60_000 },
  );
  await rt.watchTasks("s");
  expect(calls.send.length).toBe(1);
  expect(String(JSON.stringify(calls.send[0]))).toContain("stopped without a result");
  expect(task.state).toBe("running");
  await rt.watchTasks("s");
  expect(task.state).toBe("failed");
  expect(task.result?.text).toContain("without a result");
});

test("W4: stop + continue, then a new thread on the same model, then failed", async () => {
  const { rt, task, calls } = await setup(
    { status: "active" },
    { newest: Date.now() - STALL_MS - 60_000 },
  );
  await rt.watchTasks("s");
  expect(calls.stop).toEqual(["thr_w"]);
  expect(JSON.stringify(calls.send[0])).toContain("was silent for");
  // The stop's own interruption is not an end.
  await outcome(rt, task, { status: "interrupted" });
  expect(task.state).toBe("running");
  await rt.watchTasks("s");
  expect(calls.spawn.length).toBe(1);
  expect(calls.spawn[0]).toMatchObject({ providerId: "claude-code", model: "claude-opus-5-5" });
  task.state = "running";
  await rt.watchTasks("s");
  expect(task.state as string).toBe("failed");
  expect(task.result?.text).toContain("silence");
});

test("caps: after 3 recoveries in a revision a limit ends the work", async () => {
  const { rt, task } = await setup({ status: "idle" });
  task.attempts = [0, 1, 2].map(() => ({
    threadId: "thr_w",
    provider: "claude-code",
    model: "x",
    cause: "stall" as const,
    step: "continue",
    revision: 1,
    at: new Date().toISOString(),
  }));
  await outcome(rt, task, {
    retrySource: "origin",
    error: "You've hit your weekly limit",
    errorCategory: "rate-limit",
  });
  expect(task.state).toBe("failed");
});

test("a limit waits for provider-retry first; a retry that already runs keeps the work", async () => {
  let status = "idle";
  const { rt, task, calls } = await setup(() => ({ id: "thr_w", status, environmentId: "env_1" }));
  rt.limitDecideMs = 60_000;
  await outcome(rt, task, {
    retrySource: "origin",
    error: "You've hit your weekly limit",
    errorCategory: "rate-limit",
  });
  expect(task.recovery?.phase).toBe("deciding");
  expect(calls.spawn.length + calls.send.length).toBe(0);
  // The reconcile does not nudge it meanwhile.
  await rt.watchTasks("s", Date.now() + 1_000);
  expect(calls.send.length).toBe(0);
  status = "active";
  await rt.decideLimits("s", Date.now() + 61_000);
  expect(task.recovery).toBeNull();
  expect(task.state).toBe("running");
  expect(calls.spawn.length).toBe(0);
});

test("a worker that only wrote «quota» in its message is no limit", async () => {
  const { classifyFailure } = await import("./limits.ts");
  expect(classifyFailure({ error: "boom", lastText: "The quota table is half done." }).kind).toBe(
    "other",
  );
  expect(
    classifyFailure({ error: null, lastText: "You've hit your weekly limit · resets 3am" }).kind,
  ).toBe("limit");
});

test("a booked explicit worker model returns the fallback note at start", async () => {
  const { rt, calls } = await setup({ status: "active" });
  rt.store.require("s").tasks.tasks = [];
  await Bun.write(
    `${rt.store.root}/limits.json`,
    JSON.stringify({ "claude-code": Date.now() + 3_600_000 }),
  );
  const out = await startTask(rt, "s", {
    title: "Design something",
    brief: "Design it.",
    kind: "architecture",
    model: "Fable",
    where: { mode: "scratch" },
  });
  expect(calls.spawn[0]).toMatchObject({ providerId: "codex", model: "gpt-6.2-sol" });
  expect(out.note).toMatch(/claude-fable-5-2 is at its limit.*runs on gpt-6.2-sol/);
});

test("new work does not start on a booked model: the next link is used, no attempt counted", async () => {
  const { rt, task, calls } = await setup({ status: "active" });
  await Bun.write(
    `${rt.store.root}/limits.json`,
    JSON.stringify({ "claude-code": Date.now() + 3_600_000 }),
  );
  task.state = "queued";
  task.threadId = null;
  expect(await rt.spawnWorker("s", task)).toBeNull();
  expect(calls.spawn[0]).toMatchObject({ providerId: "codex", model: "gpt-6.2-sol" });
  expect(task.recoveryNote).toContain("runs on gpt-6.2-sol");
  expect(task.attempts ?? []).toEqual([]);
});

test("after the last W4 step the stop's late interruption adds nothing", async () => {
  const { rt, task } = await setup({ status: "active" }, { newest: Date.now() - STALL_MS - 1 });
  task.attempts = ["continue", "restart"].map((step) => ({
    threadId: "thr_w",
    provider: "claude-code",
    model: "claude-opus-5-5",
    cause: "stall" as const,
    step,
    revision: 1,
    at: new Date().toISOString(),
  }));
  await rt.watchTasks("s");
  expect(task.state).toBe("failed");
  const before = cards(rt).length;
  await outcome(rt, task, { status: "interrupted" }, false);
  expect(cards(rt).length).toBe(before);
  expect(task.state as string).toBe("failed");
});

test("W1 clears the thread, so Retry starts a new one", async () => {
  const { rt, task } = await setup({ status: "idle", archivedAt: "x", deletedAt: null });
  await rt.watchTasks("s");
  expect(task.threadId).toBeNull();
});

// B-140 readiness (done tests 1 and 3; 2 and 4 are the base-branch check).
const MISSING_BRANCH =
  "Provisioning thread failed: git worktree add --no-track -B bb/x /tmp/wt/x release-prep failed: fatal: invalid reference: release-prep";

test("B-140: a failed provisioning shows its detail in the card, the result and the asker's return; no retry", async () => {
  const { rt, task, calls } = await setup({ status: "idle" });
  task.exchange = { id: "x_b140aa", asker: "lead", depth: 1, chain: ["lead", "s"] };
  await outcome(rt, task, {
    turnId: "start",
    error: MISSING_BRANCH,
    errorCategory: "provisioning",
  });
  expect(calls.spawn).toEqual([]);
  expect(task.state).toBe("failed");
  expect(task.result?.text).toContain("invalid reference: release-prep");
  expect(task.result?.text.length).toBeLessThanOrEqual(500);
  expect(cards(rt).at(-1)).toMatchObject({ event: "failed" });
  expect(cards(rt).at(-1)?.text).toContain("invalid reference: release-prep");
  const back = rt.store.require("s").exchanges.outbox ?? [];
  expect(back.map((r) => r.text).join("\n")).toContain("invalid reference: release-prep");
});

test("B-140: a transient provisioning failure is retried once in a new thread, visibly; a second one fails", async () => {
  const { rt, task, calls } = await setup({ status: "idle" });
  await outcome(rt, task, {
    turnId: "start",
    error: "Provisioning thread failed: environment host timed out",
    errorCategory: "provisioning",
  });
  expect(calls.spawn.length).toBe(1);
  expect(task.state).not.toBe("failed");
  expect(task.recoveryNote).toContain("workspace could not be made");
  expect(task.attempts?.map((a) => a.cause)).toEqual(["provisioning"]);
  await outcome(rt, task, {
    turnId: "start",
    error: "Provisioning thread failed: environment host timed out",
    errorCategory: "provisioning",
  });
  expect(calls.spawn.length).toBe(1);
  expect(task.state).toBe("failed");
});

// B-165 W7: a run of automatic denials in the running turn.
const denial = (seq: number) => ({
  seq,
  type: "provider/warning",
  scope: { kind: "turn", turnId: "u7" },
  data: { summary: "Bash was denied automatically", details: "Classifier unavailable" },
});

test("W7: five denials in a row stop the turn once and say to use another approach", async () => {
  const { rt, task, calls } = await setup({ status: "active" });
  let rows: unknown[] = [
    { seq: 1, type: "turn/started", scope: { kind: "turn", turnId: "u7" } },
    denial(2),
    denial(3),
    {
      seq: 4,
      type: "item/completed",
      scope: { kind: "turn", turnId: "u7" },
      data: { item: { type: "commandExecution" } },
    },
    denial(5),
    denial(6),
    denial(7),
    denial(8),
  ];
  rt.listEvents = (async () => rows) as never;
  // Four after the completed step: not yet.
  expect(await rt.store.run("s", () => rt.checkDenials("s", task))).toBe(false);
  rows = [
    ...rows,
    {
      seq: 9,
      type: "item/completed",
      scope: { kind: "turn", turnId: "u7" },
      data: { item: { type: "agentMessage" } },
    },
    denial(10),
  ];
  expect(await rt.store.run("s", () => rt.checkDenials("s", task))).toBe(true);
  expect(calls.stop).toEqual(["thr_w"]);
  expect(JSON.stringify(calls.send.at(-1))).toContain("That approach is denied");
  expect(task.recovery).toMatchObject({ cause: "denial", step: "continue" });
  expect(task.model).toBe("claude-opus-5-5"); // never another model
  // The stop's interruption is the recovery's own, not an end.
  await outcome(rt, task, { status: "interrupted", error: null }, false);
  expect(task.state).toBe("running");
  // Once per turn.
  task.recovery = null;
  expect(await rt.store.run("s", () => rt.checkDenials("s", task))).toBe(false);
  expect(calls.stop).toEqual(["thr_w"]);
});

test("B-165: with no chain set, a limit still ends with today's limit wake (no parking)", async () => {
  const { rt, task } = await setup({ status: "idle" });
  rt.settings = { ...rt.settings, fallbackChain: "" };
  let wakes = 0;
  rt.sendWake = async () => {
    wakes++;
  };
  await outcome(rt, task, {
    retrySource: "origin",
    error: "You've hit your weekly limit",
    errorCategory: "rate-limit",
  });
  expect(task.state).toBe("failed");
  expect(wakes).toBe(1);
});

test("B-165: parked work holds no worker slot", async () => {
  const { rt, task } = await setup({ status: "idle" });
  expect(rt.liveCount("s")).toBe(1);
  task.recovery = {
    phase: "waiting",
    cause: "limit",
    step: "park",
    since: new Date().toISOString(),
    until: new Date(Date.now() + 60_000).toISOString(),
  };
  expect(rt.liveCount("s")).toBe(0);
});

test("W7 reads incrementally: a run split over two checks still counts", async () => {
  const { rt, task, calls } = await setup({ status: "active" });
  let rows: unknown[] = [
    { seq: 1, type: "turn/started", scope: { kind: "turn", turnId: "u8" } },
    { ...denial(2), scope: { kind: "turn", turnId: "u8" } },
    { ...denial(3), scope: { kind: "turn", turnId: "u8" } },
    { ...denial(4), scope: { kind: "turn", turnId: "u8" } },
  ];
  const asked: number[] = [];
  rt.listEvents = (async (_t: string, after: number) => {
    asked.push(after);
    return (rows as Array<{ seq: number }>).filter((r) => r.seq > after);
  }) as never;
  expect(await rt.store.run("s", () => rt.checkDenials("s", task))).toBe(false);
  rows = [
    ...rows,
    { ...denial(5), scope: { kind: "turn", turnId: "u8" } },
    { ...denial(6), scope: { kind: "turn", turnId: "u8" } },
  ];
  expect(await rt.store.run("s", () => rt.checkDenials("s", task))).toBe(true);
  expect(asked).toEqual([0, 4]);
  expect(calls.stop).toEqual(["thr_w"]);
});

test("B-140: a missing base branch is a permanent start error with a hint", async () => {
  const { rt, task } = await setup({ status: "idle" });
  task.where = { mode: "edit", projectId: "proj_x", branch: "release-prep" };
  await outcome(rt, task, {
    turnId: "start",
    error: MISSING_BRANCH,
    errorCategory: "provisioning",
  });
  expect(task.state).toBe("failed");
  expect(task.result?.permanent).toBe(true);
  expect(task.result?.text).toStartWith("Base branch «release-prep» does not exist; use main");
  expect(task.result?.text).toContain("invalid reference: release-prep");
  expect(task.result?.text.length).toBeLessThanOrEqual(500);
});

test("B-140: a transient provisioning failure that ends the work is not permanent", async () => {
  const { rt, task } = await setup({ status: "idle" });
  const err = "Provisioning thread failed: environment host timed out";
  await outcome(rt, task, { turnId: "start", error: err, errorCategory: "provisioning" });
  await outcome(rt, task, { turnId: "start", error: err, errorCategory: "provisioning" });
  expect(task.state).toBe("failed");
  expect(task.result?.permanent).toBeUndefined();
});

// B-192: the host daemon's restart cut the turn.
test("B-192: a turn cut by a host restart goes on in the same thread, twice; the third is the end", async () => {
  const { rt, task, calls } = await setup({ status: "active" }, { newest: Date.now() });
  for (let i = 0; i < 2; i++) {
    await outcome(rt, task, { status: "interrupted", hostRestart: true }, false);
    expect(task.state).toBe("running");
  }
  expect(calls.send).toHaveLength(2);
  expect(JSON.stringify(calls.send[0])).toContain("The app restarted");
  await outcome(rt, task, { status: "interrupted", hostRestart: true }, false);
  expect(task.state).toBe("failed");
});

test("B-192: the reducer marks an interrupted turn followed by «host daemon disconnected»", async () => {
  const { reduceTurns: turnOutcomes } = await import("./turns.ts");
  const rows = [
    { seq: 1, type: "turn/started", scope: { kind: "turn", turnId: "u1" }, data: {} },
    {
      seq: 2,
      type: "turn/completed",
      scope: { kind: "turn", turnId: "u1" },
      data: { status: "interrupted" },
    },
    {
      seq: 3,
      type: "system/error",
      data: {
        code: "thread_command_failed",
        message: "Thread interrupted because the host daemon disconnected",
      },
    },
  ];
  const [o] = turnOutcomes(rows as never);
  expect(o).toMatchObject({ status: "interrupted", hostRestart: true });
  const [plain] = turnOutcomes(rows.slice(0, 2) as never);
  expect(plain?.hostRestart).toBe(false);
});

const noCredits = { error: "⚠ Your AI credits balance is too low to continue.", seq: 709 };
test("credit fallback carries the same work across two providers and waits without waking on exhaustion", async () => {
  const { rt, task, calls } = await setup({ status: "idle" });
  rt.settings.fallbackChain =
    "claude-code/claude-opus-5-5,acp-antigravity/gemini-4-neon,claude-code/claude-opus-5-5,codex/gpt-6.3-astra";
  task.attachments = ["file1"];
  rt.attachmentRecords = () =>
    new Map([
      [
        "file1",
        {
          type: "localFile",
          handle: "file1",
          path: "/tmp/columns.csv",
          name: "columns.csv",
          sourceProjectId: "proj_personal",
          mimeType: null,
        },
      ],
    ]);
  task.instructions = ["Keep column A."];
  task.lastInstruction = "Update column B.";
  task.wake = true;
  let wakes = 0;
  rt.sendWake = async () => {
    wakes++;
  };
  const events = rt.sdk.threads.events;
  Object.assign(events, {
    list: async ({ threadId }: { threadId: string }) =>
      threadId === "thr_w"
        ? [
            {
              seq: 1,
              type: "item/started",
              data: { item: { id: "write", type: "toolCall", tool: "saveRow" } },
            },
            {
              seq: 2,
              type: "item/completed",
              data: { item: { type: "agentMessage", text: "Read the table." } },
            },
          ]
        : [
            {
              seq: 1,
              type: "item/completed",
              data: { item: { type: "agentMessage", text: noCredits.error } },
            },
          ],
  });
  await outcome(rt, task, { error: "Weekly usage limit", seq: 999 });
  expect(task.threadId).toBe("thr_new1");
  expect(task.eventCursor).toBe(0);
  task.state = "running";
  await outcome(rt, task, noCredits, false);
  await Promise.all([
    rt.store.run("s", () => rt.decideLimits("s")),
    rt.store.run("s", () => rt.decideLimits("s")),
  ]);
  expect(calls.spawn).toHaveLength(2);
  expect(calls.spawn[1]).toMatchObject({
    model: "gpt-6.3-astra",
    reasoningLevel: "medium",
    environment: { type: "reuse", environmentId: "env_1" },
  });
  const input = JSON.stringify(calls.spawn[1]?.input);
  for (const line of [
    "Fill the table.",
    "Keep column A.",
    "Update column B.",
    "saveRow",
    "Read the table.",
    "receipt",
    "authorization",
  ])
    expect(input).toContain(line);
  expect(input).not.toContain(noCredits.error);
  for (const spawn of calls.spawn) expect(JSON.stringify(spawn.input)).toContain("columns.csv");
  expect(task.eventCursor).toBe(0);
  expect(rt.roles.get("thr_new1")).toBeUndefined();
  task.state = "running";
  await outcome(rt, task, noCredits);
  await rt.decideLimits("s", Date.now() + 86400000);
  expect(task.state as string).toBe("running");
  expect(task.recovery?.step).toBe("park");
  expect(wakes).toBe(0);
  expect(cards(rt)).toEqual([]);
  expect(calls.spawn).toHaveLength(2);
});
for (const strict of [true, false])
  test(`credits: one stop for ${strict ? "strict model" : "empty chain"}`, async () => {
    const { rt, task, calls } = await setup({ status: "idle" });
    task.strictModel = strict;
    if (!strict) rt.settings.fallbackChain = "";
    await outcome(rt, task, noCredits);
    expect(task.state).toBe("failed");
    expect(calls.spawn).toHaveLength(0);
    expect(calls.send).toHaveLength(0);
    expect(task.recovery).toBeNull();
  });

test("restart on either side of a switch send, lost acknowledgement and manual retry share one attempt", async () => {
  const { rt, task, calls } = await setup({ status: "idle" });
  const restart = async () => {
    const store = new Store(rt.store.root);
    await store.loadAll();
    const next = new Runtime(rt.bb, store, new Roles(), rt.settings);
    next.roles.set("thr_w", { role: "worker", slug: "s", ref: task.ref });
    return next;
  };
  task.recovery = {
    cause: "limit",
    step: "prepared",
    phase: "continuing",
    sendKey: "switch_test",
    since: new Date().toISOString(),
  };
  await rt.store.saveTasks("s");
  Object.assign(rt.sdk.threads, {
    send: async (a: Record<string, unknown>) => {
      calls.send.push(a);
      throw new Error("lost acknowledgement");
    },
  });
  const first = await restart();
  await Promise.all([
    first.store.run("s", () => first.decideLimits("s")),
    first.store.run("s", () => retryTask(first, "s", task.ref)),
  ]);
  expect(calls.send).toHaveLength(1);
  const second = await restart();
  Object.assign(second.sdk.threads.events, {
    list: async () => [
      {
        seq: 1,
        type: "client/turn/requested",
        data: { originPluginId: "agents", input: calls.send[0]?.input },
      },
    ],
  });
  await second.decideLimits("s");
  expect(second.store.task("s", task.ref)?.recovery?.step).toBe("switch");
  expect(calls.send).toHaveLength(1);
  first.dispose();
  second.dispose();
});

test("replayed completed credit warning skips unavailable and incompatible models and accepts only the new thread's first result", async () => {
  const { rt, task, calls } = await setup({ status: "idle" });
  task.provider = "acp-antigravity";
  task.model = "gemini-4-neon";
  task.modelLabel = "Neon";
  rt.settings.fallbackChain =
    "acp-antigravity/gemini-4-neon,claude-code/claude-opus-5-5,codex/gpt-6.2-sol:high,codex/gpt-6.3-astra";
  Object.assign(rt.sdk.providers, {
    list: async () => (await providers.list()).filter((p) => p.id !== "claude-code"),
    models: async (a: { providerId: string }) => ({
      models: (await providers.models(a)).models.map((m) => ({
        ...m,
        supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
      })),
    }),
  });
  const replay = (seq: number, text: string) => {
    const scope = { kind: "turn", turnId: "answer" };
    return [
      { seq: seq - 2, scope, type: "turn/started", data: {} },
      {
        seq: seq - 1,
        scope,
        type: "item/completed",
        data: { item: { type: "agentMessage", text } },
      },
      { seq, scope, type: "turn/completed", data: { status: "completed" } },
    ];
  };
  Object.assign(rt.sdk.threads.events, {
    list: async ({ threadId }: { threadId: string }) =>
      threadId === "thr_w"
        ? replay(900, noCredits.error)
        : replay(3, "STATUS: done\nOne row saved."),
  });
  // Use the live per-agent queue so the scheduled decision cannot race the replay.
  const process = (id: string) => rt.store.run("s", () => rt.processThread("s", id));
  await process("thr_w");
  await process("thr_w");
  await rt.store.run("s", () => rt.decideLimits("s"));
  expect(calls.spawn.map((a) => a.model)).toEqual(["gpt-6.3-astra"]);
  await process("thr_w");
  await process("thr_new1");
  await process("thr_new1");
  expect(task.eventCursor).toBe(3);
  expect(task.result?.text).toBe("One row saved.");
  expect(cards(rt).map((c) => c.event)).toEqual(["result"]);
  expect(calls.send).toHaveLength(0);
});

test("known writer limit and empty Neon quota skip both before launch, including a handover", async () => {
  const { rt, task, calls } = await setup({ status: "idle" });
  const chain = "claude-code/claude-fable-5-2,acp-antigravity/gemini-4-neon,codex/gpt-6.3-astra";
  rt.settings.fallbackChain = chain;
  await Bun.write(
    `${rt.store.root}/limits.json`,
    JSON.stringify({ "claude-code": Date.now() + 3600000 }),
  );
  Object.assign(rt.sdk, {
    plugins: {
      experimental_discoverRpc: async () => Object.keys(CATALOG).map((pluginId) => ({ pluginId })),
      callRpc: async ({ pluginId, method }: { pluginId: string; method: string }) =>
        method.endsWith("listResources")
          ? {
              resources: [
                {
                  id: "r",
                  providerId: pluginId,
                  accountKey: "account",
                  scope: { hostId: "host_1", kind: "host" },
                },
              ],
            }
          : {
              observedAt: Date.now(),
              usage: {
                status: "ok",
                windows: [
                  {
                    id: "week",
                    usedPercent: pluginId === "codex" ? 29 : 100,
                    resetsAt: new Date(Date.now() + 3600000).toISOString(),
                  },
                ],
              },
            },
    },
  });
  task.threadId = null;
  task.state = "queued";
  task.model = "claude-fable-5-2";
  task.handover = {
    brief: "Keep the owner's edits. Read before any write.",
    projectId: "proj_personal",
    environmentId: "env_1",
  };
  await rt.spawnWorker("s", task);
  expect(calls.spawn.map((x) => x.model)).toEqual(["gpt-6.3-astra"]);
  expect(JSON.stringify(calls.spawn[0]?.input)).toContain("Read before any write.");
});
test("a follow-up to a replacement worker that has not started is in what it starts with (AGT-642)", async () => {
  const file = { type: "localFile" as const, path: "/tmp/new.txt", sourceProjectId: null };
  // The last: the file is already in the list of its own that the replacement has.
  for (const files of [undefined, [], [file]]) {
    const { rt, store, task, calls } = await setup({ status: "idle" });
    Object.assign(task, { threadId: null, state: "queued", brief: "Compare the lists." });
    task.handover = {
      brief: "Compare the lists.\nThe earlier thread's last message: half is done.",
      projectId: "proj_personal",
      environmentId: "env_1",
      ...(files ? { files } : {}),
    } as NonNullable<Task["handover"]>;
    await userTurn(store, "s", "Leave out the last list.");
    rt.attachmentRecords = () =>
      new Map([["a1", { ...file, handle: "a1", name: "new.txt" }]]) as never;
    await tellTask(rt, "s", {
      ref: task.ref,
      message: "Only compare the first two items.",
      mode: "queue",
      attachments: ["a1"],
    });
    if (!calls.spawn.length) await rt.spawnWorker("s", task);
    const input = calls.spawn[0]?.input as Array<{ text?: string; path?: string }>;
    const text = input[0]?.text ?? "";
    expect(text).toStartWith(
      `${USER_INSTRUCTION_HEADING}\n${fence("Leave out the last list.")}\n\n${DESK_TEXT_HEADING}\n${fence("Only compare the first two items.")}\n\n`,
    );
    expect(text.split("Leave out the last list.")).toHaveLength(2);
    expect(text).toContain("The earlier thread's last message: half is done.");
    expect(input.filter((i) => i.path === file.path)).toHaveLength(1);
  }
});

test("a long follow-up to work that has not started keeps room for the earlier work (AGT-642)", async () => {
  for (const size of [19_200, 19_220]) {
    const { rt, store, task, calls } = await setup({ status: "idle" });
    rt.primaryHostId = "host_1";
    const [words, desk, earlier] = ["W".repeat(size), "D".repeat(10_000), "E".repeat(4_200)];
    Object.assign(task, { threadId: null, state: "queued", brief: earlier, hostId: "host_1" });
    await userTurn(store, "s", words);
    await tellTask(rt, "s", { ref: task.ref, message: desk, mode: "queue" });
    if (!calls.spawn.length) await rt.spawnWorker("s", task);
    const text = (calls.spawn[0]?.input as Array<{ text?: string }> | undefined)?.[0]?.text ?? "";
    expect(text.length).toBeLessThanOrEqual(30_000);
    const files = [...text.matchAll(/Full text \(\d+ characters\): (.+)/g)].map((m) => m[1] ?? "");
    const all = [text, ...(await Promise.all(files.map((f) => Bun.file(f).text())))].join("\n");
    for (const whole of [words, desk, earlier]) expect(all).toContain(whole);
  }
});

test("provider authentication takes priority over credit text and does not book quota", async () => {
  const { reduceTurns } = await import("./turns.ts");
  const { classifyFailure } = await import("./limits.ts");
  const scope = { kind: "turn", turnId: "a" };
  const rows = [
    { seq: 1, type: "turn/started", scope },
    {
      seq: 2,
      type: "provider/error",
      scope,
      data: {
        message: "Failed to authenticate: this login reached its time limit and cannot be renewed.",
      },
    },
    {
      seq: 3,
      type: "item/completed",
      scope,
      data: { item: { type: "agentMessage", text: noCredits.error } },
    },
    { seq: 4, type: "turn/completed", scope, data: { status: "failed" } },
  ];
  const o = reduceTurns(rows)[0]!;
  expect(classifyFailure(o).kind).toBe("auth");
  const generic = [
    rows[0]!,
    { seq: 2, type: "provider/error", scope, data: { message: "Provider error" } },
    {
      seq: 3,
      type: "item/completed",
      scope,
      data: { item: { type: "agentMessage", text: rows[1]!.data!.message } },
    },
    rows[3]!,
  ];
  expect(reduceTurns(generic)[0]?.errorCategory).toBe("authentication");
  expect(
    reduceTurns([...generic.slice(0, 3), { ...rows[3]!, data: { status: "completed" } }])[0]
      ?.status,
  ).toBe("completed");
  expect(
    reduceTurns([
      rows[0]!,
      rows[1]!,
      {
        seq: 3,
        type: "provider/error",
        scope,
        data: { code: "insufficient_credits", message: noCredits.error },
      },
      rows[3]!,
    ])[0]?.errorCategory,
  ).toBe("authentication");
  const { rt, task, calls } = await setup({ status: "idle" });
  rt.settings.fallbackChain = "claude-code/claude-opus-5-5,codex/gpt-6.3-astra";
  task.lastInstruction = "Inspect only. Do not edit.";
  await outcome(rt, task, o);
  await rt.store.run("s", () => rt.decideLimits("s"));
  expect(calls.spawn.map((x) => x.model)).toEqual(["gpt-6.3-astra"]);
  expect(JSON.stringify(calls.spawn[0]?.input)).toContain(task.lastInstruction);
  expect(await rt.loadLimitBook()).toEqual({});
  expect(
    reduceTurns([
      rows[0]!,
      {
        seq: 2,
        type: "item/completed",
        scope,
        data: {
          item: { type: "agentMessage", text: "Failed to authenticate: quoted in an email." },
        },
      },
      { seq: 3, type: "turn/completed", scope, data: {} },
    ])[0]?.status,
  ).toBe("completed");
});
test("all booked models keep one queued worker across restart and resume only once", async () => {
  const { rt, store, task, calls } = await setup({ status: "idle" });
  rt.settings.fallbackChain = "claude-code/claude-opus-5-5,codex/gpt-6.3-astra";
  const pushes: string[] = [];
  rt.settings.notifyResults = true;
  task.answer = { root: "request", revision: task.revision };
  Object.assign(rt.sdk, {
    plugins: {
      callRpc: async ({ method, input }: { method: string; input: { body: string } }) => {
        if (method === "notifications.send") pushes.push(input.body);
        return { ok: true };
      },
    },
  });
  task.threadId = null;
  task.state = "queued";
  const until = Date.now() + 3600000;
  const path = `${store.root}/limits.json`;
  await Bun.write(path, JSON.stringify({ "claude-code": until, codex: until }));
  await rt.drain("s");
  expect(task.state).toBe("queued");
  expect(calls.spawn).toHaveLength(0);
  const fresh = new Store(store.root);
  await fresh.loadAll();
  const next = new Runtime(rt.bb, fresh, new Roles(), rt.settings);
  await next.drain("s");
  expect(pushes).toHaveLength(1);
  expect(pushes[0]).toContain("resume automatically");
  expect(fresh.view("s").filter((e) => e.kind === "notice")).toHaveLength(1);
  expect(fresh.task("s", task.ref)?.brief).toBe(task.brief);
  await Bun.write(path, JSON.stringify({ "claude-code": until }));
  await Promise.all([fresh.run("s", () => next.drain("s")), fresh.run("s", () => next.drain("s"))]);
  expect(calls.spawn.map((x) => x.model)).toEqual(["gpt-6.3-astra"]);
  const restored = fresh.task("s", task.ref)!;
  await next.notify("s", restored, "One confirmed result", "result");
  expect(pushes).toHaveLength(2);
  next.dispose();
});

test("manual retry skips booked Fable, survives one Neon rejection and remembers Astra after restart", async () => {
  const { rt, task, store, calls } = await setup({ status: "error", queuedMessageCount: 0 });
  task.model = "claude-fable-5-2";
  task.workerModelPin = { provider: task.provider, model: task.model, reasoning: "medium" };
  task.state = "failed";
  task.brief = "Reply in conversation example-42.";
  task.instructions = ["Keep the owner's edits."];
  task.lastInstruction = "Read back the draft before any write.";
  rt.settings.fallbackChain =
    "claude-code/claude-fable-5-2,acp-antigravity/gemini-4-neon,codex/gpt-6.3-astra";
  rt.limitDecideMs = 60000;
  await Bun.write(
    `${store.root}/limits.json`,
    JSON.stringify({ "claude-code": Date.now() + 3600000 }),
  );
  await retryTask(rt, "s", task.ref);
  expect(calls.retry).toEqual([]);
  expect(calls.spawn.map((x) => x.model)).toEqual(["gemini-4-neon"]);
  await outcome(rt, task, noCredits);
  expect(calls.spawn.map((x) => x.model)).toEqual(["gemini-4-neon", "gpt-6.3-astra"]);
  for (const line of [task.brief, ...task.instructions, task.lastInstruction])
    expect(JSON.stringify(calls.spawn[1]?.input)).toContain(line);
  await outcome(rt, task, {
    turnId: "done",
    status: "completed",
    text: "STATUS: done\nVerified.",
    seq: 710,
  });
  await store.saveTasks("s");
  await Bun.write(`${store.root}/limits.json`, "{}");
  const fresh = new Store(store.root);
  await fresh.loadAll();
  const next = new Runtime(rt.bb, fresh, new Roles(), rt.settings);
  const restored = fresh.task("s", task.ref)!;
  const { workerChoice } = await import("./tasks.ts");
  expect(restored.workingModel?.model).toBe("gpt-6.3-astra");
  expect((await workerChoice(next, "s", restored)).model).toBe("gpt-6.3-astra");
  expect((await workerChoice(next, "s", restored, task.workerModelPin)).model).toBe(
    "claude-fable-5-2",
  );
  expect(cards(rt).filter((x) => x.event === "result")).toHaveLength(1);
  next.dispose();
  rt.dispose();
});

test("AGT-558: inherited work follows the setting: a reserve while its limit lasts, the setting again after it; Retry too", async () => {
  const { rt, task, store, calls } = await setup({ status: "idle", queuedMessageCount: 0 });
  const { workerChoice } = await import("./tasks.ts");
  const astra = { provider: "codex", model: "gpt-6.3-astra", reasoning: "medium" };
  Object.assign(task, { ...astra, modelSource: "agent", state: "failed", workingModel: astra });
  store.require("s").agent.workerModel = {
    provider: "claude-code",
    model: "claude-opus-5-5",
    reasoning: "medium",
  };
  rt.settings.fallbackChain = "claude-code/claude-opus-5-5,acp-antigravity/gemini-4-neon";
  const path = `${store.root}/limits.json`;
  await Bun.write(path, JSON.stringify({ "claude-code": Date.now() + 3600000 }));
  for (let i = 0; i < 2; i++)
    expect(await workerChoice(rt, "s", task)).toMatchObject({
      model: "gemini-4-neon",
      source: "agent",
    });
  await Bun.write(path, "{}");
  expect(await workerChoice(rt, "s", task)).toMatchObject({
    model: "claude-opus-5-5",
    source: "agent",
  });
  await retryTask(rt, "s", task.ref);
  expect(calls.spawn.map((x) => x.model)).toEqual(["claude-opus-5-5"]);
  expect(task.modelSource).toBe("agent");
  rt.dispose();
});

test("AGT-558: Retry of work with a chosen model stays on it", async () => {
  const { rt, task, store, calls } = await setup({ status: "idle", queuedMessageCount: 0 });
  const astra = { provider: "codex", model: "gpt-6.3-astra", reasoning: "medium" };
  Object.assign(task, { ...astra, modelSource: "explicit", workerModelPin: astra });
  task.state = "failed";
  store.require("s").agent.workerModel = {
    provider: "claude-code",
    model: "claude-opus-5-5",
    reasoning: "medium",
  };
  await retryTask(rt, "s", task.ref);
  expect(calls.spawn).toEqual([]);
  expect(task).toMatchObject({ model: "gpt-6.3-astra", modelSource: "explicit" });
  rt.dispose();
});

test("AGT-627: Close from a list refuses work that changed since, and leaves it as it is", async () => {
  const shown = { state: "failed", revision: 1 };
  const question = { type: "question", text: "Which option?", interactionId: null };
  for (const change of [
    { state: "needs_you", revision: 2, needsYou: question },
    { state: "running", revision: 2 },
    { state: "queued", revision: 2 },
    // Failed again, in a later turn.
    { state: "failed", revision: 2 },
    // The same turn asks after all.
    { state: "needs_you", needsYou: question },
  ]) {
    const { rt, task } = await setup({ status: "idle" });
    Object.assign(task, change);
    const before = structuredClone(task);
    await expect(closeTask(rt, "s", task.ref, shown)).rejects.toThrow("That work has changed");
    expect(task).toEqual(before);
    expect(cards(rt)).toEqual([]);
    rt.dispose();
  }
  // Still as shown; and the chat's own Close, which expects nothing.
  for (const expected of [shown, undefined]) {
    const { rt, task } = await setup({ status: "idle" });
    task.state = "failed";
    expect((await closeTask(rt, "s", task.ref, expected)).state).toBe("closed");
    expect(rt.store.task("s", task.ref)).toMatchObject({ state: "closed" });
    rt.dispose();
  }
});

test("AGT-627: Retry from a list sends nothing to work that ended well meanwhile", async () => {
  const shown = { state: "failed", revision: 1 };
  const { rt, task, calls } = await setup({ status: "idle", queuedMessageCount: 0 });
  const { provider, model } = task;
  Object.assign(task, {
    state: "done",
    revision: 2,
    modelSource: "explicit",
    workerModelPin: { provider, model, reasoning: "medium" },
  });
  const before = structuredClone(task);
  await expect(retryTask(rt, "s", task.ref, shown)).rejects.toThrow("That work has changed");
  expect([calls.send, calls.retry, calls.spawn]).toEqual([[], [], []]);
  expect(task).toEqual(before);
  // Without an expectation, and for work still as shown, it goes on.
  await retryTask(rt, "s", task.ref);
  expect(calls.send).toHaveLength(1);
  Object.assign(task, { state: "failed", revision: 5 });
  await retryTask(rt, "s", task.ref, { state: "failed", revision: 5 });
  expect(calls.send).toHaveLength(2);
  rt.dispose();
});

test("14:00 sign-in failure fences cached usage across reload and resumes once after confirmed login", async () => {
  const { rt, task, store, calls } = await setup({ status: "idle", queuedMessageCount: 0 });
  rt.settings.fallbackChain = "claude-code/claude-opus-5-5";
  const pushes: string[] = [];
  rt.settings.notifyResults = true;
  let observedAt = Date.now() - 1000;
  Object.assign(rt.sdk, {
    plugins: {
      experimental_discoverRpc: async () => [{ pluginId: task.provider }],
      callRpc: async ({ method, input }: { method: string; input: { body: string } }) =>
        method === "notifications.send"
          ? { ok: true, n: pushes.push(input.body) }
          : method.endsWith("listResources")
            ? {
                resources: [
                  {
                    id: "example",
                    providerId: task.provider,
                    accountKey: "test",
                    scope: { hostId: "host_1", kind: "host" },
                  },
                ],
              }
            : {
                observedAt,
                usage: {
                  status: "ok",
                  windows: [
                    {
                      id: "week",
                      usedPercent: 5,
                      resetsAt: new Date(Date.now() + 3600000).toISOString(),
                    },
                  ],
                },
              },
    },
  });
  expect(await rt.avoidBookedModel(task)).toBeNull();
  await outcome(rt, task, {
    errorCategory: "authentication",
    error: "Session expired",
    lastText: noCredits.error,
  });
  expect(task.recovery?.step).toBe("park");
  await store.saveTasks("s");
  rt.dispose();
  const fresh = new Store(store.root);
  await fresh.loadAll();
  const next = new Runtime(rt.bb, fresh, new Roles(), rt.settings);
  const restored = fresh.task("s", task.ref)!;
  await next.decideLimits("s");
  expect(calls.send).toHaveLength(0);
  expect(calls.retry).toHaveLength(0);
  expect(calls.spawn).toHaveLength(0);
  expect(await next.loadLimitBook()).toEqual({});
  const { transaction } = await import("./caseJournal.ts");
  transaction(fresh.root, (j) => {
    j.refresh = {};
  });
  await Bun.sleep(2);
  observedAt = Date.now();
  await Promise.all([
    fresh.run("s", () => next.decideLimits("s")),
    fresh.run("s", () => next.decideLimits("s")),
  ]);
  expect(pushes).toHaveLength(1);
  expect(pushes[0]).toContain("Sign-in expired");
  expect(
    fresh.view("s").filter((e) => e.kind === "notice" && e.eventKey?.endsWith("waiting-for-model")),
  ).toHaveLength(1);
  expect(restored.brief).toBe(task.brief);
  expect(restored.recovery?.step).toBe("switch");
  expect(calls.send).toHaveLength(1);
  next.dispose();
});

test("queued fallback waits for confirmation, then reports only one continuation", async () => {
  const { rt, task, calls } = await setup({ status: "idle" });
  task.model = "claude-fable-5-2";
  rt.settings.fallbackChain = "claude-code/claude-fable-5-2,claude-code/claude-opus-5-5";
  Object.assign(rt.sdk.threads, {
    send: async (a: Record<string, unknown>) => {
      calls.send.push(a);
      return { delivery: "queued" };
    },
  });
  await outcome(rt, task, { error: "You've hit your Fable limit", errorCategory: "rate-limit" });
  const notices = () =>
    rt.store
      .view("s")
      .filter((e) => e.kind === "notice")
      .map((e) => e.text);
  expect(notices()).toHaveLength(1);
  expect(notices()[0]).toContain("Waiting");
  Object.assign(rt.sdk.threads.queuedMessages, {
    list: async () => [{ content: calls.send[0]?.input }],
  });
  await rt.decideLimits("s");
  expect(notices()).toHaveLength(1);
  Object.assign(rt.sdk.threads.queuedMessages, { list: async () => [] });
  Object.assign(rt.sdk.threads.events, {
    list: async () => [
      { seq: 6, type: "client/turn/requested", data: { input: calls.send[0]?.input } },
    ],
  });
  await rt.decideLimits("s");
  await rt.decideLimits("s");
  expect(calls.send).toHaveLength(1);
  expect(notices()).toHaveLength(2);
  expect(notices()[1]).toContain("runs on");
  await outcome(rt, task, {
    turnId: "u2",
    seq: 7,
    status: "completed",
    text: "STATUS: done\nSaved once.",
  });
  expect(cards(rt).map((e) => e.event)).toEqual(["result"]);
  rt.dispose();
});

test("worker rejects changed identity but accepts anonymous Opus and Neon within quota", async () => {
  const { rt, task } = await setup({ status: "idle", queuedMessageCount: 0 });
  rt.settings.fallbackChain = task.provider + "/" + task.model;
  let changed = false;
  let key: string | null = "current";
  const week = {
    id: "week",
    usedPercent: 44,
    resetsAt: new Date(Date.now() + 3600000).toISOString(),
  };
  const windows: { id: string; usedPercent: number; resetsAt: string | null }[] = [week];
  Object.assign(rt.sdk, {
    plugins: {
      experimental_discoverRpc: async () => [{ pluginId: "provider-" + task.provider }],
      callRpc: async ({ method, input }: { method: string; input: { refresh?: boolean } }) =>
        method.endsWith("listResources")
          ? {
              resources: [
                {
                  id: "host",
                  providerId: task.provider,
                  accountKey: null,
                  scope: { hostId: "host_1", kind: "host" },
                },
              ],
            }
          : {
              accountKey: changed && !input.refresh ? "other" : key,
              observedAt: Date.now(),
              usage: {
                status: "ok",
                windows,
              },
            },
    },
  });
  expect(await rt.avoidBookedModel(task)).toBeNull();
  changed = true;
  expect(await rt.avoidBookedModel(task)).toContain("no confirmed available account");

  changed = false;
  key = null;
  task.threadId = null;
  task.state = "queued";
  expect(await rt.avoidBookedModel(task)).toBeNull();
  week.id = "0:Gemini 5h";
  const other = { id: "1:Claude/GPT 5h", usedPercent: 0, resetsAt: null };
  windows.push(other);
  task.provider = "antigravity-plus";
  task.model = "gemini-4-neon";
  rt.settings.fallbackChain = `${task.provider}/${task.model}`;
  expect(await rt.avoidBookedModel(task)).toBeNull();
  other.usedPercent = 100;
  expect(await rt.avoidBookedModel(task)).toBeNull();
  week.usedPercent = 100;
  expect(await rt.avoidBookedModel(task)).toContain("at its limit");
  rt.dispose();
});

test("AGT-594: direct task start and fallback accept antigravity-plus/gemini-helium with anonymous quota", async () => {
  const { rt, task } = await setup({ status: "idle", queuedMessageCount: 0 });
  rt.settings.fallbackChain =
    "claude-code/claude-opus-5-5, antigravity-plus/gemini-4-neon, claude-code/claude-opus-5-5, codex/gpt-6.3-astra, antigravity-plus/gemini-helium";
  let geminiUsed = 25;
  let claudeUsed = 100;
  Object.assign(rt.sdk, {
    providers: {
      list: async () => [
        {
          id: "claude-code",
          available: true,
          capabilities: { permissionModes: ["auto", "accept-edits"] },
        },
        {
          id: "antigravity-plus",
          available: true,
          capabilities: { permissionModes: ["auto", "accept-edits"] },
        },
        {
          id: "codex",
          available: true,
          capabilities: { permissionModes: ["auto", "accept-edits"] },
        },
      ],
      models: async ({ providerId }: { providerId: string }) => ({
        models:
          providerId === "antigravity-plus"
            ? [
                {
                  model: "gemini-4-neon",
                  id: "gemini-4-neon",
                  displayName: "Gemini 4 Neon",
                },
                {
                  model: "gemini-helium",
                  id: "gemini-helium",
                  displayName: "Gemini Helium",
                },
              ]
            : providerId === "claude-code"
              ? [
                  {
                    model: "claude-opus-5-5",
                    id: "claude-opus-5-5",
                    displayName: "Claude Opus 5.5",
                  },
                ]
              : [
                  {
                    model: "gpt-6.3-astra",
                    id: "gpt-6.3-astra",
                    displayName: "GPT-6.3-Astra",
                  },
                ],
      }),
    },
    plugins: {
      experimental_discoverRpc: async () => [
        { pluginId: "provider-claude-code" },
        { pluginId: "antigravity-plus" },
        { pluginId: "provider-codex" },
      ],
      callRpc: async ({ pluginId, method }: { pluginId: string; method: string }) => {
        const providerId = pluginId.replace(/^provider-/, "");
        if (method.endsWith("listResources")) {
          return {
            resources: [
              {
                id: `host-${providerId}`,
                providerId,
                accountKey: providerId === "antigravity-plus" ? null : `acct-${providerId}`,
                scope: { hostId: "host_1", kind: "host" },
              },
            ],
          };
        }
        if (providerId === "antigravity-plus") {
          return {
            accountKey: null,
            observedAt: Date.now(),
            usage: {
              status: "ok",
              windows: [
                {
                  id: "0:Gemini 5h",
                  usedPercent: geminiUsed,
                  resetsAt: new Date(Date.now() + 3600000).toISOString(),
                },
                {
                  id: "1:Gemini 7d",
                  usedPercent: 60,
                  resetsAt: new Date(Date.now() + 86400000).toISOString(),
                },
                { id: "2:Claude/GPT 5h", usedPercent: 0, resetsAt: null },
                {
                  id: "3:Claude/GPT 7d",
                  usedPercent: 100,
                  resetsAt: new Date(Date.now() + 86400000).toISOString(),
                },
              ],
            },
          };
        }
        return {
          accountKey: `acct-${providerId}`,
          observedAt: Date.now(),
          usage: {
            status: "ok",
            windows: [
              {
                id: "week",
                usedPercent: providerId === "claude-code" ? claudeUsed : 15,
                resetsAt: new Date(Date.now() + 3600000).toISOString(),
              },
            ],
          },
        };
      },
    },
  });

  // 1) Direct start on antigravity-plus/gemini-helium stays on gemini-helium (does NOT fall back to GPT-6.3-Astra).
  task.threadId = null;
  task.state = "queued";
  task.provider = "antigravity-plus";
  task.model = "gemini-helium";
  task.modelLabel = "Gemini Helium";
  task.recoveryNote = null;
  expect(await rt.avoidBookedModel(task)).toBeNull();
  expect(task.provider).toBe("antigravity-plus");
  expect(task.model).toBe("gemini-helium");
  expect(task.recoveryNote).toBeNull();

  // 2) Fallback from a limited primary (claude-code/claude-opus-5-5 at 100%) lands on antigravity-plus/gemini-4-neon (not skipped as unknown).
  task.provider = "claude-code";
  task.model = "claude-opus-5-5";
  task.modelLabel = "Claude Opus 5.5";
  task.recoveryNote = null;
  expect(await rt.avoidBookedModel(task)).toBeNull();
  expect(task.provider).toBe("antigravity-plus");
  expect(task.model).toBe("gemini-4-neon");
  expect(String(task.recoveryNote)).toContain("runs on Gemini 4 Neon");

  // 3) When Gemini quota hits 100%, direct start on gemini-helium falls back cleanly to GPT-6.3-Astra.
  geminiUsed = 100;
  claudeUsed = 100;
  task.provider = "antigravity-plus";
  task.model = "gemini-helium";
  task.modelLabel = "Gemini Helium";
  task.recoveryNote = null;
  expect(await rt.avoidBookedModel(task)).toBeNull();
  expect(task.provider).toBe("codex");
  expect(task.model).toBe("gpt-6.3-astra");
  expect(String(task.recoveryNote)).toContain("is at its limit");
  rt.dispose();
});

test("AGT-595: stale limits.json and journal.book entries clear when live provider-usage is free, while 100% still falls back", async () => {
  const { rt, task } = await setup({ status: "idle", queuedMessageCount: 0 });
  const { keyFor, transaction } = await import("./caseJournal.ts");
  const { BOOK_RECHECK_TTL_MS, observe, resource } = await import("./quota.ts");
  const { writeLimitBook } = await import("./limits.ts");

  rt.settings.fallbackChain =
    "claude-code/claude-fable-5-2, claude-code/claude-opus-5-6, antigravity-plus/gemini-4-neon";
  const futureReset = Date.now() + 24 * 3_600_000;
  let claudeWeeklyUsed = 0;
  let claudeFableUsed = 0;
  let refreshCalls = 0;

  Object.assign(rt.sdk, {
    providers: {
      list: async () => [
        {
          id: "claude-code",
          available: true,
          capabilities: { permissionModes: ["auto", "accept-edits"] },
        },
        {
          id: "antigravity-plus",
          available: true,
          capabilities: { permissionModes: ["auto", "accept-edits"] },
        },
      ],
      models: async ({ providerId }: { providerId: string }) => ({
        models:
          providerId === "claude-code"
            ? [
                { model: "claude-fable-5-2", id: "claude-fable-5-2", displayName: "Fable 5.2" },
                { model: "claude-opus-5-6", id: "claude-opus-5-6", displayName: "Opus 5.6" },
              ]
            : [{ model: "gemini-4-neon", id: "gemini-4-neon", displayName: "Gemini 4 Neon" }],
      }),
    },
    plugins: {
      experimental_discoverRpc: async () => [
        { pluginId: "provider-claude-code" },
        { pluginId: "antigravity-plus" },
      ],
      callRpc: async ({
        pluginId,
        method,
        input,
      }: {
        pluginId: string;
        method: string;
        input: { refresh?: boolean };
      }) => {
        const providerId = pluginId.replace(/^provider-/, "");
        if (method.endsWith("listResources")) {
          return {
            resources: [
              {
                id: `host-${providerId}`,
                providerId,
                accountKey: providerId === "antigravity-plus" ? null : "acct-claude-ultra",
                scope: { hostId: "host_1", kind: "host" },
              },
            ],
          };
        }
        if (providerId === "antigravity-plus") {
          return {
            accountKey: null,
            observedAt: Date.now(),
            usage: {
              status: "ok",
              windows: [
                {
                  id: "0:Gemini 5h",
                  usedPercent: 10,
                  resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
                },
              ],
            },
          };
        }
        if (input.refresh) refreshCalls++;
        return {
          accountKey: "acct-claude-ultra",
          observedAt: Date.now(),
          usage: {
            status: "ok",
            windows: [
              {
                id: "0:Weekly limit",
                usedPercent: claudeWeeklyUsed,
                resetsAt: new Date(futureReset).toISOString(),
              },
              {
                id: "1:Fable",
                model: "fable",
                usedPercent: claudeFableUsed,
                resetsAt: new Date(futureReset).toISOString(),
              },
            ],
          },
        };
      },
    },
  });

  // Seed both stale bookings: limits.json + case-delivery.sqlite (journal.book & journal.cache).
  const res = (await resource(rt, "host_1", "claude-code"))!;
  expect(res).not.toBeNull();
  const fableKey = keyFor(res.account, "claude-fable-5-2");
  const staleObserved = Date.now() - 2 * 3_600_000;
  await writeLimitBook(rt.store.root, { "claude-code": futureReset });
  transaction(rt.store.root, (j) => {
    j.book[res.account] = {
      until: futureReset,
      observed: staleObserved,
      source: "provider-claude-code",
    };
    j.cache[fableKey] = {
      account: res.account,
      source: "provider-claude-code",
      observed: staleObserved,
      until: futureReset,
      blocked: true,
      accountBlocked: true,
      windows: ["0:Weekly limit", "1:Fable"],
    };
  });

  // (b) observe(..., recheck=true) must NOT return early before readQuota() and must clear journal.book.
  const obs = await observe(rt, res, "claude-fable-5-2", true);
  expect(refreshCalls).toBeGreaterThanOrEqual(1);
  expect(obs && "q" in obs ? obs.q?.blocked : true).toBe(false);
  const bookAfterObserve = transaction(rt.store.root, (j) => ({ ...j.book }));
  expect(bookAfterObserve[res.account]).toBeUndefined();
  expect(bookAfterObserve[fableKey]).toBeUndefined();

  // Also verify observe(..., recheck=false) rechecks once a booking is older than BOOK_RECHECK_TTL_MS.
  transaction(rt.store.root, (j) => {
    j.book[res.account] = {
      until: futureReset,
      observed: Date.now() - BOOK_RECHECK_TTL_MS - 1_000,
      source: "provider-claude-code",
    };
  });
  const obsTtl = await observe(rt, res, "claude-fable-5-2", false);
  expect(obsTtl && "q" in obsTtl ? obsTtl.q?.blocked : true).toBe(false);
  expect(transaction(rt.store.root, (j) => j.book[res.account])).toBeUndefined();

  // (a) Stale limits.json + journal.book are cleared when live provider-usage returns 0%.
  await writeLimitBook(rt.store.root, { "claude-code": futureReset });
  transaction(rt.store.root, (j) => {
    j.book[res.account] = {
      until: futureReset,
      observed: staleObserved,
      source: "provider-claude-code",
    };
  });
  task.threadId = null;
  task.state = "queued";
  task.provider = "claude-code";
  task.model = "claude-fable-5-2";
  task.modelLabel = "Fable 5.2";
  task.recoveryNote = null;

  expect(await rt.avoidBookedModel(task)).toBeNull();
  expect(task.provider).toBe("claude-code");
  expect(task.model).toBe("claude-fable-5-2");
  expect(task.recoveryNote).toBeNull();
  expect(await rt.loadLimitBook()).toEqual({});
  expect(transaction(rt.store.root, (j) => j.book[res.account])).toBeUndefined();

  // (c) Real 100% provider limit still blocks and falls back cleanly.
  claudeWeeklyUsed = 100;
  claudeFableUsed = 100;
  task.provider = "claude-code";
  task.model = "claude-fable-5-2";
  task.modelLabel = "Fable 5.2";
  task.recoveryNote = null;

  expect(await rt.avoidBookedModel(task)).toBeNull();
  expect(task.provider).toBe("antigravity-plus");
  expect(task.model).toBe("gemini-4-neon");
  expect(String(task.recoveryNote)).toContain("is at its limit");
  expect(transaction(rt.store.root, (j) => j.book[res.account]?.until)).toBe(futureReset);

  rt.dispose();
});

// AGT-610: worker starts at the same time share one quota read; nobody else waits for it.
describe("AGT-610: concurrent quota reads", () => {
  const MODEL = "claude-opus-5-5";
  /** A work on an account of its own, and what the provider answers. */
  async function quota() {
    const { rt, task } = await setup({ status: "idle", queuedMessageCount: 0 });
    rt.settings.fallbackChain = `claude-code/${MODEL}`;
    const q = {
      reads: 0,
      /** Accounts looked up: each start does it once, right before it asks for the quota. */
      lookups: 0,
      /** Awaited before each answer about usage of the work's own provider. */
      read: async (): Promise<unknown> => null,
      /** The same for the backup provider. */
      backup: async (): Promise<unknown> => null,
      /** The reading is dated when it is asked for, or when it is answered. */
      dated: "asked" as "asked" | "answered",
    };
    Object.assign(rt.sdk, {
      plugins: {
        experimental_discoverRpc: async () =>
          ["claude-code", "codex"].map((id) => ({ pluginId: `provider-${id}` })),
        callRpc: async ({ pluginId, method }: { pluginId: string; method: string }) => {
          const providerId = pluginId.replace("provider-", "");
          if (method.endsWith("listResources") && ++q.lookups)
            return {
              resources: [
                {
                  id: "r",
                  providerId,
                  accountKey: "acct",
                  scope: { hostId: "host_1", kind: "host" },
                },
              ],
            };
          const asked = Date.now();
          if (providerId === "claude-code") {
            q.reads++;
            await q.read();
          } else await q.backup();
          const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
          return {
            accountKey: "acct",
            observedAt: q.dated === "asked" ? asked : Date.now(),
            usage: { status: "ok", windows: [{ id: "week", usedPercent: 5, resetsAt }] },
          };
        },
      },
    });
    const { resource } = await import("./quota.ts");
    const { keyFor, transaction } = await import("./caseJournal.ts");
    const { account } = (await resource(rt, "host_1", "claude-code"))!;
    const book = <T>(fn: (b: Record<string, unknown>) => T) =>
      transaction(rt.store.root, (j) => fn(j.book));
    const start = (patch: Partial<Task> = {}) => rt.avoidBookedModel({ ...task, ...patch });
    q.lookups = 0;
    /** The read is under way and so many starts have asked for the quota. */
    const reading = async (starts = 1) => {
      while (!q.reads || q.lookups < starts) await Bun.sleep(1);
      await Bun.sleep(3);
    };
    const gate = Promise.withResolvers<void>();
    return { rt, task, q, account, key: keyFor(account, MODEL), book, start, reading, gate };
  }

  test("five works that start together keep their model with one read", async () => {
    const { rt, task, q, reading, gate } = await quota();
    rt.settings.fallbackChain = `claude-code/${MODEL}, codex/gpt-6.3-astra`;
    q.read = () => gate.promise;
    q.backup = () => Bun.sleep(5);
    const works = Array.from({ length: 5 }, () => ({ ...task }));
    const starts = works.map((t) => rt.avoidBookedModel(t));
    await reading(5);
    gate.resolve();
    expect(await Promise.all(starts)).toEqual(Array(5).fill(null));
    expect(works.map((t) => t.model)).toEqual(Array(5).fill(MODEL));
    expect(q.reads).toBe(1);
    rt.dispose();
  });

  test("a limit booked during a shared read stays, and no start gets «free»", async () => {
    const { writeLimitBook } = await import("./limits.ts");
    for (const place of ["account", "model", "claude-code", `claude-code/${MODEL}`]) {
      const { rt, q, account, key, book, start, reading, gate } = await quota();
      const inJournal = place === "account" || place === "model";
      q.read = () => gate.promise;
      const starts = [start(), start(), start()];
      await reading(3);
      const now = Date.now();
      const until = now + 3_600_000;
      const limit = { until, observed: now, source: "x" };
      const scope = place === "account" ? account : key;
      if (inJournal)
        book((b) => {
          b[scope] = limit;
        });
      else await writeLimitBook(rt.store.root, { [place]: until });
      // This one has read the limit before it joins.
      starts.push(start());
      await reading(4);
      gate.resolve();
      for (const said of await Promise.all(starts)) expect(said).toContain("is at its limit");
      if (inJournal) expect(book((b) => b[scope])).toEqual(limit);
      else expect(await rt.loadLimitBook()).toEqual({ [place]: until });
      expect(q.reads).toBe(1);
      rt.dispose();
    }
  });

  test("a start that joined a read keeps to the limit even when the reading is newer", async () => {
    const { rt, q, account, book, start, reading, gate } = await quota();
    q.read = () => gate.promise;
    q.dated = "answered";
    const own = start();
    await reading();
    const joined = [start(), start()];
    await reading(3);
    book((b) => {
      b[account] = { until: Date.now() + 3_600_000, observed: Date.now(), source: "x" };
    });
    await Bun.sleep(3);
    gate.resolve();
    // The start that made the read clears an older limit, as it did before.
    expect(await own).toBeNull();
    for (const said of await Promise.all(joined)) expect(said).toContain("is at its limit");
    rt.dispose();
  });

  test("a shared read that fails or takes too long is unknown for all", async () => {
    const real = globalThis.setTimeout;
    for (const read of [() => Promise.reject(new Error("down")), () => new Promise(() => {})]) {
      const { rt, q, start } = await quota();
      q.read = async () => {
        await Bun.sleep(3);
        return read();
      };
      globalThis.setTimeout = ((fn: () => void, ms?: number) =>
        real(fn, ms === 5000 ? 20 : ms)) as typeof setTimeout;
      try {
        for (const said of await Promise.all([start(), start(), start()]))
          expect(said).toContain("has no confirmed available account");
      } finally {
        globalThis.setTimeout = real;
      }
      expect(q.reads).toBe(1);
      rt.dispose();
    }
  });

  test("a start on another model of the account does not wait for the read", async () => {
    const { rt, q, start, reading, gate } = await quota();
    // No link leads the other model back to the one being read.
    rt.settings.fallbackChain = "claude-code/claude-fable-5-2";
    q.read = () => gate.promise;
    const first = start();
    await reading();
    // The gate is still closed: the answer came without the read.
    expect(await start({ model: "claude-fable-5-2" })).toContain("no confirmed available account");
    expect(q.reads).toBe(1);
    gate.resolve();
    expect(await first).toBeNull();
    rt.dispose();
  });

  test("parked work whose quota cannot be read is not said to be at its limit", async () => {
    for (const chain of [`claude-code/${MODEL}`, `claude-code/${MODEL}, codex/gpt-6.3-astra`]) {
      const { rt, task, q } = await quota();
      rt.settings.fallbackChain = chain;
      q.read = () => Promise.reject(new Error("down"));
      task.recovery = {
        phase: "waiting",
        cause: "limit",
        step: "park",
        since: new Date(0).toISOString(),
        until: new Date(1).toISOString(),
        scope: "account",
      } as never;
      await rt.decideLimits("s");
      expect(task.provider).toBe(chain.includes("codex") ? "codex" : "claude-code");
      expect(task.recoveryNote).toContain("has no confirmed available account");
      expect(task.recoveryNote).not.toContain("at its limit");
      rt.dispose();
    }
  });

  test("a limit a start saw while it looked up the account beats an older shared read", async () => {
    const { transaction } = await import("./caseJournal.ts");
    const OTHER = "claude-fable-5-2";
    for (const [limit, model] of [
      ["account", MODEL],
      ["model", MODEL],
      // On another model there is no read to join, but the account's limit is known all the same.
      ["account", OTHER],
      // The model's own window is full and the account's is missing: not a reading to go on.
      ["partial", MODEL],
    ] as const) {
      const { rt, task } = await setup({ status: "idle", queuedMessageCount: 0 });
      rt.settings.fallbackChain = `claude-code/${model}`;
      const gate = Promise.withResolvers<void>();
      let listed = false;
      let full = false;
      let reads = 0;
      let lookups = 0;
      Object.assign(rt.sdk, {
        plugins: {
          experimental_discoverRpc: async () => [{ pluginId: "provider-claude-code" }],
          callRpc: async ({ method, input }: { method: string; input: { refresh?: boolean } }) => {
            if (method.endsWith("listResources")) {
              lookups++;
              const scope = { hostId: "host_1", kind: "host" };
              const accountKey = listed ? "acct" : null;
              return { resources: [{ id: "r", providerId: "claude-code", accountKey, scope }] };
            }
            const observedAt = Date.now();
            const used = full ? 100 : 4;
            const part = full && limit === "partial";
            if (!input.refresh) {
              reads++;
              await gate.promise;
            }
            const resetsAt = new Date(observedAt + 3_600_000).toISOString();
            const week = { id: "week", usedPercent: limit === "account" ? used : 4, resetsAt };
            const own = { id: "own", model: "opus", usedPercent: used, resetsAt };
            const windows = limit === "account" ? [week] : part ? [own] : [week, own];
            return { accountKey: "acct", observedAt, usage: { status: "ok", windows } };
          },
        },
      });
      const start = (m: string = MODEL) => rt.avoidBookedModel({ ...task, model: m });
      const asked = async (n: number) => {
        while (!reads || lookups < n) await Bun.sleep(1);
        await Bun.sleep(5);
      };
      const first = start();
      await asked(1);
      full = true;
      const second = start(model);
      await asked(2);
      if (limit === "partial") {
        gate.resolve();
        expect(await second).toContain("has no confirmed available account");
        expect(await first).toBeNull();
        rt.dispose();
        continue;
      }
      // The provider now lists the account: this one brings no reading of its own.
      listed = true;
      const third = start();
      await asked(3);
      gate.resolve();
      for (const said of await Promise.all([second, third, first]))
        expect(said).toContain("is at its limit");
      expect(reads).toBe(1);
      const booked = transaction(rt.store.root, (j) => Object.values(j.book));
      expect(booked.map((b) => b.until > Date.now())).toEqual([true]);
      rt.dispose();
    }
  });

  /** A case message in BB's queue with no reading kept; `ask` is BB's dispatch check. */
  async function queuedDispatch() {
    const w = await caseWorld();
    w.add("thr_root");
    w.on.send = "silent";
    await w.save(["thr_root"]);
    await w.drive();
    const q = {
      reads: 0,
      list: async (): Promise<unknown> => null,
      read: async (): Promise<unknown> => null,
    };
    const plugins = w.rt.sdk.plugins;
    const callRpc = plugins.callRpc.bind(plugins);
    plugins.callRpc = (async (a: Parameters<typeof callRpc>[0]) => {
      const raw = await callRpc(a);
      if (a.method.endsWith("listResources")) await q.list();
      else {
        q.reads++;
        await q.read();
      }
      return raw;
    }) as typeof callRpc;
    w.journal((j) => {
      j.cache = {};
      j.refresh = {};
    });
    const ask = async () =>
      (
        await caseDispatch(w.rt, {
          originPluginId: "agents",
          queuedMessages: [{ originPluginId: "agents" }],
          input: { text: w.sends[0]!.text, blocks: [] },
          attempt: "start-turn",
          thread: { ...w.threads.get("thr_root")! },
          environment: null,
          requestedExecution: { permissionMode: "auto", providerId: "first", model: "one" },
        } as never)
      )?.action ?? "proceed";
    w.rt.settings.fallbackChain = "first/one";
    const start = (model: string) =>
      w.rt.avoidBookedModel({
        provider: "first",
        model,
        hostId: "host_1",
        where: { mode: "scratch" },
      } as Task);
    return { w, q, ask, start };
  }

  test("a queued dispatch never waits for a worker start's read", async () => {
    for (const models of [["one"], ["one", "one"], ["one", "two", "three"]])
      for (const paused of [false, true]) {
        const { w, q, ask, start } = await queuedDispatch();
        const gate = Promise.withResolvers<void>();
        q.read = () => gate.promise;
        const starts = models.map(start);
        while (!q.reads) await Bun.sleep(1);
        await Bun.sleep(3);
        if (paused) w.routine.paused = { by: "user" } as never;
        // The gate is still closed: a check that waited for the read would never answer.
        expect(await ask()).toBe("wait");
        expect(q.reads).toBe(1);
        gate.resolve();
        await Promise.all(starts);
        expect(await ask()).toBe(paused ? "wait" : "proceed");
        w.rt.dispose();
      }
  });

  test("a dispatch behind a slow but healthy provider passes, also when a start joins its read", async () => {
    const { w, q, ask, start } = await queuedDispatch();
    // A hundred times faster: 4.4 s for the account and 4.4 s for its usage.
    const real = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms = 0) =>
      real(fn, ms >= 1000 ? ms / 100 : ms)) as typeof setTimeout;
    try {
      const slow = () => new Promise<void>((resolve) => setTimeout(resolve, 4400));
      q.list = slow;
      q.read = slow;
      const [said] = await Promise.all([ask(), start("one")]);
      expect(said).toBe("proceed");
    } finally {
      globalThis.setTimeout = real;
    }
    w.rt.dispose();
  });

  /** A new process that has loaded only what `code` imports. */
  const fresh = (code: string) => {
    const root = mkdtempSync(join(tmpdir(), "agents-state-"));
    const cwd = join(import.meta.dir, "..");
    const run = Bun.spawnSync([process.execPath, "-e", code, root], { cwd });
    const said = `${run.stdout}${run.stderr}`;
    const files = readdirSync(root);
    rmSync(root, { recursive: true });
    return { said, files };
  };

  test("AGT-606: a quota read after the plugin's load finds the state file", () => {
    const { said, files } = fresh(`
      await import("./server.ts");
      const { observe } = await import("./lib/quota.ts");
      const resetsAt = new Date(Date.now() + 3600000).toISOString();
      const usage = { status: "ok", windows: [{ id: "week", usedPercent: 5, resetsAt }] };
      const callRpc = async () => ({ accountKey: "k", observedAt: Date.now(), usage });
      const rt = { store: { root: process.argv.at(-1) }, sdk: { plugins: { callRpc } } };
      const res = { pluginId: "p", resourceId: "r", provider: "p", account: "a", key: "k" };
      const read = await observe(rt, res, "m");
      console.log("blocked:", read.q.blocked);
      process.exit(0);
    `);
    expect(said).toBe("blocked: false\n");
    expect(files).toEqual([basename(caseFile("/"))]);
  });

  test("AGT-606: with no registered location the state file fails and opens nothing", () => {
    const { said, files } = fresh(`
      const { transaction } = await import("./lib/stateDb.ts");
      transaction(process.argv.at(-1), () => console.log("opened"));
    `);
    expect(said).toContain("The state file has no registered location");
    expect(said).not.toContain("opened");
    expect(files).toEqual([]);
  });

  test("AGT-606: a delivery and a worker's quota update on one file keep each other's changes", async () => {
    const w = await caseWorld();
    w.add("thr_root");
    w.on.send = "silent";
    const db = new Database(caseFile(w.root));
    const raw = () => {
      const rows = db.query("SELECT id, body FROM journal").all() as { id: number; body: string }[];
      expect(rows.map((r) => r.id)).toEqual([1]);
      return JSON.parse(rows[0]!.body);
    };
    const rest = (body: object) => ({ ...body, book: 0, cache: 0, refresh: 0 });
    const res = (await resource(w.rt, "host_1", "first"))!;

    // The worker's update makes the file; the delivery finds every field it needs in it.
    expect(await observe(w.rt, res, "one", true)).toMatchObject({ q: { blocked: false } });
    expect(rest(raw())).toEqual(rest({ cases: {}, claims: {}, roots: {} }));
    await w.save(["thr_root"]);
    w.journal((j) => {
      j.auth = { other: 5 };
      j.claims.other = "claim";
      Object.assign(j, { later: { version: ["field"] } });
    });
    await w.drive();
    const sent = raw();
    expect(sent.claims).toEqual({ other: "claim", [res.account]: w.state().flight!.key });
    expect(sent.cache[keyFor(res.account, "one")]).toBeDefined();

    // A limit booked for the worker, with a delivery's commit while the usage is read.
    const plugins = w.rt.sdk.plugins;
    const callRpc = plugins.callRpc.bind(plugins);
    plugins.callRpc = (async (a: Parameters<typeof callRpc>[0]) => {
      w.journal((j) => {
        j.claims.during = "read";
      });
      return callRpc(a);
    }) as typeof callRpc;
    w.on.blocked = "first";
    expect(await observe(w.rt, res, "two", true)).toMatchObject({ q: { blocked: true } });
    plugins.callRpc = callRpc;
    const booked = raw();
    sent.claims.during = "read";
    expect(rest(booked)).toEqual(rest(sent));
    expect(booked.book[res.account].until).toBeGreaterThan(Date.now());

    // The delivery ends: its own claim goes, the worker's limit and readings stay.
    const message = { type: "text", text: w.sends[0]!.text };
    w.turn("thr_root", [message]);
    await w.drive();
    const done = raw();
    expect(w.state().done).toHaveLength(1);
    expect(done.claims).toEqual({ other: "claim", during: "read" });
    expect(done).toMatchObject({
      auth: { other: 5 },
      later: { version: ["field"] },
      book: booked.book,
      cache: booked.cache,
    });
    db.close();
    w.rt.dispose();
  });
});
