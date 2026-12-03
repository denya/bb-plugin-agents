// AGT-330 (D-026): browser work on an existing matter keeps or gets the agent's
// VM browser: a successor thread binds it, and a follow-up can add it.
import { expect, test } from "bun:test";
import { fakeRuntime, startTurn, waitFor } from "./fakes.ts";
import { startTask, tellTask } from "./tasks.ts";
import type { Task } from "./types.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
let n = 0;
async function userTurn(rt: Rt, text = "дальше по делу") {
  n += 1;
  const entry = await rt.store.append("s", {
    kind: "user",
    text,
    clientKey: `ck_${String(n).padStart(16, "c")}`,
    sender: { kind: "user" },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: n,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  });
  if (!entry) throw new Error("append failed");
  startTurn(rt.store.require("s").agent.frontDesk, entry.id);
}

async function world(vm: boolean) {
  const calls: Array<{ method: string; input: Record<string, unknown> | null }> = [];
  const spawned: Array<{ input: Array<{ text?: string }> }> = [];
  const sends: Array<{ threadId: string; input: Array<{ text?: string }> }> = [];
  const { rt } = await fakeRuntime(
    {
      spawn: async (a: { input: Array<{ text?: string }> }) => {
        spawned.push(a);
        return { id: `thr_w${spawned.length}` };
      },
      send: async (a: (typeof sends)[number]) => sends.push(a),
      update: async () => ({}),
      archive: async () => ({}),
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        environmentId: null,
        projectId: "proj_personal",
        status: "idle",
      }),
      context: async () => ({ usage: { usedTokens: 1_000 } }),
    },
    {
      providers: {
        list: async () => [],
        models: async () => ({
          models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
          modelLoadError: null,
        }),
      },
      plugins: {
        callRpc: async ({ method, input }: { method: string; input: Record<string, unknown> }) => {
          calls.push({ method, input });
          if (!vm) throw new Error("no such plugin");
          if (method === "integration_info") return { api: 1, configured: true, reachable: true };
          if (method === "owner_ensure_place")
            return { place: "agent-s", created: false, screenPath: "/vm/screen/agent-s" };
          return { place: "agent-s" };
        },
      },
    },
  );
  rt.settings = { ...rt.settings, maxWorkers: 2 };
  return { rt, calls, spawned, sends, rec: rt.store.require("s") };
}

const start = (title: string, extra: Record<string, unknown> = {}) => ({
  title,
  brief: `Do ${title}.`,
  kind: "text" as const,
  where: { mode: "scratch" as const },
  matter: "Family trip",
  ...extra,
});

/** A matter whose first use ran and finished in thr_w1. */
async function finishedMatter(w: Awaited<ReturnType<typeof world>>, computer: boolean) {
  await userTurn(w.rt);
  const first = await startTask(w.rt, "s", start("Trip plan", computer ? { computer: true } : {}));
  const task = w.rec.tasks.tasks.find((t) => t.ref === first.ref) as Task;
  await waitFor(() => task.threadId === "thr_w1");
  Object.assign(task, { state: "done", finishedAt: new Date().toISOString() });
  w.calls.length = 0;
  await userTurn(w.rt, "проверь цены на Booking");
  return task;
}

test("AGT-330 A (AGT-339, D-032): a matter started without computer, a use with computer → same thread, place bound", async () => {
  const w = await world(true);
  const task = await finishedMatter(w, false);
  expect(task.computer).toBeUndefined();
  const out = await startTask(w.rt, "s", start("Booking prices", { computer: true }));
  expect(out.ref).toBe(task.ref);
  expect(task.threadId).toBe("thr_w1");
  expect(w.spawned).toHaveLength(1);
  expect(task.computer).toEqual({ place: "agent-s" });
  expect(task.matter?.prev).toBeUndefined();
  expect(w.calls.find((c) => c.method === "owner_bind_thread")?.input).toMatchObject({
    key: "s",
    threadId: "thr_w1",
  });
  expect(w.sends.at(-1)?.input[0]?.text).toContain("Browser: you have this agent's own place");
});

test("AGT-330 B: the same with no VM plugin → plain refusal, no successor, record unchanged", async () => {
  const w = await world(false);
  const task = await finishedMatter(w, false);
  const before = JSON.stringify(task);
  await expect(startTask(w.rt, "s", start("Booking prices", { computer: true }))).rejects.toThrow(
    /^Cannot start browser work: /,
  );
  expect(JSON.stringify(task)).toBe(before);
  expect(w.spawned).toHaveLength(1);
});

