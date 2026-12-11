// AGT-518 (D-107): a newer run of a routine replaces earlier runs still waiting on the user.
// The incident: three runs of a browser routine waited on one captcha; one give-back on the
// last woke all three. Here the Agents half: the replaced runs close (not failed), their
// question settles, the VM plugin is told to drop their wait (owner_cancel_wait), and nothing
// wakes them again. The VM half (one give-back wakes only the current waiter) is
// bb-plugin-vm lib/waiters.test.ts.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { fakeRuntime, startTurn, testSettings } from "./fakes.ts";
import { newClientKey } from "./ids.ts";
import {
  fireRoutine,
  ROUTINE_QUESTION_MS,
  saveRoutine,
  settleRun,
  sweepRoutines,
} from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import type { Task, TaskEntry, UserEntry } from "./types.ts";

const NOW = Date.parse("2026-12-10T08:00:00Z");
const HOUR = 60 * 60 * 1000;

type Row = { seq: number; type: string; scope: unknown; data: unknown };

async function setup(opts: { failPlaceAt?: number } = {}) {
  const spawned: string[] = [];
  const stopped: string[] = [];
  const rpc: Array<{ method: string; input: Record<string, string> | null }> = [];
  const rows = new Map<string, Row[]>();
  let ensures = 0;
  const f = await fakeRuntime(
    {
      spawn: async () => {
        spawned.push(`thr_w${spawned.length + 1}`);
        return { id: `thr_w${spawned.length}` };
      },
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        environmentId: null,
        projectId: "proj_personal",
        status: "idle",
      }),
      archive: async () => ({}),
      stop: async ({ threadId }: { threadId: string }) => {
        stopped.push(threadId);
        return {};
      },
      events: {
        list: async ({ threadId }: { threadId: string }) => rows.get(threadId) ?? [],
      },
    },
    {
      providers: {
        list: async () => [],
        models: async () => ({
          models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
        }),
      },
      plugins: {
        callRpc: async ({
          method,
          pluginId,
          input,
        }: {
          method: string;
          pluginId?: string;
          input: Record<string, string> | null;
        }) => {
          if (pluginId === "push-notifications") return { ok: true };
          rpc.push({ method, input });
          if (method === "integration_info") return { api: 1, configured: true, reachable: true };
          if (method === "owner_ensure_place") {
            ensures++;
            if (opts.failPlaceAt === ensures) throw new Error("vm down");
            return {
              place: "agent-s",
              created: false,
              screenPath: "/vm/screen/agent-s",
              secrets: true,
            };
          }
          if (method === "owner_cancel_wait") return { cancelled: true };
          return { place: "agent-s" };
        },
      },
    },
  );
  f.rt.settings = { ...testSettings, maxWorkers: 2 };
  f.rt.onRoutineSettled = (slug, task) => settleRun(f.rt, slug, task);
  const e = (await f.rt.store.append("s", {
    kind: "user",
    text: "проверяй очередь на паспорт",
    clientKey: newClientKey(),
    sender: { kind: "user" },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: null,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  })) as UserEntry;
  startTurn(f.rt.store.require("s").agent.frontDesk, e.id);
  const cancels = () =>
    rpc.filter((c) => c.method === "owner_cancel_wait").map((c) => c.input?.threadId ?? null);
  return { ...f, spawned, stopped, rpc, rows, cancels };
}

const queue = {
  title: "Passport queue",
  label: "twice a day",
  when: { type: "cron" as const, cron: "0 8,20 * * *" },
  brief: "Check the appointment page and report free slots.",
  computer: true,
};

/** A run that reaches the captcha: the worker asked for the browser and ended with a question. */
async function runToCaptcha(rt: Runtime, id: string, now: number, cause: "manual" | "schedule") {
  setSystemTime(new Date(now));
  const out = await fireRoutine(rt, "s", id, {
    cause,
    scheduledFor: cause === "schedule" ? now : null,
    now,
  });
  if (out.status !== "started") return { out, task: null };
  const task = rt.store.require("s").tasks.tasks.at(-1) as Task;
  await (
    rt as unknown as { onWorkerOutcome: (s: string, t: Task, o: unknown) => Promise<void> }
  ).onWorkerOutcome("s", task, {
    turnId: `turn_${task.ref}`,
    status: "completed",
    text: "STATUS: question\nКапча на странице записи. [open the live view](/vm/screen/agent-s)",
    error: null,
    seq: 5,
    ranMs: 1000,
  });
  return { out, task };
}

