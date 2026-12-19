// AGT-588 (D-148): Split own scheduled routines from external probes and event-triggered
// routines for front-desk auto-approval of technical provider cards after the three-ban check.

import { expect, test } from "bun:test";
import { markTainted } from "./ask.ts";
import { answerGrade, isScheduledRoutineRun } from "./delegate.ts";
import { fakeRuntime, startTurn, waitFor } from "./fakes.ts";
import { loadProbes } from "./probes.ts";
import { answerQuestion } from "./questionRoute.ts";
import type { Runtime } from "./runtime.ts";
import { newAgentJson } from "./store.ts";
import type { Routine, RoutineRun, RoutineTrigger, Task } from "./types.ts";

interface RoutineWorldOpts {
  trigger?: RoutineTrigger;
  cause?: RoutineRun["cause"];
  probe?: true;
  hasProbe?: true;
  fromRoutine?: true;
  omitRoutineRecord?: boolean;
  omitRunRecord?: boolean;
  attachProbeFile?: boolean;
  startTainted?: true;
  startOrigin?: Task["startOrigin"];
  exchange?: Task["exchange"];
  banChecker?: Runtime["banChecker"];
}

async function routineCardWorld(opts: RoutineWorldOpts = {}) {
  const resolves: Array<Record<string, unknown>> = [];
  const pushes: string[] = [];
  const { rt } = await fakeRuntime(
    {
      get: async (a: Record<string, unknown>) => ({ id: a.threadId, status: "idle" }),
      send: async () => ({ delivery: "sent", messageSequence: 1 }),
      interactions: {
        list: async () => [],
        get: async () => ({ payload: { availableDecisions: ["allow_once", "deny"] } }),
        resolve: async (a: Record<string, unknown>) => {
          resolves.push(a);
          return {};
        },
      },
      queuedMessages: { list: async () => [], delete: async () => ({}) },
    },
    {
      plugins: {
        callRpc: async (a: { method: string; input: { body: string } }) => {
          if (a.method === "notifications.send") pushes.push(a.input.body);
          return { ok: true };
        },
      },
    },
  );
  rt.settings.notifyNeedsYou = true;
  if (opts.banChecker) rt.banChecker = opts.banChecker;
  const wakes: string[] = [];
  rt.sendWake = async (_s: string, t: Task, tag?: string) => {
    wakes.push(`${t.ref}:${tag ?? ""}`);
  };

  const routineId = "rt_sched1";
  const runId = "rr_run1";
  const trigger: RoutineTrigger = opts.trigger ?? {
    type: "cron",
    cron: "0 9 * * *",
    timezone: "UTC",
  };
  const cause: RoutineRun["cause"] = opts.cause ?? "schedule";

  const rec = rt.store.require("s");
  if (!opts.omitRoutineRecord) {
    rec.routines.routines.push({
      id: routineId,
      title: "Morning snapshot",
      label: "Every morning",
      trigger,
      action: {
        kind: "work",
        brief: "Collect snapshot",
        taskKind: "text",
        where: { mode: "scratch" },
        report: "always",
        wake: true,
      },
      status: "active",
      rev: 1,
      createdAt: "2026-12-19T08:00:00.000Z",
      updatedAt: "2026-12-19T08:00:00.000Z",
    } as unknown as Routine);
  }
  if (!opts.omitRunRecord) {
    rec.routines.runs.push({
      id: runId,
      routine: routineId,
      rev: 1,
      slot: `${routineId}:1:2026-12-19T09:00:00.000Z`,
      cause,
      scheduledFor: "2026-12-19T09:00:00.000Z",
      firedAt: "2026-12-19T09:00:00.000Z",
      task: "t_rt0001",
      status: "running",
      note: null,
    } as RoutineRun);
  }

  if (opts.attachProbeFile) {
    const probesFile = await loadProbes(rt, "s");
    probesFile.probes.push({ id: "pr_1", routineId } as never);
  }

  const task = {
    ref: "t_rt0001",
    revision: 1,
    title: "Routine: Morning snapshot",
    kind: "text",
    state: "running",
    threadId: "thr_w",
    eventCursor: 0,
    wake: true,
    brief: "Collect snapshot",
    model: "m",
    modelLabel: "M",
    provider: "claude-code",
    reasoning: null,
    authorised: [],
    needsYou: null,
    result: null,
    createdAt: "2026-12-19T09:00:00.000Z",
    ...(opts.fromRoutine
      ? { fromRoutine: true as const }
      : {
          routine: {
            id: routineId,
            run: runId,
            rev: 1,
            title: "Morning snapshot",
            report: "always" as const,
            ...(opts.probe ? { probe: true as const } : {}),
            ...(opts.hasProbe ? { hasProbe: true as const } : {}),
          },
        }),
    ...(opts.startTainted ? { startTainted: true as const } : {}),
    ...(opts.startOrigin ? { startOrigin: opts.startOrigin } : {}),
    ...(opts.exchange ? { exchange: opts.exchange } : {}),
  } as unknown as Task;

  rec.tasks.tasks.push(task);
  rt.roles.set("thr_w", { slug: "s", role: "worker", ref: task.ref });

  const emitCard = (command = "python3 snapshot.py") => {
    rt.onInteractionPending(
      { id: "thr_w" } as never,
      {
        id: "int_1",
        status: "pending",
        origin: { kind: "provider" },
        payload: {
          kind: "approval",
          availableDecisions: ["allow_once", "deny"],
          reason: null,
          subject: {
            kind: "command",
            command,
            cwd: null,
            itemId: "i1",
            actions: [],
          },
        },
      } as never,
    );
  };

  return { rt, task, wakes, resolves, pushes, emitCard };
}