test("AGT-330 C (AGT-339, D-032): a browser matter used without computer → same thread, the place let go, no bind", async () => {
  const w = await world(true);
  const task = await finishedMatter(w, true);
  expect(task.computer).toEqual({ place: "agent-s" });
  await startTask(w.rt, "s", start("Write the summary"));
  expect(task.threadId).toBe("thr_w1");
  expect(w.spawned).toHaveLength(1);
  expect(task.computer).toBeUndefined();
  expect(w.sends.at(-1)?.input[0]?.text).toContain("This use does not need the browser");
  expect(w.calls.map((c) => c.method)).not.toContain("owner_bind_thread");
  expect(w.calls.map((c) => c.method)).not.toContain("owner_prebind");
});

test("AGT-330 D: a tell with computer on an idle worker binds its thread and sends the browser lines", async () => {
  const w = await world(true);
  const task = await finishedMatter(w, false);
  await tellTask(w.rt, "s", {
    ref: task.ref,
    message: "Check Booking prices.",
    mode: "queue",
    computer: true,
  });
  expect(task.computer).toEqual({ place: "agent-s" });
  expect(task.threadId).toBe("thr_w1");
  // A matter thread has no parent: owner_bind_thread goes without one.
  expect(w.calls.find((c) => c.method === "owner_bind_thread")?.input).toEqual({
    key: "s",
    threadId: "thr_w1",
  });
  const text = w.sends.at(-1)?.input[0]?.text ?? "";
  expect(text).toContain("Browser: you have this agent's own place");
  expect(text).toContain("bb vm browser");
  // Told again with computer: nothing more to bind.
  w.calls.length = 0;
  task.state = "done";
  await userTurn(w.rt, "и ещё раз");
  await tellTask(w.rt, "s", {
    ref: task.ref,
    message: "Once more.",
    mode: "queue",
    computer: true,
  });
  expect(w.calls.map((c) => c.method)).not.toContain("owner_bind_thread");
});

test("AGT-330 D': a queued tell with computer goes into the brief; the spawn binds it", async () => {
  const w = await world(true);
  w.rt.settings = { ...w.rt.settings, maxWorkers: 0 };
  // AGT-308: only work not started by the user waits at the limit (a wake here).
  const first = await startTask(w.rt, "s", start("Trip plan"));
  const task = w.rec.tasks.tasks.find((t) => t.ref === first.ref) as Task;
  expect(task.state).toBe("queued");
  await userTurn(w.rt);
  await tellTask(w.rt, "s", {
    ref: task.ref,
    message: "Use the site.",
    mode: "queue",
    computer: true,
  });
  expect(task.computer).toEqual({ place: "agent-s" });
  expect(task.brief).toContain("Browser: you have this agent's own place");
  expect(task.brief).not.toContain("next session");
  expect(w.calls.map((c) => c.method)).not.toContain("owner_bind_thread");
});

test("AGT-330 E: a tell with computer while another task holds the browser → busy refusal, no bind", async () => {
  const w = await world(true);
  const task = await finishedMatter(w, false);
  const other = w.rec.tasks.tasks.find((t) => t.ref !== task.ref);
  expect(other).toBeUndefined();
  w.rec.tasks.tasks.push({
    ...task,
    ref: "t_busy0001",
    title: "Portal login",
    state: "running",
    threadId: "thr_busy",
    computer: { place: "agent-s" },
    matter: undefined,
  } as Task);
  await expect(
    tellTask(w.rt, "s", { ref: task.ref, message: "Check prices.", mode: "queue", computer: true }),
  ).rejects.toThrow(/The agent's browser is busy with «Portal login»/);
  expect(task.computer).toBeUndefined();
  expect(w.calls.map((c) => c.method)).not.toContain("owner_bind_thread");
});

test("AGT-339: a browser matter used without the browser while another task holds it still goes on", async () => {
  const w = await world(true);
  const task = await finishedMatter(w, true);
  w.rec.tasks.tasks.push({
    ...task,
    ref: "t_busy0001",
    title: "Portal login",
    state: "running",
    threadId: "thr_busy",
    matter: undefined,
  } as Task);
  await startTask(w.rt, "s", start("Write the summary"));
  expect(task.threadId).toBe("thr_w1");
  expect(task.computer).toBeUndefined();
  expect(w.sends.at(-1)?.threadId).toBe("thr_w1");
});
