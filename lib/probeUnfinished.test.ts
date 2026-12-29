// AGT-569 (count-only): read-only unfinished event count on failed probe cards
// while the probe's pending still belongs to the run, with zero settlement changes.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeRuntime, startTurn, testSettings } from "./fakes.ts";
import { newClientKey } from "./ids.ts";
import {
  BUYER_A as A,
  fastSql,
  fixtureClassifier,
  fixtureTrigger,
  waDb,
} from "./probe-fixtures.ts";
import {
  loadProbes,
  probeIO,
  probeRunSettled,
  setProbeApproval,
  startedOnEvents,
  sweepProbes,
} from "./probes.ts";
import { MINUTE } from "./routine-time.ts";
import { fireRoutine, saveRoutine, settleRun } from "./routines.ts";
import { recordNone } from "./send.ts";
import { stopTask, tellTask } from "./tasks.ts";
import type { Task, TaskEntry, UserEntry } from "./types.ts";

const T0 = Date.parse("2026-12-01T00:00:00Z");
const origSql = probeIO.sql;

beforeEach(() => {
  setSystemTime(new Date(T0));
  probeIO.sql = fastSql();
  probeIO.watch = false;
});
afterEach(() => {
  probeIO.sql = origSql;
  probeIO.watch = true;
  setSystemTime();
});