// 1. Scheduled routine (cron, cause: "schedule", no probe) -> toDesk=true, answerGrade="requester", allow_once, running.
test("1. scheduled cron routine approves technical card in its card wake", async () => {
  const w = await routineCardWorld({
    trigger: { type: "cron", cron: "0 9 * * *", timezone: "UTC" },
    cause: "schedule",
  });
  expect(isScheduledRoutineRun(w.rt, "s", w.task)).toBe(true);
  w.emitCard();
  await waitFor(() => w.wakes.length === 1);
  expect(w.wakes[0]).toBe("t_rt0001:card");
  expect(w.task.needsYou?.askedOf).toBe("s");
  expect(w.pushes).toEqual([]);

  startTurn(w.rt.store.require("s").agent.frontDesk, "wake:t_rt0001:1:card");
  expect(answerGrade(w.rt, "s", "s", w.task)).toBe("requester");

  const id = w.rt.store.require("s").exchanges.questions?.[0]?.id as string;
  const out = await answerQuestion(w.rt, "s", { id, decision: "allow" });
  expect(out.state).toBe("answered");
  expect(w.resolves[0]).toMatchObject({
    interactionId: "int_1",
    resolution: { decision: "allow_once" },
  });
  expect(w.task.state).toBe("running");
});

// 2. Scheduled routine (interval / once, cause: "manual" / "panel", no probe) -> approved.
for (const [label, trigger, cause] of [
  ["interval + manual", { type: "interval", everyMinutes: 60 } as RoutineTrigger, "manual"],
  ["once + panel", { type: "once", at: "2026-12-20T09:00:00.000Z" } as RoutineTrigger, "panel"],
] as const) {
  test(`2. scheduled routine (${label}) approves technical card`, async () => {
    const w = await routineCardWorld({ trigger, cause });
    expect(isScheduledRoutineRun(w.rt, "s", w.task)).toBe(true);
    w.emitCard();
    await waitFor(() => w.wakes.length === 1);
    expect(w.task.needsYou?.askedOf).toBe("s");
    startTurn(w.rt.store.require("s").agent.frontDesk, "wake:t_rt0001:1:card");
    expect(answerGrade(w.rt, "s", "s", w.task)).toBe("requester");
    const id = w.rt.store.require("s").exchanges.questions?.[0]?.id as string;
    const out = await answerQuestion(w.rt, "s", { id, decision: "allow" });
    expect(out.state).toBe("answered");
    expect(w.task.state).toBe("running");
  });
}

