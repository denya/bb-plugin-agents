import { afterEach, expect, setSystemTime, test } from "bun:test";
import { fakeRuntime, userTurn } from "./fakes.ts";
import { houseRead } from "./ops.ts";
import type { Runtime } from "./runtime.ts";
import { closeTask, retryTask, startTask } from "./tasks.ts";
import type { Task } from "./types.ts";

const tick = 10 * 60_000;
const now = Date.parse("2026-12-01T10:00:00Z");
const at = (delta: number) => setSystemTime(new Date(now + delta));
const live: Runtime[] = [];
afterEach(() => {
  for (const rt of live.splice(0)) rt.dispose();
  setSystemTime();
});

async function refused(status: number, options: { unread?: boolean; reset?: number | null } = {}) {
  at(0);
  const calls: unknown[] = [];
  const sends: string[] = [];
  let ticket: string | undefined;
  const history = { found: false };
  const quota = { free: true, account: "account", reset: options.reset };
  const { rt, store } = await fakeRuntime(
    {
      list: async () => {
        if (options.unread) throw new Error("offline");
        return history.found ? [{ id: "thr_late" }] : [];
      },
      experimental_listPluginMetadata: async () => ({
        threads: [{ threadId: "thr_late", metadata: { ticket } }],
      }),
      spawn: async ({
        input,
        pluginMetadata,
      }: {
        input: unknown;
        pluginMetadata: { ticket: string };
      }) => {
        ticket = pluginMetadata.ticket;
        calls.push(input);
        if (calls.length === 1) {
          quota.free = status !== 429;
          throw Object.assign(new Error("refused"), {
            status,
          });
        }
        return { id: "thr_new" };
      },
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: threadId === "thr_new" ? "active" : "idle",
        archivedAt: null,
        deletedAt: null,
        environmentId: null,
        projectId: "proj_personal",
        queuedMessageCount: 0,
      }),
      interactions: { list: async () => [] },
      queuedMessages: { list: async () => [] },
      send: async () => sends.push("send"),
      retry: async () => sends.push("retry"),
    },
    {
      providers: {
        list: async () => [],
        models: async () => ({
          models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
          modelLoadError: null,
        }),
      },
      ...(status === 429
        ? {
            plugins: {
              experimental_discoverRpc: async () => [{ pluginId: "claude-code" }],
              callRpc: async ({ method }: { method: string }) =>
                method.endsWith("listResources")
                  ? {
                      resources: [
                        {
                          id: "r",
                          providerId: "claude-code",
                          accountKey: quota.account,
                          scope: { hostId: "host_1", kind: "host" },
                        },
                      ],
                    }
                  : {
                      accountKey: quota.account,
                      observedAt: Date.now(),
                      usage: {
                        status: "ok",
                        windows: ["short", "long"].map((id) => ({
                          id,
                          usedPercent: quota.free ? 10 : 100,
                          resetsAt: quota.free
                            ? new Date(Date.now() + tick).toISOString()
                            : quota.reset == null
                              ? null
                              : new Date(now + (id === "short" ? tick : quota.reset)).toISOString(),
                        })),
                      },
                    },
            },
          }
        : {}),
    },
  );
  live.push(rt);
  await userTurn(store, "s", "Keep both lines.\nUse the second one first.");
  await expect(
    startTask(rt, "s", {
      title: "Read",
      kind: "text",
      brief: "Return both.",
      where: { mode: "scratch" },
    }),
  ).rejects.toThrow("could not start");
  const task = store.require("s").tasks.tasks[0]!;
  expect(task.state).toBe("failed");
  expect(calls).toHaveLength(1);
  store.require("s").agent.frontDesk.turnEntryId = null;
  await store.saveAgent("s");
  return { rt, calls, sends, quota, task, history };
}

const pass = (rt: Runtime) => rt.store.run("s", () => rt.reconcile("s", false));

test("[S1] keep permanent, timed out, uncertain and unverified refusals stay failed", async () => {
  for (const status of [400, 408, 503, 409]) {
    const w = await refused(status, { unread: status === 409 });
    const before = (await houseRead(w.rt)).late;
    expect(before).toMatchObject([{ status: "failed", text: "could not start: refused" }]);
    at(2 * tick);
    await pass(w.rt);
    expect((await houseRead(w.rt)).late).toEqual(before);
    expect(w.calls).toHaveLength(1);
    expect(w.sends).toEqual([]);
  }
});

test("[S1] keep a legacy failure with no refusal receipt is never restarted from its wording", async () => {
  let attempts = 0;
  const { rt, store } = await fakeRuntime({
    list: async () => [],
    spawn: async () => {
      attempts++;
      return { id: "thr_new" };
    },
    interactions: { list: async () => [] },
    queuedMessages: { list: async () => [] },
  });
  live.push(rt);
  const ts = new Date(Date.now() - 2 * tick).toISOString();
  store.require("s").tasks.tasks.push({
    ref: "t_old",
    title: "Read",
    kind: "text",
    where: { mode: "scratch" },
    state: "failed",
    revision: 1,
    threadId: null,
    provider: "claude-code",
    model: "w",
    modelLabel: "W",
    createdAt: ts,
    startedAt: ts,
    finishedAt: ts,
    brief: "Read both.",
    result: { status: "failed", text: "could not start: 409, 429, rate-limit", turnId: null },
  } as Task);
  await pass(rt);
  expect(attempts).toBe(0);
  expect((await houseRead(rt)).late).toMatchObject([
    { status: "failed", text: "could not start: 409, 429, rate-limit" },
  ]);
});

test("[S1] keep a routed failure is never replayed even with evidence of a refused start", async () => {
  const w = await refused(409);
  w.task.route = { threadId: "thr_other", title: "Other", held: false } as Task["route"];
  at(tick);
  await pass(w.rt);
  expect((await houseRead(w.rt)).late).toMatchObject([{ routed: true, status: "failed" }]);
  expect(w.calls).toHaveLength(1);
  expect(w.sends).toEqual([]);
});

test("[S1] keep a thread found by the original ticket on the next pass rules out another spawn", async () => {
  const w = await refused(409);
  w.history.found = true;
  at(tick);
  await pass(w.rt);
  expect(w.calls).toHaveLength(1);
  expect(w.sends).toEqual([]);
});

test("[S1] keep Close or a manual Retry takes precedence over a delayed start", async () => {
  for (const manual of [false, true]) {
    const w = await refused(409);
    if (manual) await retryTask(w.rt, "s", w.task.ref);
    else await closeTask(w.rt, "s", w.task.ref);
    at(tick);
    await pass(w.rt);
    expect(w.calls).toHaveLength(manual ? 2 : 1);
    expect(w.sends).toEqual([]);
    expect((await houseRead(w.rt)).late).toEqual([]);
  }
});

test("[S2] keep no guessed reset, still blocked or different account cannot release a denied start", async () => {
  for (const reason of ["missing", "blocked", "changed"]) {
    const w = await refused(429, { reset: reason === "missing" ? null : 2 * tick });
    w.quota.free = reason !== "blocked";
    if (reason === "changed") w.quota.account = "other";
    if (reason === "blocked") w.quota.reset = 5 * tick;
    at(3 * tick);
    await pass(w.rt);
    expect((await houseRead(w.rt)).late).toMatchObject([{ status: "failed" }]);
    expect(w.calls).toHaveLength(1);
    expect(w.sends).toEqual([]);
  }
});