function questionEntry(rt: Runtime, ref: string): TaskEntry | undefined {
  return rt.store
    .view("s")
    .find((e): e is TaskEntry => e.kind === "task" && e.task === ref && e.event === "needs_you");
}

function runOf(rt: Runtime, task: Task) {
  return rt.store.require("s").routines.runs.find((x) => x.id === task.routine?.run);
}

/** A finished turn in the worker's thread, as BB lists it (a give-back woke the model). */
function turnIn(rows: Map<string, Row[]>, threadId: string, text: string) {
  const list = rows.get(threadId) ?? [];
  const s = 100 + list.length;
  const id = `turn_late_${s}`;
  list.push(
    { seq: s + 1, type: "turn/started", scope: { kind: "turn", turnId: id }, data: {} },
    {
      seq: s + 2,
      type: "item/completed",
      scope: { kind: "turn", turnId: id },
      data: { item: { type: "agentMessage", text } },
    },
    {
      seq: s + 3,
      type: "turn/completed",
      scope: { kind: "turn", turnId: id },
      data: { status: "completed" },
    },
  );
  rows.set(threadId, list);
}

describe("AGT-518: a newer routine run replaces the runs still waiting", () => {
  beforeEach(() => setSystemTime(new Date(NOW)));
  afterEach(() => setSystemTime());

  test("the incident: three runs at one captcha; only the last stays and is woken", async () => {
    const { rt, cancels, stopped, rows } = await setup();
    const saved = await saveRoutine(rt, "s", queue, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const r = () => rt.store.require("s").routines.routines[0];

    const { task: t1 } = await runToCaptcha(rt, saved.id, NOW, "manual");
    if (!t1) throw new Error("run 1");
    expect(t1.state).toBe("needs_you");
    const q1 = questionEntry(rt, t1.ref);
    expect(q1?.settled).toBeUndefined();

    const { task: t2 } = await runToCaptcha(rt, saved.id, NOW + 12 * HOUR, "manual");
    if (!t2) throw new Error("run 2");
    // Run 1 is closed as replaced: not a failure, its question settled, its wait dropped.
    expect(t1.state).toBe("closed");
    expect(t1.supersededBy).toBe(t2.ref);
    expect(runOf(rt, t1)).toMatchObject({ status: "skipped", note: "superseded by a newer run" });
    expect(r()?.failures).toBe(0);
    expect(r()?.paused).toBeNull();
    expect(questionEntry(rt, t1.ref)?.settled?.how).toBe("closed");
    expect(cancels()).toEqual([t1.threadId]);

    const { task: t3 } = await runToCaptcha(rt, saved.id, NOW + 28 * HOUR, "manual");
    if (!t3) throw new Error("run 3");
    expect(t2.state).toBe("closed");
    expect(t2.supersededBy).toBe(t3.ref);
    expect(runOf(rt, t2)?.status).toBe("skipped");
    expect(r()?.failures).toBe(0);
    expect(cancels()).toEqual([t1.threadId, t2.threadId]);
    expect(t3.state).toBe("needs_you");
    expect(questionEntry(rt, t3.ref)?.settled).toBeUndefined();

    // The give-back reaches only run 3 (VM half); an older VM that still wakes run 1 and
    // run 2 gets their turns stopped, and nothing of theirs is published.
    const before = rt.store.view("s").length;
    const rev1 = t1.revision;
    const rev2 = t2.revision;
    for (const t of [t1, t2]) {
      rt.onThreadActive({ id: t.threadId } as never);
      turnIn(rows, t.threadId as string, "STATUS: done\nСвободных слотов нет.");
      await rt.store.run("s", () => rt.processThread("s", t.threadId as string));
    }
    await rt.store.run("s", async () => {});
    expect(t1.state).toBe("closed");
    expect(t2.state).toBe("closed");
    expect(t1.revision).toBe(rev1);
    expect(t2.revision).toBe(rev2);
    expect(t1.result?.text ?? "").not.toContain("Свободных слотов нет");
    expect(stopped).toEqual(expect.arrayContaining([t1.threadId, t2.threadId]));
    const added = rt.store.view("s").slice(before);
    expect(
      added.filter((e) => e.kind === "task" && (e.task === t1.ref || e.task === t2.ref)),
    ).toEqual([]);

    // Run 3 goes on as before: its answer in the thread starts its next turn.
    rt.onThreadActive({ id: t3.threadId } as never);
    await rt.store.run("s", async () => {});
    expect(t3.state).toBe("running");
  });

  test("a scheduled run refused while the question waits closes nothing", async () => {
    const { rt, cancels } = await setup();
    const saved = await saveRoutine(rt, "s", queue, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const { task: t1 } = await runToCaptcha(rt, saved.id, NOW, "manual");
    if (!t1) throw new Error("run 1");
    const { out } = await runToCaptcha(rt, saved.id, NOW + 12 * HOUR, "schedule");
    expect(out.code).toBe("waiting");
    expect(t1.state).toBe("needs_you");
    expect(t1.supersededBy).toBeUndefined();
    expect(cancels()).toEqual([]);
  });

  test("a run that could not start closes nothing", async () => {
    const { rt, cancels } = await setup({ failPlaceAt: 2 });
    const saved = await saveRoutine(rt, "s", queue, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const { task: t1 } = await runToCaptcha(rt, saved.id, NOW, "manual");
    if (!t1) throw new Error("run 1");
    const { out } = await runToCaptcha(rt, saved.id, NOW + 12 * HOUR, "manual");
    expect(out.code).toBe("start-failed");
    expect(t1.state).toBe("needs_you");
    expect(cancels()).toEqual([]);
  });

  test("another routine's waiting run and the user's own waiting work are left alone", async () => {
    const { rt, cancels } = await setup();
    const a = await saveRoutine(rt, "s", queue, NOW);
    const b = await saveRoutine(rt, "s", { ...queue, title: "School portal" }, NOW);
    if (!("id" in a) || !("id" in b)) throw new Error("expected saves");
    const { task: other } = await runToCaptcha(rt, b.id, NOW, "manual");
    if (!other) throw new Error("other routine run");
    // The user's own browser work, waiting on a captcha too.
    const own: Task = {
      ...other,
      ref: "tsk_user_own",
      threadId: "thr_user_own",
      routine: undefined,
      title: "Book the passport slot",
    } as Task;
    delete (own as { routine?: unknown }).routine;
    rt.store.require("s").tasks.tasks.push(own);
    // Another routine's question holds the browser for 2 h: run A later.
    const { task: t1 } = await runToCaptcha(rt, a.id, NOW + 3 * HOUR, "manual");
    if (!t1) throw new Error("run A1");
    const { task: t2 } = await runToCaptcha(rt, a.id, NOW + 15 * HOUR, "manual");
    if (!t2) throw new Error("run A2");
    expect(t1.state).toBe("closed");
    expect(other.state).toBe("needs_you");
    expect(own.state).toBe("needs_you");
    expect(cancels()).toEqual([t1.threadId]);
  });

  test("a question unanswered for 24 h closes the run and drops its browser wait", async () => {
    const { rt, cancels } = await setup();
    const saved = await saveRoutine(rt, "s", queue, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const { task: t1 } = await runToCaptcha(rt, saved.id, NOW, "manual");
    if (!t1) throw new Error("run 1");
    const expiredAt = NOW + ROUTINE_QUESTION_MS + 60_000;
    setSystemTime(new Date(expiredAt));
    await sweepRoutines(rt, expiredAt);
    expect(t1.state).toBe("closed");
    expect(runOf(rt, t1)?.status).toBe("failed");
    expect(rt.store.require("s").routines.routines[0]?.failures).toBe(1);
    // Its question card no longer waits (settled when the run expired).
    expect(questionEntry(rt, t1.ref)?.settled).toBeDefined();
    expect(cancels()).toEqual([t1.threadId]);
    // A late give-back or answer does not wake it.
    rt.onThreadActive({ id: t1.threadId } as never);
    await rt.store.run("s", async () => {});
    expect(t1.state).toBe("closed");
  });

  test("dismissing a run's mark drops its browser wait; closing the work does too", async () => {
    const { rt, cancels } = await setup();
    const saved = await saveRoutine(rt, "s", queue, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const { task: t1 } = await runToCaptcha(rt, saved.id, NOW, "manual");
    if (!t1) throw new Error("run 1");
    const { dismissNeeds, closeTask } = await import("./tasks.ts");
    await rt.store.run("s", () => dismissNeeds(rt, "s", t1.ref));
    expect(cancels()).toEqual([t1.threadId]);
    await rt.store.run("s", () => closeTask(rt, "s", t1.ref));
    expect(cancels()).toEqual([t1.threadId, t1.threadId]);
  });
});