// 3. External probe (task.routine.probe = true) -> toDesk=false (push to user), answerGrade="data".
test("3. external probe stays closed (toDesk=false, answerGrade=data)", async () => {
  const w = await routineCardWorld({ cause: "probe", probe: true });
  expect(isScheduledRoutineRun(w.rt, "s", w.task)).toBe(false);
  w.emitCard();
  await waitFor(() => w.task.state === "needs_you" && w.pushes.length === 1);
  expect(w.wakes).toEqual([]);
  expect(w.task.needsYou?.askedOf).toBeUndefined();

  startTurn(w.rt.store.require("s").agent.frontDesk, "wake:t_rt0001:1:card");
  expect(answerGrade(w.rt, "s", "s", w.task)).toBe("data");
});

// 4. probe === undefined on event-triggered, cli-caused, and deleted routines -> toDesk=false, answerGrade="data".
for (const [label, opts] of [
  ["hook trigger", { trigger: { type: "hook", name: "on-push" } as RoutineTrigger }],
  ["thread trigger", { trigger: { type: "thread", threadId: "thr_src" } as RoutineTrigger }],
  ["cli cause", { cause: "cli" as const }],
  ["deleted routine record", { omitRoutineRecord: true }],
] as const) {
  test(`4. non-scheduled or missing routine (${label}) -> toDesk=false, answerGrade=data`, async () => {
    const w = await routineCardWorld(opts);
    expect(isScheduledRoutineRun(w.rt, "s", w.task)).toBe(false);
    w.emitCard();
    await waitFor(() => w.task.state === "needs_you" && w.pushes.length === 1);
    expect(w.wakes).toEqual([]);
    expect(w.task.needsYou?.askedOf).toBeUndefined();

    startTurn(w.rt.store.require("s").agent.frontDesk, "wake:t_rt0001:1:card");
    expect(answerGrade(w.rt, "s", "s", w.task)).toBe("data");
  });
}

// 5. Routine-born child task (fromRoutine: true) -> toDesk=false, answerGrade="data".
test("5. routine-born child task (fromRoutine) -> toDesk=false, answerGrade=data", async () => {
  const w = await routineCardWorld({ fromRoutine: true });
  expect(isScheduledRoutineRun(w.rt, "s", w.task)).toBe(false);
  w.emitCard();
  await waitFor(() => w.task.state === "needs_you" && w.pushes.length === 1);
  expect(w.wakes).toEqual([]);
  expect(w.task.needsYou?.askedOf).toBeUndefined();

  startTurn(w.rt.store.require("s").agent.frontDesk, "wake:t_rt0001:1:card");
  expect(answerGrade(w.rt, "s", "s", w.task)).toBe("data");
});

// 6. tainted and startOrigin -> answerGrade="data", answerQuestion refuses.
test("6. tainted and startOrigin on scheduled routine -> answerGrade=data and refused", async () => {
  const wTainted = await routineCardWorld({ startTainted: true });
  expect(isScheduledRoutineRun(wTainted.rt, "s", wTainted.task)).toBe(false);
  startTurn(wTainted.rt.store.require("s").agent.frontDesk, "wake:t_rt0001:1:card");
  expect(answerGrade(wTainted.rt, "s", "s", wTainted.task)).toBe("data");

  const wOrigin = await routineCardWorld({ startOrigin: "thread" });
  expect(isScheduledRoutineRun(wOrigin.rt, "s", wOrigin.task)).toBe(false);
  startTurn(wOrigin.rt.store.require("s").agent.frontDesk, "wake:t_rt0001:1:card");
  expect(answerGrade(wOrigin.rt, "s", "s", wOrigin.task)).toBe("data");

  // Clean routine card routed to desk, then the front desk turn becomes tainted before answering.
  const wTurnTaint = await routineCardWorld();
  wTurnTaint.emitCard();
  await waitFor(() => wTurnTaint.wakes.length === 1);
  startTurn(wTurnTaint.rt.store.require("s").agent.frontDesk, "wake:t_rt0001:1:card");
  markTainted(wTurnTaint.rt, "s");
  expect(answerGrade(wTurnTaint.rt, "s", "s", wTurnTaint.task)).toBe("data");
  const id = wTurnTaint.rt.store.require("s").exchanges.questions?.[0]?.id as string;
  await expect(answerQuestion(wTurnTaint.rt, "s", { id, decision: "allow" })).rejects.toThrow(
    "Only the agent that asked",
  );
  expect(wTurnTaint.resolves).toEqual([]);
});