async function setup(opts: { sendSections?: Array<{ section: string }> } = {}) {
  const briefs: string[] = [];
  const warnings: string[] = [];
  const threadStatus = new Map<string, string>();
  const events = new Map<
    string,
    Array<{
      seq: number;
      type: string;
      scope?: Record<string, unknown>;
      data: Record<string, unknown>;
    }>
  >();
  const f = await fakeRuntime(
    {
      spawn: async (a: { input: Array<{ text?: string }> }) => {
        briefs.push(a.input[0]?.text ?? "");
        const id = `thr_w${briefs.length}`;
        threadStatus.set(id, "active");
        events.set(id, [
          { seq: 1, type: "client/turn/requested", data: { originPluginId: "agents" } },
        ]);
        return { id };
      },
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        environmentId: null,
        projectId: "proj_personal",
        status: threadStatus.get(threadId) ?? "idle",
        parentThreadId: null,
        queuedMessageCount: 0,
      }),
      events: {
        list: async ({ threadId, afterSeq }: { threadId: string; afterSeq?: string | number }) =>
          (events.get(threadId) ?? []).filter((r) => r.seq > Number(afterSeq ?? 0)),
      },
      archive: async () => ({}),
      list: async () => [],
      send: async () => ({ delivery: "sent" }),
      retry: async () => ({}),
      stop: async ({ threadId }: { threadId: string }) => {
        threadStatus.set(threadId, "idle");
        return {};
      },
      queuedMessages: {
        list: async () => [],
        delete: async () => ({}),
      },
    },
    {
      providers: {
        list: async () => [],
        models: async () => ({
          models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
        }),
      },
    },
  );
  const origWarn = f.rt.bb.log.warn;
  f.rt.bb.log.warn = (msg: string) => {
    warnings.push(msg);
    origWarn(msg);
  };
  const dir = await mkdtemp(join(tmpdir(), "probe-count-only-"));
  const wa = await waDb(join(dir, "wa"));
  f.rt.settings = { ...testSettings, maxWorkers: 4, whatsappMessagesDb: wa.path };
  fixtureClassifier(f.rt);
  f.rt.onRoutineSettled = async (slug, task) => {
    await settleRun(f.rt, slug, task);
    await probeRunSettled(f.rt, slug, task);
  };
  const e = (await f.rt.store.append("s", {
    kind: "user",
    text: "watch the sample chat",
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
  const out = await saveRoutine(
    f.rt,
    "s",
    {
      title: "Watch",
      label: "sample chat",
      when: { type: "hook" as const },
      brief: "Read new messages and summarize.",
      ...(opts.sendSections ? { sendSections: opts.sendSections } : {}),
      probe: { trigger: fixtureTrigger, sources: [{ kind: "wa-db", jids: [A] }], everyMinutes: 1 },
    },
    T0,
  );
  if (!("id" in out)) throw new Error("expected routine save");
  await setProbeApproval(f.rt, "s", out.id, true, "all", T0);
  startTurn(f.rt.store.require("s").agent.frontDesk, null);
  const p = (await loadProbes(f.rt, "s")).probes[0];
  if (!p) throw new Error("expected probe");
  p.settleSeconds = 0;
  p.ownerQuietMinutes = 0;
  return { ...f, wa, briefs, warnings, threadStatus, events, p, routineId: out.id };
}

function probeTask(w: Awaited<ReturnType<typeof setup>>): Task {
  const t = w.store.require("s").tasks.tasks.find((x) => x.routine?.probe);
  if (!t) throw new Error("expected probe task");
  return t;
}

function setState(task: Task, state: Task["state"]): void {
  task.state = state;
}

async function failTurn(
  w: Awaited<ReturnType<typeof setup>>,
  task: Task,
  error = "worker crashed",
) {
  const threadId = task.threadId as string;
  const rows = w.events.get(threadId) ?? [];
  const nextSeq = (rows.at(-1)?.seq ?? 0) + 1;
  const scope = { kind: "turn", turnId: `turn_${nextSeq}` };
  rows.push(
    { seq: nextSeq, type: "turn/started", scope, data: {} },
    {
      seq: nextSeq + 1,
      type: "item/completed",
      scope,
      data: { item: { type: "agentMessage", text: `STATUS: failed\n${error}` } },
    },
    { seq: nextSeq + 2, type: "turn/completed", scope, data: { status: "completed" } },
  );
  w.events.set(threadId, rows);
  w.threadStatus.set(threadId, "idle");
  await w.store.run("s", () => w.rt.processThread("s", threadId));
}

test("worker failure shows unfinished count for partial and all-recorded batches", async () => {
  const w = await setup({ sendSections: [{ section: "sec_1" }] });
  w.wa.add("m1", A, T0 + MINUTE);
  w.wa.add("m2", A, T0 + MINUTE + 1_000);
  await sweepProbes(w.rt, T0 + 2 * MINUTE);
  const task = probeTask(w);
  const ev = startedOnEvents(w.rt, "s", task) ?? [];
  expect(ev).toHaveLength(2);
  setState(task, "running");
  await recordNone(w.rt, task.threadId ?? undefined, {
    events: [ev[0] as string],
    reason: "already done",
  });

  await failTurn(w, task);
  expect(task.state).toBe("failed");
  expect(w.p.pending).toBeNull();
  const card = w.store
    .view("s")
    .find((x): x is TaskEntry => x.kind === "task" && x.task === task.ref && x.event === "failed");
  expect(card?.text).toContain("Messages left unfinished: 1 of 2.");

  // All messages recorded: card states that all have a recorded outcome.
  const w2 = await setup({ sendSections: [{ section: "sec_1" }] });
  w2.wa.add("a1", A, T0 + MINUTE);
  w2.wa.add("a2", A, T0 + MINUTE + 1_000);
  await sweepProbes(w2.rt, T0 + 2 * MINUTE);
  const t2 = probeTask(w2);
  t2.state = "running";
  await recordNone(w2.rt, t2.threadId ?? undefined, { events: "all", reason: "nothing to send" });
  await failTurn(w2, t2);
  const card2 = w2.store
    .view("s")
    .find((x): x is TaskEntry => x.kind === "task" && x.task === t2.ref && x.event === "failed");
  expect(card2?.text).toContain("All 2 messages have a recorded outcome.");
});

test("user Stop shows no count and leaves stopped line and settlement byte-for-byte identical to main", async () => {
  const w = await setup();
  w.wa.add("u1", A, T0 + MINUTE);
  w.wa.add("u2", A, T0 + MINUTE + 1_000);
  await sweepProbes(w.rt, T0 + 2 * MINUTE);
  const task = probeTask(w);
  setState(task, "running");
  const cursorBefore = JSON.stringify(w.p.cursor);

  await w.store.run("s", () => stopTask(w.rt, "s", task.ref, { byUser: true }));

  expect(task.state).toBe("stopped");
  expect(w.p.pending?.run).toBe(task.routine?.run);
  expect(JSON.stringify(w.p.cursor)).toBe(cursorBefore);
  const card = w.store
    .view("s")
    .find((x): x is TaskEntry => x.kind === "task" && x.task === task.ref && x.event === "stopped");
  expect(card?.text).toBeUndefined();
});

test("unreadable delivery.sqlite logs one warning and leaves card and settlement identical to main", async () => {
  const w = await setup();
  w.wa.add("c1", A, T0 + MINUTE);
  await sweepProbes(w.rt, T0 + 2 * MINUTE);
  const task = probeTask(w);
  setState(task, "running");
  await writeFile(join(w.store.root, "delivery.sqlite"), "not a valid sqlite database".repeat(8));

  await failTurn(w, task, "worker failed with corrupt db");

  expect(task.state).toBe("failed");
  expect(w.p.pending).toBeNull();
  const card = w.store
    .view("s")
    .find((x): x is TaskEntry => x.kind === "task" && x.task === task.ref && x.event === "failed");
  expect(card?.text).toContain("worker failed with corrupt db");
  expect(card?.text).not.toContain("Messages left unfinished");
  expect(card?.text).not.toContain("have a recorded outcome");
  expect(w.warnings.some((m) => m.includes("unfinished probe count"))).toBe(true);
});

test("later unrelated failure on the same settled work shows no count", async () => {
  const w = await setup();
  w.wa.add("f1", A, T0 + MINUTE);
  await sweepProbes(w.rt, T0 + 2 * MINUTE);
  const task = probeTask(w);
  task.state = "running";

  await failTurn(w, task, "first failure");
  expect(w.p.pending).toBeNull();

  // User follows up on the same work; that later turn also fails.
  w.threadStatus.set(task.threadId as string, "idle");
  const u = (await w.store.append("s", {
    kind: "user",
    text: "please check again",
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
  startTurn(w.store.require("s").agent.frontDesk, u.id);
  await w.store.run("s", () =>
    tellTask(w.rt, "s", { ref: task.ref, message: "check again", mode: "steer" }),
  );
  startTurn(w.store.require("s").agent.frontDesk, null);
  await failTurn(w, task, "later unrelated failure");

  const cards = w.store
    .view("s")
    .filter(
      (x): x is TaskEntry => x.kind === "task" && x.task === task.ref && x.event === "failed",
    );
  expect(cards).toHaveLength(2);
  expect(cards[0]?.text).toContain("Messages left unfinished: 1 of 1.");
  expect(cards[1]?.text).not.toContain("Messages left unfinished");
  expect(cards[1]?.text).not.toContain("have a recorded outcome");
});

test("non-probe work and probe work without matching pending show no count", async () => {
  const w = await setup();
  w.wa.add("n1", A, T0 + MINUTE);
  await sweepProbes(w.rt, T0 + 2 * MINUTE);
  const firstProbe = probeTask(w);
  firstProbe.state = "done";
  await w.rt.onRoutineSettled!("s", firstProbe);
  expect(w.p.pending).toBeNull();

  // Manual (non-probe) routine run failing shows no count.
  const fired = await fireRoutine(w.rt, "s", w.routineId, {
    cause: "manual",
    scheduledFor: null,
    now: T0 + 120 * MINUTE,
  });
  expect(fired.status).toBe("started");
  const manualTask = w.store.require("s").tasks.tasks.at(-1) as Task;
  manualTask.state = "running";
  await failTurn(w, manualTask, "manual failed");
  const manualCard = w.store
    .view("s")
    .find(
      (x): x is TaskEntry => x.kind === "task" && x.task === manualTask.ref && x.event === "failed",
    );
  expect(manualCard?.text).not.toContain("Messages left unfinished");
  expect(manualCard?.text).not.toContain("have a recorded outcome");

  // Probe work with no matching pending shows no count when failing.
  w.wa.add("n2", A, T0 + 125 * MINUTE);
  await sweepProbes(w.rt, T0 + 126 * MINUTE);
  const secondProbe = w.store.require("s").tasks.tasks.at(-1) as Task;
  setState(secondProbe, "running");
  w.p.pending = null;
  await failTurn(w, secondProbe, "failed without pending");
  const failedCard = w.store
    .view("s")
    .find(
      (x): x is TaskEntry =>
        x.kind === "task" && x.task === secondProbe.ref && x.event === "failed",
    );
  expect(failedCard?.text).toContain("failed without pending");
  expect(failedCard?.text).not.toContain("Messages left unfinished");
  expect(failedCard?.text).not.toContain("have a recorded outcome");
});
