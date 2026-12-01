// B-146/B-147 in the runtime: W1 ending (live and reconcile), the limit
// fallback on the same thread and on a new one, W3 nudge, W4 stop+continue,
// the caps, a transient error waiting for provider-retry.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import type { Runtime } from "./runtime.ts";
import type { TurnOutcome } from "./turns.ts";
import type { ChatEntry, Task } from "./types.ts";
import { STALL_MS } from "./watchdog.ts";

const CATALOG: Record<string, string[]> = {
  "claude-code": ["claude-opus-5-5", "claude-fable-5-2"],
  codex: ["gpt-6.2-sol"],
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
  opts: { queued?: Array<{ id: string }>; newest?: number; getFails?: number } = {},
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
      providers,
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
  return { rt, store, task, calls };
}

type Outcome = (slug: string, task: Task, o: TurnOutcome) => Promise<void>;
const outcome = (rt: Runtime, task: Task, o: Partial<TurnOutcome>) =>
  (rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.call(rt, "s", task, {
    turnId: "u1",
    status: "failed",
    text: "",
    error: null,
    seq: 5,
    ...o,
  });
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
  const { rt, task, calls } = await setup({ status: "idle" }, { queued: [{ id: "q_retry" }] });
  task.model = "claude-fable-5-2";
  task.modelLabel = "Fable 5.2";
  await outcome(rt, task, {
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

test("no chain left and no queued retry: today's end with the limit wake", async () => {
  const { rt, task } = await setup({ status: "idle" });
  rt.settings = { ...rt.settings, fallbackChain: "", fallbackChainFable: "" };
  let wakes = 0;
  rt.sendWake = async () => {
    wakes++;
  };
  await outcome(rt, task, { error: "You've hit your weekly limit", errorCategory: "rate-limit" });
  expect(task.state).toBe("failed");
  expect(wakes).toBe(1);
});

test("no chain left but provider-retry queued its retry: the work waits for the reset", async () => {
  const { rt, task } = await setup({ status: "idle" }, { queued: [{ id: "q1" }] });
  rt.settings = { ...rt.settings, fallbackChain: "", fallbackChainFable: "" };
  await outcome(rt, task, { error: "You've hit your weekly limit", errorCategory: "rate-limit" });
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
  await outcome(rt, task, { error: "You've hit your weekly limit", errorCategory: "rate-limit" });
  expect(task.state).toBe("failed");
});