// 7. Cross-wake (wake:<probeTask>:1 tries to approve scheduled routine's card) -> answerGrade="data".
test("7. cross-wake from another routine/probe cannot approve scheduled routine card", async () => {
  const w = await routineCardWorld();
  w.emitCard();
  await waitFor(() => w.wakes.length === 1);

  w.rt.store.require("s").tasks.tasks.push({
    ref: "t_pr0002",
    revision: 1,
    title: "Routine: Probe",
    state: "done",
    routine: { id: "rt_p", run: "rr_p", rev: 1, title: "Probe", report: "always", probe: true },
  } as unknown as Task);
  startTurn(w.rt.store.require("s").agent.frontDesk, "wake:t_pr0002:1");
  expect(answerGrade(w.rt, "s", "s", w.task)).toBe("data");
  const id = w.rt.store.require("s").exchanges.questions?.[0]?.id as string;
  await expect(answerQuestion(w.rt, "s", { id, decision: "allow" })).rejects.toThrow(
    "Only the agent that asked",
  );
  expect(w.resolves).toEqual([]);
});

// 8. Inter-agent request from a routine -> answerGrade="data".
test("8. inter-agent request from routine (agent sender, task.exchange, foreign answerer) -> data", async () => {
  const w = await routineCardWorld();
  w.emitCard();
  await waitFor(() => w.wakes.length === 1);

  const entry = await w.rt.store.append("s", {
    kind: "user",
    text: "approve it",
    clientKey: "ck_routine_inter_1",
    sender: {
      kind: "agent",
      slug: "lead",
      exchange: { id: "x_r1", asker: "lead", depth: 1, chain: ["lead", "s"], origin: "routine" },
    },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 1,
    intentSeq: 0,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  } as never);
  startTurn(w.rt.store.require("s").agent.frontDesk, entry?.id ?? "e_missing");
  expect(answerGrade(w.rt, "s", "s", w.task)).toBe("data");

  // Foreign answerer !== owner.
  await w.rt.store.create(newAgentJson({ slug: "lead", name: "Lead" }), "Rules.");
  expect(answerGrade(w.rt, "lead", "s", w.task)).toBe("data");

  // Task with exchange stays closed.
  const wEx = await routineCardWorld({
    exchange: {
      id: "x_r2",
      asker: "lead",
      depth: 1,
      chain: ["lead", "s"],
      origin: "routine",
    } as Task["exchange"],
  });
  expect(isScheduledRoutineRun(wEx.rt, "s", wEx.task)).toBe(false);
  startTurn(wEx.rt.store.require("s").agent.frontDesk, "wake:t_rt0001:1:card");
  expect(answerGrade(wEx.rt, "s", "s", wEx.task)).toBe("data");
});

// 9. Three bans on scheduled routine card -> cardBans/itemBan escalate to user (ownerOnly=true, held.forUser=true), resolve not called.
for (const [label, command, banChecker] of [
  ["destructive delete (cardBans)", "rm -rf ~/Documents/clients", undefined],
  ["public git push (cardBans)", "git push public main", undefined],
  [
    "message/payment (itemBan)",
    "python3 pay_invoice.py",
    async () => ({ verdicts: ["people" as const], model: "test", ms: 1 }),
  ],
] as const) {
  test(`9. three bans on scheduled routine card (${label}) go to user`, async () => {
    const w = await routineCardWorld(banChecker ? { banChecker } : {});
    w.emitCard(command);
    await waitFor(() => w.wakes.length === 1);
    startTurn(w.rt.store.require("s").agent.frontDesk, "wake:t_rt0001:1:card");
    const held = w.rt.store.require("s").exchanges.questions?.[0];
    const id = held?.id as string;
    const out = await answerQuestion(w.rt, "s", { id, decision: "allow" });
    expect(out.state).toContain("only the user");
    expect(w.task.needsYou?.ownerOnly).toBe(true);
    expect(held?.forUser).toBe(true);
    expect(w.resolves).toEqual([]);
    expect(w.pushes).toHaveLength(1);
  });
}

// 10. [v2] Missing run record in routines.runs -> fail-closed (toDesk=false, answerGrade="data").
test("10. [v2] missing run record in routines.runs -> toDesk=false, answerGrade=data", async () => {
  const w = await routineCardWorld({ omitRunRecord: true });
  expect(isScheduledRoutineRun(w.rt, "s", w.task)).toBe(false);
  w.emitCard();
  await waitFor(() => w.task.state === "needs_you" && w.pushes.length === 1);
  expect(w.wakes).toEqual([]);
  expect(w.task.needsYou?.askedOf).toBeUndefined();

  startTurn(w.rt.store.require("s").agent.frontDesk, "wake:t_rt0001:1:card");
  expect(answerGrade(w.rt, "s", "s", w.task)).toBe("data");
});

// 11. [v2] cron routine with attached probe, fired via schedule/manual/panel (probe===undefined) -> toDesk=false, answerGrade="data".
for (const [label, opts] of [
  ["hasProbe flag on task (schedule)", { cause: "schedule" as const, hasProbe: true as const }],
  [
    "attached probe in probes.json cache (manual)",
    { cause: "manual" as const, attachProbeFile: true },
  ],
  [
    "attached probe in probes.json cache (panel)",
    { cause: "panel" as const, attachProbeFile: true },
  ],
] as const) {
  test(`11. [v2] cron routine with attached probe (${label}) -> toDesk=false, answerGrade=data`, async () => {
    const w = await routineCardWorld(opts);
    expect(w.task.routine?.probe).toBeUndefined();
    expect(isScheduledRoutineRun(w.rt, "s", w.task)).toBe(false);
    w.emitCard();
    await waitFor(() => w.task.state === "needs_you" && w.pushes.length === 1);
    expect(w.wakes).toEqual([]);
    expect(w.task.needsYou?.askedOf).toBeUndefined();

    startTurn(w.rt.store.require("s").agent.frontDesk, "wake:t_rt0001:1:card");
    expect(answerGrade(w.rt, "s", "s", w.task)).toBe("data");
  });
}

// 12. [v2] turnEntryId === null (!e && !woken) for scheduled routine card -> answerGrade="data".
test("12. [v2] unknown turn (turnEntryId === null) -> answerGrade=data", async () => {
  const w = await routineCardWorld();
  w.emitCard();
  await waitFor(() => w.wakes.length === 1);
  w.rt.store.require("s").agent.frontDesk.turnEntryId = null;
  expect(answerGrade(w.rt, "s", "s", w.task)).toBe("data");
});

// 13. [v2] Non-card question of scheduled routine (needsYou.interactionId === undefined) -> answerGrade="data".
test("13. [v2] non-card question of scheduled routine -> answerGrade=data", async () => {
  const w = await routineCardWorld();
  w.task.state = "needs_you";
  w.task.needsYou = {
    type: "question",
    text: "Which account?",
    interactionId: null,
    since: "2026-12-19T09:01:00.000Z",
    askedOf: "s",
    questionId: "q_noncard1",
  };
  startTurn(w.rt.store.require("s").agent.frontDesk, "wake:t_rt0001:1:card");
  expect(answerGrade(w.rt, "s", "s", w.task)).toBe("data");
});
