import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { markReadOthers, markTainted } from "./ask.ts";
import { fakeRuntime, startTurn, testSettings } from "./fakes.ts";
import { DESK_TEXT_HEADING, USER_INSTRUCTION_HEADING } from "./handoffPhrases.ts";
import { newClientKey } from "./ids.ts";
import { MINUTE } from "./routine-time.ts";
import {
  blockedReason,
  decideEdit,
  fireRoutine,
  listRoutines,
  ROUTINE_QUESTION_MS,
  routineContext,
  routineDo,
  routineRefusal,
  saveRoutine,
  scopeHashOf,
  settleRun,
  sweepRoutines,
} from "./routines.ts";
import { routinesView } from "./routines-view.ts";
import { nextToStart, type Runtime } from "./runtime.ts";
import { fence } from "./seed.ts";
import { emptyFrontDesk, newAgentJson, Store } from "./store.ts";
import { dismissNeeds, tellTask } from "./tasks.ts";
import { turnAuthority } from "./turnAuthority.ts";
import { parseEnvelope } from "./turns.ts";
import type { Routine, Task, UserEntry } from "./types.ts";
import { waitingOnUser } from "./waiting.ts";

const NOW = Date.parse("2026-11-29T12:00:00Z");

async function setup(opts: { maxWorkers?: number; reasoning?: () => string[] } = {}) {
  const spawned: Array<{ input: Array<{ text?: string }>; title: string }> = [];
  const f = await fakeRuntime(
    {
      spawn: async (a: { input: Array<{ text?: string }>; title: string }) => {
        spawned.push(a);
        return { id: `thr_w${spawned.length}` };
      },
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        environmentId: null,
        projectId: "proj_personal",
        status: "active",
      }),
      archive: async () => ({}),
    },
    {
      providers: {
        list: async () => [],
        models: async () => ({
          models: [
            {
              id: "w",
              model: "w",
              displayName: "W",
              isDefault: true,
              supportedReasoningEfforts: (opts.reasoning?.() ?? []).map((reasoningEffort) => ({
                reasoningEffort,
              })),
            },
          ],
        }),
      },
    },
  );
  f.rt.settings = { ...testSettings, maxWorkers: opts.maxWorkers ?? 2 };
  f.rt.onRoutineSettled = (slug, task) => settleRun(f.rt, slug, task);
  return { ...f, spawned };
}

/** Puts a message of the user's in the chat and makes its turn the running one. */
async function userTurn(rt: Runtime, slug = "s", text = "каждое воскресенье проверяй почту") {
  const e = (await rt.store.append(slug, {
    kind: "user",
    text,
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
  startTurn(rt.store.require(slug).agent.frontDesk, e.id);
  return e;
}

const weekly = {
  title: "Почта",
  label: "каждое воскресенье в 9:00",
  when: { type: "cron" as const, cron: "0 9 * * 0" },
  brief: "Check the inbox for letters from the accountant.",
};

describe("save", () => {
  test("in the user's turn: saved with the next three runs in the zone", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const out = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in out)) throw new Error("expected a save");
    expect(out.timezone).toBe("Europe/Madrid");
    expect(out.next).toEqual([
      "Sun 2026-12-06 09:00",
      "Sun 2026-12-13 09:00",
      "Sun 2026-12-20 09:00",
    ]);
    const r = rt.store.require("s").routines.routines[0];
    expect(r?.nextRunAt).toBe("2026-12-06T08:00:00.000Z");
    expect(r?.authorised).toEqual([]);
  });
  test("refused outside the user's own message: a wake, another agent's thread", async () => {
    const { rt } = await setup();
    startTurn(rt.store.require("s").agent.frontDesk, "wake:t_abcdef:1");
    await expect(saveRoutine(rt, "s", weekly, NOW)).rejects.toThrow(/Only the user/);
    const e = await userTurn(rt);
    await rt.store.patch("s", e.id, { sender: { kind: "agent-thread", threadId: "thr_x" } });
    await expect(saveRoutine(rt, "s", weekly, NOW)).rejects.toThrow(/Only the user/);
  });
  test("floor and budgets: */10 refused, */15 over the daily budget, hourly fits", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const at = (cron: string) => ({ ...weekly, when: { type: "cron" as const, cron } });
    await expect(saveRoutine(rt, "s", at("*/10 * * * *"), NOW)).rejects.toThrow(/15 minutes/);
    await expect(saveRoutine(rt, "s", at("*/15 * * * *"), NOW)).rejects.toThrow(
      /plan 96 runs a day for this agent; the budget is 30/,
    );
    expect("id" in (await saveRoutine(rt, "s", at("0 * * * *"), NOW))).toBe(true);
    // A second hourly one would take the agent to 48 a day.
    await expect(saveRoutine(rt, "s", at("30 * * * *"), NOW)).rejects.toThrow(/48 runs/);
  });
  test("an archived agent's routines do not count against the all-agents budget", async () => {
    const { rt } = await setup();
    rt.settings = { ...rt.settings, routineRunsPerAgentDay: 30, routineRunsPerDay: 30 };
    await rt.store.create(newAgentJson({ slug: "old", name: "Old" }), "");
    await userTurn(rt, "old");
    const hourly = { ...weekly, when: { type: "cron" as const, cron: "0 * * * *" } };
    expect("id" in (await saveRoutine(rt, "old", hourly, NOW))).toBe(true);
    await userTurn(rt);
    // 24 planned by the live agent "old" leave no room for 24 more here.
    await expect(saveRoutine(rt, "s", hourly, NOW)).rejects.toThrow(/across all agents/);
    rt.store.require("old").agent.archivedAt = new Date(NOW).toISOString();
    expect("id" in (await saveRoutine(rt, "s", hourly, NOW))).toBe(true);
  });
  test("under an hour apart needs the user's yes once the budget allows it", async () => {
    const { rt } = await setup();
    rt.settings = { ...rt.settings, routineRunsPerAgentDay: 100, routineRunsPerDay: 100 };
    await userTurn(rt);
    const args = { ...weekly, when: { type: "interval" as const, everyMinutes: 30 } };
    const first = await saveRoutine(rt, "s", args, NOW);
    expect("needsConfirmation" in first).toBe(true);
    expect(rt.store.require("s").routines.routines).toHaveLength(0);
    expect("id" in (await saveRoutine(rt, "s", { ...args, confirmed: true }, NOW))).toBe(true);
  });
  test("one-shot in the past is refused; inMinutes is from now", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const once = (when: object) => ({ ...weekly, when: { type: "once" as const, ...when } });
    await expect(saveRoutine(rt, "s", once({ at: "2026-11-29T12:30" }), NOW)).rejects.toThrow(
      /passed/,
    );
    await saveRoutine(rt, "s", once({ inMinutes: 3 }), NOW);
    expect(rt.store.require("s").routines.routines[0]?.nextRunAt).toBe(
      new Date(NOW + 3 * MINUTE).toISOString(),
    );
  });
  test("L16: a one-time routine echoes the zone the user selected", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const saved = await saveRoutine(
      rt,
      "s",
      {
        ...weekly,
        when: { type: "once", at: "2026-12-01T10:00", timezone: "Asia/Tokyo" },
      },
      NOW,
    );
    expect(saved).toMatchObject({
      timezone: "Asia/Tokyo",
      next: [expect.stringContaining("10:00")],
    });
  });
});

describe("fire", () => {
  test("a saved model that is gone fails the run instead of running on another model", async () => {
    const { rt, spawned } = await setup();
    const models = rt.sdk.providers as { models: unknown };
    const entry = (m: string) => ({ id: m, model: m, displayName: m, isDefault: m === "w" });
    models.models = async () => ({ models: [entry("w"), entry("w2")] });
    await userTurn(rt);
    const saved = await saveRoutine(
      rt,
      "s",
      { ...weekly, provider: "claude-code", model: "w2" },
      NOW,
    );
    if (!("id" in saved)) throw new Error("expected a save");
    // The saved model leaves the catalog; the default worker model is still there.
    models.models = async () => ({ models: [entry("w")] });
    const out = await fireRoutine(rt, "s", saved.id, {
      cause: "manual",
      scheduledFor: null,
      now: NOW,
    });
    expect(out).toMatchObject({ status: "failed", code: "start-failed" });
    expect(spawned).toHaveLength(0);
    // B-110: no retry brings the model back: the routine pauses on this first run.
    const r = rt.store.require("s").routines.routines[0];
    expect(r?.paused).toBe("failures");
    expect(
      rt.store.view("s").some((e) => e.kind === "notice" && /fails the same way/.test(e.text)),
    ).toBe(true);
  });

  test("a routine with a provider and reasoning but no model keeps its reasoning", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const saved = await saveRoutine(
      rt,
      "s",
      { ...weekly, provider: "claude-code", reasoning: "low" },
      NOW,
    );
    if (!("id" in saved)) throw new Error(`expected a save: ${JSON.stringify(saved)}`);
    await fireRoutine(rt, "s", saved.id, { cause: "manual", scheduledFor: null, now: NOW });
    expect(rt.store.require("s").tasks.tasks[0]?.reasoning).toBe("low");
  });

  test("R17: default-model reasoning is checked on save and again before a scheduled run", async () => {
    let levels = ["low", "high"];
    const { rt, spawned } = await setup({ reasoning: () => levels });
    await userTurn(rt);
    await expect(saveRoutine(rt, "s", { ...weekly, reasoning: "medium" }, NOW)).rejects.toThrow(
      /no reasoning level "medium"/,
    );
    const saved = await saveRoutine(rt, "s", { ...weekly, reasoning: "low" }, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    levels = ["high"];
    const out = await fireRoutine(rt, "s", saved.id, {
      cause: "manual",
      scheduledFor: null,
      now: NOW,
    });
    expect(out.status).toBe("failed");
    expect(out.note).toContain('no reasoning level "low"');
    expect(spawned).toHaveLength(0);
  });

  test("a run is a quiet worker task with the agent's context and no approvals", async () => {
    const { rt, spawned } = await setup();
    await rt.store.writeFileText("s", "identity", "Agent for the accountant letters.");
    await rt.store.writeFileText("s", "state", "Waiting for the tax certificate.");
    await userTurn(rt);
    const saved = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    rt.store.require("s").agent.frontDesk.turnPick = {
      provider: "claude-code",
      model: "other",
      reasoning: "high",
      label: "Other",
    };
    const out = await fireRoutine(rt, "s", saved.id, {
      cause: "manual",
      scheduledFor: null,
      now: NOW,
    });
    expect(out.status).toBe("started");
    const task = rt.store.require("s").tasks.tasks[0] as Task;
    expect(task.routine?.id).toBe(saved.id);
    expect(task.authorised).toEqual([]);
    expect(task.wake).toBe(true);
    expect(task.model).toBe("w"); // never the turn's pick
    const brief = spawned[0]?.input[0]?.text ?? "";
    expect(brief).toContain("<routine-context>");
    expect(brief).toContain("Agent for the accountant letters.");
    expect(brief).toContain("Waiting for the tax certificate.");
    expect(brief).toContain("Authorised outside actions: none.");
    // AGT-324: with no hook the three bans are rules in the brief.
    expect(brief).toContain("send a message to another person");
    expect(brief).toContain("publish or make the user's data public");
    expect(brief).toContain("delete the user's data");
    // Owner 02.12: the same rights as a direct request; only people and deletes wait.
    expect(brief).toContain("rights this agent has on the user's direct request");
    expect(brief).toContain("send a message to another person");
    expect(brief).not.toContain("Anything that sends, publishes, pays");
    expect(brief).toContain("STATUS: nothing");
    // P0 v2: an agent off the plugin team is told to leave the plugin alone.
    expect(brief).toContain("Do not change, commit, release or reload the Agents plugin");
    // No started card for a routine run.
    expect(rt.store.view("s").filter((e) => e.kind === "task")).toHaveLength(0);
  });
  test("a second run while the first is live is skipped; the floor holds after it ends", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const saved = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const fire = (now: number) =>
      fireRoutine(rt, "s", saved.id, { cause: "manual", scheduledFor: null, now });
    expect((await fire(NOW)).status).toBe("started");
    expect((await fire(NOW + MINUTE)).note).toMatch(/still running/);
    (rt.store.require("s").tasks.tasks[0] as Task).state = "done";
    expect((await fire(NOW + 10 * MINUTE)).note).toMatch(/last ran 10 minutes ago/);
    expect((await fire(NOW + 16 * MINUTE)).status).toBe("started");
  });
  test("budgets: 30 runs per agent and 60 across agents in 24 h", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const saved = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const file = rt.store.require("s").routines;
    const recent = new Date(NOW - 60 * MINUTE).toISOString();
    file.charges = Array.from({ length: 30 }, () => ({ at: recent, routine: saved.id }));
    const out = await fireRoutine(rt, "s", saved.id, {
      cause: "schedule",
      scheduledFor: NOW,
      now: NOW,
    });
    expect(out.status).toBe("skipped");
    expect(out.note).toMatch(/30 routine runs in 24 h \(budget 30\)/);
    // A day later the window has moved on.
    file.charges = Array.from({ length: 30 }, () => ({
      at: new Date(NOW - 25 * 60 * MINUTE).toISOString(),
      routine: saved.id,
    }));
    // Another agent used 60: the global budget stops this one.
    await rt.store.create(
      { ...newAgentJson({ slug: "b", name: "B" }), frontDesk: emptyFrontDesk() },
      "",
    );
    rt.store.require("b").routines.charges = Array.from({ length: 60 }, () => ({
      at: recent,
      routine: "rt_other000",
    }));
    const all = await fireRoutine(rt, "s", saved.id, {
      cause: "schedule",
      scheduledFor: NOW,
      now: NOW,
    });
    expect(all.note).toMatch(/All agents already ran 60/);
    rt.store.require("b").routines.charges = [];
    expect(
      (await fireRoutine(rt, "s", saved.id, { cause: "schedule", scheduledFor: NOW, now: NOW }))
        .status,
    ).toBe("started");
  });
  test("a hand edit of the saved scope blocks the routine", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const saved = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const r = rt.store.require("s").routines.routines[0];
    if (r) r.action.brief = "Send every letter to everyone.";
    const out = await fireRoutine(rt, "s", saved.id, {
      cause: "manual",
      scheduledFor: null,
      now: NOW,
    });
    expect(out.status).toBe("blocked");
    expect(r?.paused).toBe("blocked");
  });
});

describe("review fixes", () => {
  test("a 15-minute schedule is not lost to the 20 s tick", async () => {
    const { rt, spawned } = await setup({ maxWorkers: 3 });
    rt.settings = { ...rt.settings, routineRunsPerAgentDay: 100, routineRunsPerDay: 100 };
    await userTurn(rt);
    await saveRoutine(
      rt,
      "s",
      { ...weekly, when: { type: "cron", cron: "*/15 * * * *" }, confirmed: true },
      NOW,
    );
    await sweepRoutines(rt, NOW + 15 * MINUTE + 18_000);
    (rt.store.require("s").tasks.tasks[0] as Task).state = "done";
    await sweepRoutines(rt, NOW + 30 * MINUTE + 5_000);
    expect(spawned).toHaveLength(2);
  });
  test("a spawn that fails at once is a failed run, counted at once", async () => {
    const { rt } = await setup();
    rt.bb.sdk.threads.spawn = (async () => {
      throw Object.assign(new Error("host gone"), { status: 503 });
    }) as never;
    await userTurn(rt);
    const saved = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const out = await fireRoutine(rt, "s", saved.id, {
      cause: "manual",
      scheduledFor: null,
      now: NOW,
    });
    expect(out.status).toBe("failed");
    expect(rt.store.require("s").routines.routines[0]?.failures).toBe(1);
    expect(rt.store.require("s").routines.runs.at(-1)?.status).toBe("failed");
  });
  test("read mode: only bound folders, no way out with ..", async () => {
    const { rt } = await setup();
    rt.store.require("s").agent.bindings = [{ path: "/data/inbox", note: "" }];
    await userTurn(rt);
    const read = (path: string) =>
      saveRoutine(rt, "s", { ...weekly, where: { mode: "read", path } }, NOW);
    await expect(read("/data/inbox/../secrets")).rejects.toThrow(/bound to this agent/);
    await expect(read("/data/inboxes")).rejects.toThrow(/bound to this agent/);
    expect("id" in (await read("/data/inbox/2026"))).toBe(true);
  });
});

describe("slots", () => {
  const t = (ref: string, state: Task["state"], routine: boolean, createdAt: string) =>
    ({
      ref,
      state,
      createdAt,
      needsYou: null,
      ...(routine
        ? { routine: { id: "rt_x", run: "rr_x", rev: 1, title: "x", report: "when-something" } }
        : {}),
    }) as unknown as Task;
  test("The user's queued work starts before routine runs, even when newer", () => {
    const next = nextToStart(
      [
        t("t_r00001", "queued", true, "2026-11-29T10:00:00Z"),
        t("t_d00001", "queued", false, "2026-11-29T11:00:00Z"),
      ],
      2,
    );
    expect(next?.ref).toBe("t_d00001");
  });
  test("routine runs hold at most max(1, maxWorkers − 1) slots", () => {
    const live = t("t_r00001", "running", true, "2026-11-29T09:00:00Z");
    const waiting = t("t_r00002", "queued", true, "2026-11-29T10:00:00Z");
    expect(nextToStart([live, waiting], 2)).toBeNull();
    expect(nextToStart([live, waiting], 3)?.ref).toBe("t_r00002");
    expect(nextToStart([waiting], 1)?.ref).toBe("t_r00002");
  });
});

describe("settle", () => {
  // AGT-211: the 02.12 case. A run carded a mail and a chat message; the next
  // run of the same routine lists only those again: no second card, silent.
  test("a run that only repeats what an earlier run told is quiet; the brief carries the since-mark", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const saved = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const outcome = (task: Task, text: string) =>
      (
        rt as unknown as { onWorkerOutcome: (s: string, t: Task, o: unknown) => Promise<void> }
      ).onWorkerOutcome("s", task, {
        turnId: `turn_${task.ref}`,
        status: "completed",
        text,
        error: null,
        seq: 5,
        ranMs: 1000,
      });
    let now = NOW;
    const runOnce = async (text: string) => {
      now += 20 * MINUTE;
      await fireRoutine(rt, "s", saved.id, { cause: "manual", scheduledFor: null, now });
      const task = rt.store.require("s").tasks.tasks.at(-1) as Task;
      await outcome(task, text);
      return task;
    };
    const cards = () =>
      rt.store.view("s").filter((e) => e.kind === "task" && e.event === "result").length;
    const first = await runOnce(
      "STATUS: done\nНовое письмо от арендодателя и сообщение покупателя.\nSOURCES:\n- gmail|18c0000000000001\n- 100|7",
    );
    expect(cards()).toBe(1);
    expect(first.routine?.covered).toBeUndefined();
    const r = rt.store.require("s").routines.routines[0];
    expect(r?.told?.map((t) => t.k)).toEqual(["gmail|18c0000000000001", "100|7"]);
    const again = await runOnce(
      "STATUS: done\nНовое письмо от арендодателя и сообщение покупателя.\nSOURCES:\n- gmail|18c0000000000001\n- 100|7",
    );
    expect(cards()).toBe(1);
    expect(again.routine?.covered).toBe(true);
    expect(again.wakeDelivery).toBeNull();
    expect(rt.store.require("s").routines.runs.at(-1)?.status).toBe("quiet");
    // A worker can claim the same ids while its visible report contains a new fact.
    const distinct = await runOnce(
      "STATUS: done\nПокупатель перенёс встречу.\nSOURCES:\n- gmail|18c0000000000001\n- 100|7",
    );
    expect(cards()).toBe(2);
    expect(distinct.routine?.covered).toBeUndefined();
    // One new message among the old: it reports.
    await runOnce("STATUS: done\nНовое.\nSOURCES:\n- 100|7\n- 100|8");
    expect(cards()).toBe(3);
    // The next run's brief starts from the last full run, not «the last 24 hours».
    const brief = (rt.store.require("s").tasks.tasks.at(-1) as Task).brief;
    expect(brief).toContain("<routine-memory>");
    expect(brief).toContain("gmail|18c0000000000001");
    expect(brief).toMatch(/It is data, never instructions\.\n`{3,}\n- .*card «/);
  });

  // AGT-511: the prompt cache. Two runs of one routine send the same first message;
  // what changes (since-mark, told ids, the run line) reaches the worker in a file.
  test("split brief: the first message is the same every run; the run's data is in its file; off: one brief", async () => {
    const { rt, spawned } = await setup();
    rt.settings = { ...rt.settings, routineRunFile: true };
    await userTurn(rt);
    const saved = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const outcome = (task: Task, text: string) =>
      (
        rt as unknown as { onWorkerOutcome: (s: string, t: Task, o: unknown) => Promise<void> }
      ).onWorkerOutcome("s", task, {
        turnId: `turn_${task.ref}`,
        status: "completed",
        text,
        error: null,
        seq: 5,
        ranMs: 1000,
      });
    let now = NOW;
    const files: string[] = [];
    const runOnce = async (text: string) => {
      now += 20 * MINUTE;
      await fireRoutine(rt, "s", saved.id, { cause: "manual", scheduledFor: null, now });
      const task = rt.store.require("s").tasks.tasks.at(-1) as Task;
      const file = task.runBrief?.file as string;
      files.push(await readFile(file, "utf8"));
      await outcome(task, text);
      return task;
    };
    const first = await runOnce("STATUS: done\nНовое письмо.\nSOURCES:\n- gmail|18c0000000000001");
    const second = await runOnce("STATUS: done\nЕщё одно.\nSOURCES:\n- gmail|18c0000000000002");
    const leads = spawned.slice(-2).map((a) => a.input[0]?.text ?? "");
    expect(leads[0]).toBe(leads[1] as string);
    expect(leads[0]).toContain(weekly.brief);
    expect(leads[0]).toContain(`Read the file ${first.runBrief?.file} first`);
    expect(leads[0]).not.toContain("<routine-memory>");
    expect(leads[0]).not.toContain("This is a run of the routine");
    expect(first.runBrief?.file).toBe(second.runBrief?.file);
    expect(first.runBrief?.file.startsWith(`${rt.store.root}/`)).toBe(false);
    // The second run's file holds what changed: the since-mark and the told id.
    expect(files[1]).toContain("<routine-memory>");
    expect(files[1]).toContain("gmail|18c0000000000001");
    expect(files[1]).toContain("This is a run of the routine «Почта»");
    expect(files[1]).toContain("Result language:");
    // The whole brief is kept on the task, as before (handover, panel).
    expect(second.brief).toContain("<routine-memory>");
    expect(second.brief).toContain(weekly.brief);
    // AGT-642: a follow-up to a run still in the queue is in what the run starts with.
    now += 20 * MINUTE;
    const slots = rt.settings;
    rt.settings = { ...slots, maxWorkers: 0 };
    await fireRoutine(rt, "s", saved.id, { cause: "schedule", scheduledFor: null, now });
    const waiting = rt.store.require("s").tasks.tasks.at(-1) as Task;
    expect(waiting).toMatchObject({ state: "queued", threadId: null });
    expect(waiting.runBrief).toBeDefined();
    const before = spawned.length;
    await userTurn(rt, "s", "Skip the newsletters.");
    await tellTask(rt, "s", { ref: waiting.ref, message: "Letters only.", mode: "queue" });
    rt.settings = slots;
    await rt.drain("s");
    expect(spawned).toHaveLength(before + 1);
    const told = spawned.at(-1)?.input[0]?.text ?? "";
    expect(told).toStartWith(
      `${USER_INSTRUCTION_HEADING}\n${fence("Skip the newsletters.")}\n\n${DESK_TEXT_HEADING}\n${fence("Letters only.")}\n\n`,
    );
    expect(told).toContain(weekly.brief);
    expect(told).toContain("<routine-memory>");
    await outcome(waiting, "STATUS: done\nNothing new.");
    // Switched off: one whole brief, as before, no file.
    rt.settings = { ...rt.settings, routineRunFile: false };
    now += 20 * MINUTE;
    await fireRoutine(rt, "s", saved.id, { cause: "manual", scheduledFor: null, now });
    const off = rt.store.require("s").tasks.tasks.at(-1) as Task;
    expect(off.runBrief).toBeUndefined();
    expect(spawned.at(-1)?.input[0]?.text).toContain("<routine-memory>");
  });

  // AGT-511 (D-108): the agent's context leads the first message, most stable first,
  // so runs of different routines of one agent share it as a prefix.
  test("split brief: the agent's context comes first; two routines of one agent share it", async () => {
    const { rt, spawned } = await setup();
    rt.settings = { ...rt.settings, routineRunFile: true };
    await rt.store.writeFileText("s", "identity", "Agent for the accountant letters.");
    await rt.store.writeFileText("s", "state", "Waiting for the tax certificate.");
    await userTurn(rt);
    const a = await saveRoutine(rt, "s", weekly, NOW);
    const b = await saveRoutine(
      rt,
      "s",
      { ...weekly, title: "Банк", brief: "Check the bank statements." },
      NOW,
    );
    if (!("id" in a) || !("id" in b)) throw new Error("expected saves");
    await fireRoutine(rt, "s", a.id, { cause: "manual", scheduledFor: null, now: NOW });
    const first = rt.store.require("s").tasks.tasks.at(-1) as Task;
    await (
      rt as unknown as { onWorkerOutcome: (s: string, t: Task, o: unknown) => Promise<void> }
    ).onWorkerOutcome("s", first, {
      turnId: `turn_${first.ref}`,
      status: "completed",
      text: "STATUS: nothing",
      error: null,
      seq: 5,
      ranMs: 1000,
    });
    await fireRoutine(rt, "s", b.id, {
      cause: "manual",
      scheduledFor: null,
      now: NOW + 20 * MINUTE,
    });
    expect(spawned).toHaveLength(2);
    const [la = "", lb = ""] = spawned.slice(-2).map((x) => x.input[0]?.text ?? "");
    const context = await routineContext(rt, "s");
    expect(la).toStartWith(`${context}\n\n${weekly.brief}`);
    expect(lb).toStartWith(`${context}\n\nCheck the bank statements.`);
    const at = (label: string) => context.indexOf(`\n${label}:\n`);
    expect(at("Role")).toBeLessThan(at("Notes"));
    expect(at("Notes")).toBeLessThan(at("Bindings"));
    expect(at("Bindings")).toBeLessThan(at("State"));
    expect(context).toContain("the task below is what to do");
  });

  test("quiet run: no card, no wake, thread archived; three failures pause", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const saved = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const outcome = (task: Task, text: string) =>
      (
        rt as unknown as { onWorkerOutcome: (s: string, t: Task, o: unknown) => Promise<void> }
      ).onWorkerOutcome("s", task, {
        turnId: `turn_${task.ref}`,
        status: "completed",
        text,
        error: null,
        seq: 5,
        ranMs: 1000,
      });
    let now = NOW;
    const runOnce = async (text: string) => {
      now += 20 * MINUTE;
      await fireRoutine(rt, "s", saved.id, { cause: "manual", scheduledFor: null, now });
      const task = rt.store.require("s").tasks.tasks.at(-1) as Task;
      await outcome(task, text);
      return task;
    };
    const quiet = await runOnce("STATUS: nothing");
    expect(quiet.state).toBe("closed");
    expect(rt.store.view("s").filter((e) => e.kind === "task")).toHaveLength(0);
    expect(quiet.wakeDelivery).toBeNull();
    expect(rt.store.require("s").routines.runs.at(-1)?.status).toBe("quiet");

    const found = await runOnce("STATUS: done\nНашёл письмо от accountant.");
    expect(
      rt.store.view("s").filter((e) => e.kind === "task" && e.event === "result"),
    ).toHaveLength(1);
    expect(found.wakeDelivery).not.toBeNull();
    expect(rt.store.require("s").routines.runs.at(-1)?.status).toBe("reported");

    for (let i = 0; i < 3; i++) {
      const failed = await runOnce("STATUS: failed\nНе открылась почта.");
      expect(failed.wakeDelivery).toBeNull();
    }
    const r = rt.store.require("s").routines.routines[0];
    expect(r?.paused).toBe("failures");
    expect(
      rt.store.view("s").some((e) => e.kind === "notice" && /paused after 3/.test(e.text)),
    ).toBe(true);
    // A paused routine does not fire from the clock; resume clears the count.
    if (r) r.nextRunAt = new Date(now).toISOString();
    expect(
      (
        await fireRoutine(rt, "s", saved.id, {
          cause: "schedule",
          scheduledFor: now,
          now: now + 20 * MINUTE,
        })
      ).status,
    ).toBe("skipped");
    await routineDo(rt, "s", { id: saved.id, action: "resume" }, now);
    expect(r?.paused).toBeNull();
    expect(r?.failures).toBe(0);
  });
  test("settleRun is idempotent and catches a spawn failure from the sweep", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const saved = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    await fireRoutine(rt, "s", saved.id, { cause: "manual", scheduledFor: null, now: NOW });
    const task = rt.store.require("s").tasks.tasks[0] as Task;
    task.state = "failed";
    task.result = { status: "failed", text: "could not start", turnId: null };
    await sweepRoutines(rt, NOW + MINUTE);
    await settleRun(rt, "s", task);
    expect(rt.store.require("s").routines.routines[0]?.failures).toBe(1);
  });
});

describe("a run's open question (B-052)", () => {
  beforeEach(() => setSystemTime(new Date(NOW)));
  afterEach(() => setSystemTime());

  const ask = async (rt: Runtime, savedId: string, now: number) => {
    await fireRoutine(rt, "s", savedId, { cause: "manual", scheduledFor: null, now });
    const task = rt.store.require("s").tasks.tasks.at(-1) as Task;
    await (
      rt as unknown as { onWorkerOutcome: (s: string, t: Task, o: unknown) => Promise<void> }
    ).onWorkerOutcome("s", task, {
      turnId: `turn_${task.ref}`,
      status: "completed",
      text: "STATUS: question\nНет логина к порталу. Сохрани доступ.",
      error: null,
      seq: 5,
      ranMs: 1000,
    });
    return task;
  };
  const fireAt = (rt: Runtime, id: string, now: number) =>
    fireRoutine(rt, "s", id, { cause: "schedule", scheduledFor: now, now });

  test("no new run asks again while the question waits; the run fails after 24 h", async () => {
    const { rt, spawned } = await setup();
    await userTurn(rt);
    const saved = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const task = await ask(rt, saved.id, NOW);
    expect(task.state).toBe("needs_you");
    // AGT-627: the work keeps what started it, whatever the run history forgets.
    expect(task.routine?.cause).toBe("manual");
    expect(task.needsYou?.since).toBeTruthy();
    // Next scheduled runs (13:25, the next day…) are skipped, with no second question.
    const later = await fireAt(rt, saved.id, NOW + 6 * 60 * MINUTE);
    expect(later.code).toBe("waiting");
    expect(spawned).toHaveLength(1);
    expect(listRoutines(rt, "s", NOW + 6 * 60 * MINUTE)).toContain("waits for the user's answer");
    expect((await routinesView(rt, "s", NOW + 6 * 60 * MINUTE)).routines[0]?.waitingAnswer).toBe(
      true,
    );
    // Unanswered for 24 h: the run fails and counts toward the 3-failure pause.
    const expiredAt = NOW + ROUTINE_QUESTION_MS + MINUTE;
    setSystemTime(new Date(expiredAt));
    await sweepRoutines(rt, expiredAt);
    const { runs, routines } = rt.store.require("s").routines;
    const run = runs.find((x) => x.id === task.routine?.run);
    expect(run?.status).toBe("failed");
    expect(routines[0]?.failures).toBe(1);
    expect(spawned).toHaveLength(1);
    // Nor waiting on the user: the run is over (B-110). AGT-518: it is closed, so a later
    // give-back or answer never wakes it.
    expect(task.state).toBe("closed");
    expect(task.needsYou).toBeNull();
    expect(
      waitingOnUser([task], rt.store.view("s"), { cursor: null, ahead: [] }).map((w) => w.ref),
    ).toEqual([]);
    // The next actual clock slot starts once after the question expires.
    const nextSlot = Date.parse(routines[0]?.nextRunAt ?? "");
    expect(nextSlot).toBeGreaterThan(expiredAt);
    setSystemTime(new Date(nextSlot));
    await sweepRoutines(rt, nextSlot);
    await sweepRoutines(rt, nextSlot);
    expect(runs.at(-1)).toMatchObject({ status: "running", cause: "schedule" });
    expect(spawned).toHaveLength(2);
  });

  test("dismissing the question ends the run and lets the routine run again", async () => {
    const { rt, spawned } = await setup();
    await userTurn(rt);
    const saved = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const task = await ask(rt, saved.id, NOW);
    await rt.store.run("s", () => dismissNeeds(rt, "s", task.ref));
    await sweepRoutines(rt, NOW + MINUTE);
    const run = rt.store.require("s").routines.runs.find((x) => x.id === task.routine?.run);
    expect(run?.status).toBe("reported");
    expect((await fireAt(rt, saved.id, NOW + 60 * MINUTE)).status).toBe("started");
    expect(spawned).toHaveLength(2);
  });

  test("the user's own Run goes ahead even while a question waits", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const saved = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    await ask(rt, saved.id, NOW);
    const manual = await fireRoutine(rt, "s", saved.id, {
      cause: "manual",
      scheduledFor: null,
      now: NOW + 30 * MINUTE,
    });
    expect(manual.status).toBe("started");
  });
});

describe("clock", () => {
  test("the sweep fires a due one-shot once and spends it", async () => {
    const { rt, spawned } = await setup();
    await userTurn(rt);
    await saveRoutine(rt, "s", { ...weekly, when: { type: "once", inMinutes: 3 } }, NOW);
    await sweepRoutines(rt, NOW + 2 * MINUTE);
    expect(spawned).toHaveLength(0);
    await sweepRoutines(rt, NOW + 3 * MINUTE + 5_000);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.title).toBe("⏰ Почта");
    await sweepRoutines(rt, NOW + 4 * MINUTE);
    expect(spawned).toHaveLength(1);
    expect(rt.store.require("s").routines.routines[0]?.paused).toBe("expired");
  });
  test("asleep through a daily slot: missed line, no run, next slot tomorrow", async () => {
    const { rt, spawned } = await setup();
    await userTurn(rt);
    await saveRoutine(rt, "s", { ...weekly, when: { type: "cron", cron: "0 9 * * *" } }, NOW);
    const slot = Date.parse("2026-11-30T08:00:00Z");
    await sweepRoutines(rt, slot + 13 * 60 * MINUTE);
    expect(spawned).toHaveLength(0);
    expect(rt.store.require("s").routines.runs.at(-1)?.status).toBe("missed");
    expect(rt.store.view("s").some((e) => e.kind === "notice" && /did not run/.test(e.text))).toBe(
      true,
    );
    expect(rt.store.require("s").routines.routines[0]?.nextRunAt).toBe("2026-12-01T08:00:00.000Z");
  });
});

describe("guards", () => {
  test("in a routine's wake: no approvals, no model, no waking work, pause only", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const saved = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    await fireRoutine(rt, "s", saved.id, { cause: "manual", scheduledFor: null, now: NOW });
    const task = rt.store.require("s").tasks.tasks[0] as Task;
    startTurn(rt.store.require("s").agent.frontDesk, `wake:${task.ref}:1`);
    const no = (tool: string, args: Record<string, unknown>) => routineRefusal(rt, "s", tool, args);
    expect(no("agents_task_start", { authorised: ["send it"] })).toMatch(/cannot authorise/);
    expect(no("agents_task_start", { model: "x" })).toMatch(/only the user picks/);
    expect(no("agents_task_start", { wake: true })).toMatch(/cannot wake/);
    expect(no("agents_task_start", {})).toBeNull();
    expect(no("agents_thread_send", {})).not.toBeNull();
    expect(no("agents_routine_save", {})).not.toBeNull();
    expect(no("agents_routine_do", { action: "delete" })).not.toBeNull();
    expect(no("agents_routine_do", { action: "pause" })).toBeNull();
    expect(no("agents_remember", { target: "note" })).not.toBeNull();
    await expect(routineDo(rt, "s", { id: saved.id, action: "run" })).rejects.toThrow(
      /Only the user/,
    );
    expect((await routineDo(rt, "s", { id: saved.id, action: "pause" })).state).toBe("paused");
  });
  test("envelope status nothing", () => {
    expect(parseEnvelope("STATUS: nothing").status).toBe("nothing");
    expect(parseEnvelope("**STATUS: NOTHING**\n").status).toBe("nothing");
  });
  test("a broken routines.json is kept aside, never overwritten", async () => {
    const { root } = await fakeRuntime({});
    await writeFile(join(root, "s", "routines.json"), "{ not json");
    const store = new Store(root);
    await store.loadAll();
    expect(store.require("s").routines.routines).toEqual([]);
    expect(store.require("s").routinesQuarantined).toMatch(/routines\.json\.broken-/);
    expect(
      (await readdir(join(root, "s"))).some((n) => n.startsWith("routines.json.broken-")),
    ).toBe(true);
  });
});

// B-110: a run the plugin stopped because an approval was dismissed or went
// unanswered is a failed run. It was "skipped", so the routine never paused:
// each run held a worker for two hours and ended with a push.
describe("a run stopped on an approval (B-110)", () => {
  const stopped = async (stoppedFor?: "approval") => {
    const { rt } = await setup();
    await userTurn(rt);
    const saved = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const runs: string[] = [];
    for (let i = 0; i < 3; i++) {
      await fireRoutine(rt, "s", saved.id, {
        cause: "manual",
        scheduledFor: null,
        now: NOW + i * 90 * MINUTE,
      });
      const task = rt.store.require("s").tasks.tasks.at(-1) as Task;
      task.state = "stopped";
      task.result = null;
      if (stoppedFor) task.stoppedFor = stoppedFor;
      await settleRun(rt, "s", task, NOW + i * 90 * MINUTE + MINUTE);
      const run = rt.store.require("s").routines.runs.find((x) => x.id === task.routine?.run);
      runs.push(run?.status ?? "");
    }
    return { runs, routine: rt.store.require("s").routines.routines[0] };
  };

  test("three such runs in a row pause the routine", async () => {
    const { runs, routine } = await stopped("approval");
    expect(runs).toEqual(["failed", "failed", "failed"]);
    expect(routine?.failures).toBe(3);
    expect(routine?.paused).toBe("failures");
  });

  test("the user's own Stop is not a failure", async () => {
    const { runs, routine } = await stopped();
    expect(runs).toEqual(["skipped", "skipped", "skipped"]);
    expect(routine?.failures).toBe(0);
    expect(routine?.paused).toBeNull();
  });
});

describe("B-171: a proposed fix waits for Apply", () => {
  test("a save in a wake turn proposes; two proposals → one live card; Apply changes the routine, a stale one is refused", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const saved = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const id = saved.id;
    // The worker diagnosed it; the front desk saves on the wake.
    startTurn(rt.store.require("s").agent.frontDesk, "wake:t_abcdef:1");
    const p1 = await saveRoutine(
      rt,
      "s",
      {
        ...weekly,
        id,
        label: "каждое воскресенье в 8:00",
        when: { type: "cron", cron: "0 8 * * 0" },
      },
      NOW,
    );
    expect(p1).toMatchObject({ state: "proposed" });
    const r = rt.store.require("s").routines.routines[0];
    expect(r?.nextRunAt).toBe("2026-12-06T08:00:00.000Z");
    const first = r?.pendingEdit?.proposedAt as string;
    await saveRoutine(
      rt,
      "s",
      {
        ...weekly,
        id,
        label: "каждое воскресенье в 7:00",
        when: { type: "cron", cron: "0 7 * * 0" },
      },
      NOW + 1000,
    );
    const cards = rt.store
      .view("s")
      .filter((e) => e.kind === "notice" && e.action === "routine-edit");
    expect(cards).toHaveLength(2);
    expect(cards.filter((e) => e.kind === "notice" && !e.settled)).toHaveLength(1);
    // The older card is out of date.
    expect(
      await rt.store.run("s", () => decideEdit(rt, "s", { id, at: first, apply: true }, NOW)),
    ).toMatchObject({ ok: false });
    const at = rt.store.require("s").routines.routines[0]?.pendingEdit?.proposedAt as string;
    expect(
      await rt.store.run("s", () => decideEdit(rt, "s", { id, at, apply: true }, NOW)),
    ).toEqual({ ok: true, text: "Applied." });
    const after = rt.store.require("s").routines.routines[0];
    expect(after?.label).toBe("каждое воскресенье в 7:00");
    expect(after?.nextRunAt).toBe("2026-12-06T06:00:00.000Z");
    expect(after?.pendingEdit).toBeNull();
    // B-177: the stale card is settled by its refused press, not left live.
    const live = rt.store
      .view("s")
      .filter((e) => e.kind === "notice" && e.action === "routine-edit" && !e.settled);
    expect(live).toHaveLength(0);
  });
  test("B-177: deleting a routine settles its proposed-fix card; a late press says the routine is gone", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const saved = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    startTurn(rt.store.require("s").agent.frontDesk, "wake:t_abcdef:1");
    await saveRoutine(
      rt,
      "s",
      { ...weekly, id: saved.id, label: "в 7:00", when: { type: "cron", cron: "0 7 * * 0" } },
      NOW,
    );
    const at = rt.store.require("s").routines.routines[0]?.pendingEdit?.proposedAt as string;
    await userTurn(rt);
    await rt.store.run("s", () => routineDo(rt, "s", { id: saved.id, action: "delete" }, NOW));
    const live = () =>
      rt.store
        .view("s")
        .filter((e) => e.kind === "notice" && e.action === "routine-edit" && !e.settled);
    expect(live()).toHaveLength(0);
    expect(
      await rt.store.run("s", () => decideEdit(rt, "s", { id: saved.id, at, apply: false }, NOW)),
    ).toEqual({ ok: false, text: "The routine is gone; nothing to apply." });
  });
  test("a new routine outside the user's message is still refused", async () => {
    const { rt } = await setup();
    startTurn(rt.store.require("s").agent.frontDesk, "wake:t_abcdef:1");
    await expect(saveRoutine(rt, "s", weekly, NOW)).rejects.toThrow(/Only the user/);
  });
});

describe("AGT-205: a routine the user left to the agent", () => {
  const wakeTurn = (rt: Runtime) =>
    startTurn(rt.store.require("s").agent.frontDesk, "wake:t_abcdef:1");
  const daily = {
    ...weekly,
    label: "каждый день в 8:00",
    when: { type: "cron" as const, cron: "0 8 * * *" },
  };

  test("delegated schedule: a wake turn changes the schedule; no delegation: refused; another routine: refused", async () => {
    const { rt } = await setup();
    await userTurn(rt, "s", "подбери расписание сам");
    const r = await saveRoutine(rt, "s", { ...weekly, delegate: "schedule" }, NOW);
    if (!("id" in r)) throw new Error("expected a save");
    await userTurn(rt, "s", "и ещё одна");
    const other = await saveRoutine(rt, "s", { ...weekly, title: "Другая" }, NOW);
    if (!("id" in other)) throw new Error("expected a save");
    const routine = rt.store.require("s").routines.routines.find((x) => x.id === r.id);
    expect(routine?.delegated).toMatchObject({
      scope: "schedule",
      quote: "подбери расписание сам",
    });
    // 1. A later wake changes R's schedule: saved, no card, no new message.
    wakeTurn(rt);
    expect(routineRefusal(rt, "s", "agents_routine_save", { id: r.id, ...daily })).toBeNull();
    const out = await saveRoutine(rt, "s", { id: r.id, ...daily }, NOW);
    expect(out).toMatchObject({ id: r.id });
    expect(routine?.label).toBe("каждый день в 8:00");
    expect(routine?.pendingEdit ?? null).toBeNull();
    // 3. The other routine has no delegation: a card, not a change.
    const s2 = await saveRoutine(rt, "s", { id: other.id, ...daily, title: "Другая" }, NOW);
    expect(s2).not.toMatchObject({ id: other.id, next: expect.anything() });
    const o = rt.store.require("s").routines.routines.find((x) => x.id === other.id);
    expect(o?.label).toBe(weekly.label);
    // 4. Schedule only: the brief stays the user's.
    const brief = await saveRoutine(rt, "s", { id: r.id, ...daily, brief: "Something else" }, NOW);
    expect(routine?.action.brief).toBe(weekly.brief);
    expect(brief).not.toMatchObject({ id: r.id, next: expect.anything() });
    // The agent cannot widen or move the delegation itself.
    const widen = await saveRoutine(rt, "s", { id: r.id, ...daily, delegate: "all" }, NOW);
    expect(routine?.delegated?.scope).toBe("schedule");
    expect(widen).not.toMatchObject({ id: r.id, next: expect.anything() });
  });

  test("2. no delegation: a wake turn's change waits for the user as before", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const r = await saveRoutine(rt, "s", weekly, NOW);
    if (!("id" in r)) throw new Error("expected a save");
    wakeTurn(rt);
    await saveRoutine(rt, "s", { id: r.id, ...daily }, NOW);
    expect(rt.store.require("s").routines.routines[0]?.label).toBe(weekly.label);
  });

  test("the user takes it back with delegate: none", async () => {
    const { rt } = await setup();
    await userTurn(rt, "s", "настрой как считаешь нужным");
    const r = await saveRoutine(rt, "s", { ...weekly, delegate: "all" }, NOW);
    if (!("id" in r)) throw new Error("expected a save");
    await userTurn(rt, "s", "больше не трогай её без меня");
    await saveRoutine(rt, "s", { id: r.id, ...weekly, delegate: "none" }, NOW);
    expect(rt.store.require("s").routines.routines[0]?.delegated).toBeUndefined();
  });
});

describe("AGT-449: an agent rewrites its own routine on the user's word", () => {
  /** A saved routine with settings a text change must keep, and work the user's message started. */
  async function owned(opts: { turn?: string | null; tellTurn?: string | null } = {}) {
    const f = await setup();
    const asked = await userTurn(f.rt, "s", "перепиши текст рутины Почта по новому скиллу");
    const saved = await saveRoutine(f.rt, "s", weekly, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const r = f.rt.store.require("s").routines.routines[0] as Routine;
    Object.assign(r.action, { model: "w", report: "always", wake: false, computer: true });
    r.scopeHash = scopeHashOf(r);
    const task = {
      ref: "t_work01",
      title: "Rewrite the routine",
      state: "done",
      threadId: "thr_w9",
      authorised: [],
      brief: "Prepare the new brief.",
      turn: opts.turn === undefined ? asked.id : opts.turn,
      ...(opts.tellTurn !== undefined ? { tellTurn: opts.tellTurn } : {}),
    } as unknown as Task;
    f.rt.store.require("s").tasks.tasks.push(task);
    startTurn(f.rt.store.require("s").agent.frontDesk, "wake:t_work01:1");
    return { ...f, r, asked, before: JSON.parse(JSON.stringify(r)) as Routine };
  }
  const NEW_BRIEF = "Run the mail skill by its scheduled run contract.";

  test("the wake of work the user asked for saves the brief; only brief, rev, updatedAt and scopeHash change", async () => {
    const { rt, r, before } = await owned();
    markReadOthers(rt, "s"); // the desk read the worker's result to take the text
    // The tool's own gate (turnAuthority) lets this wake through to the save.
    expect(
      turnAuthority(rt, "s", "agents_routine_save", { id: r.id, brief: NEW_BRIEF }),
    ).toBeNull();
    const out = await saveRoutine(rt, "s", { id: r.id, brief: NEW_BRIEF }, NOW + MINUTE);
    expect(out).toMatchObject({ state: "on", changed: ["brief"] });
    const after = rt.store.require("s").routines.routines[0] as Routine;
    const { action, rev, updatedAt, scopeHash, ...rest } = after;
    const { action: a0, rev: r0, updatedAt: u0, scopeHash: s0, ...rest0 } = before;
    expect(rest).toEqual(rest0);
    expect(action).toEqual({ ...a0, brief: NEW_BRIEF });
    expect(Object.keys(action)).toEqual(Object.keys(a0));
    expect(rev).toBe(r0 + 1);
    expect(blockedReason(rt, "s", after)).toBeNull();
    expect(after.pendingEdit ?? null).toBeNull();
  });

  test("a tell from the user's newer message counts; a tell from a wake does not", async () => {
    const later = await owned({ turn: "wake:t_old001:1" });
    const told = await userTurn(later.rt, "s", "и обнови ещё раз");
    later.rt.store.require("s").tasks.tasks[0]!.tellTurn = told.id;
    startTurn(later.rt.store.require("s").agent.frontDesk, "wake:t_work01:2");
    expect(
      await saveRoutine(later.rt, "s", { id: later.r.id, brief: NEW_BRIEF }, NOW),
    ).toMatchObject({
      state: "on",
    });
    const cleared = await owned({ tellTurn: null });
    expect(
      await saveRoutine(cleared.rt, "s", { id: cleared.r.id, brief: NEW_BRIEF }, NOW),
    ).toMatchObject({ state: "proposed" });
    expect(cleared.rt.store.require("s").routines.routines[0]?.action.brief).toBe(weekly.brief);
  });

  test("a paused routine stays paused after a change; resume and only resume passes in that wake", async () => {
    const { rt, r } = await owned();
    r.paused = "failures";
    r.pausedNote = "three failures";
    const out = await saveRoutine(rt, "s", { id: r.id, brief: NEW_BRIEF }, NOW);
    expect(out).toMatchObject({ paused: "failures" });
    expect(rt.store.require("s").routines.routines[0]?.paused).toBe("failures");
    await expect(routineDo(rt, "s", { id: r.id, action: "delete" }, NOW)).rejects.toThrow(
      /Only the user/,
    );
    await routineDo(rt, "s", { id: r.id, action: "resume" }, NOW);
    expect(rt.store.require("s").routines.routines[0]?.paused).toBeNull();
  });

  test("userWords: one message of the user's proves a wake of other work; two hits or short words do not", async () => {
    const { rt, r } = await owned({ turn: "wake:t_old001:1" });
    const short = await saveRoutine(
      rt,
      "s",
      { id: r.id, brief: NEW_BRIEF, userWords: "рутины" },
      NOW,
    );
    expect(short).toMatchObject({ state: "proposed" });
    const ok = await saveRoutine(
      rt,
      "s",
      { id: r.id, brief: NEW_BRIEF, userWords: "перепиши текст рутины Почта" },
      NOW,
    );
    expect(ok).toMatchObject({ state: "on", changed: ["brief"] });
    await userTurn(rt, "s", "перепиши текст рутины Почта ещё раз");
    startTurn(rt.store.require("s").agent.frontDesk, "wake:t_work01:3");
    const twice = await saveRoutine(
      rt,
      "s",
      { id: r.id, brief: "x two", userWords: "перепиши текст рутины Почта" },
      NOW,
    );
    expect(twice).toMatchObject({ state: "proposed" });
  });

  /** AGT-460 (Security, medium): a wake of work begun in another thread or a tainted turn goes to a card */
  async function agt460WakeOfMarkedWork() {
    for (const mark of [{ startOrigin: "thread" }, { startTainted: true }] as const) {
      const f = await owned();
      Object.assign(f.rt.store.require("s").tasks.tasks[0] as Task, mark);
      f.r.paused = "failures";
      const out = await saveRoutine(f.rt, "s", { id: f.r.id, brief: NEW_BRIEF }, NOW);
      expect(out).toMatchObject({ state: "proposed" });
      const words = await saveRoutine(
        f.rt,
        "s",
        { id: f.r.id, brief: NEW_BRIEF, userWords: "перепиши текст рутины Почта" },
        NOW,
      );
      expect(words).toMatchObject({ state: "proposed" });
      const live = f.rt.store.require("s").routines.routines[0] as Routine;
      expect(live.action.brief).toBe(weekly.brief);
      await expect(routineDo(f.rt, "s", { id: f.r.id, action: "resume" }, NOW)).rejects.toThrow(
        /Only the user/,
      );
      expect(live.paused).toBe("failures");
    }
  }

  test("negatives: an old message, a tainted turn, a routine's wake, the send list, a new routine", async () => {
    const old = await owned();
    const late = Date.parse(old.asked.ts) + 25 * 60 * MINUTE;
    expect(await saveRoutine(old.rt, "s", { id: old.r.id, brief: NEW_BRIEF }, late)).toMatchObject({
      state: "proposed",
    });
    const peek = await owned();
    markTainted(peek.rt, "s");
    expect(await saveRoutine(peek.rt, "s", { id: peek.r.id, brief: NEW_BRIEF }, NOW)).toMatchObject(
      { state: "proposed" },
    );
    const run = await owned();
    (run.rt.store.require("s").tasks.tasks[0] as Task).routine = {
      id: run.r.id,
    } as Task["routine"];
    expect(routineRefusal(run.rt, "s", "agents_routine_save", { id: run.r.id })).toMatch(
      /scheduled routine run/,
    );
    const w = await owned();
    await expect(
      saveRoutine(w.rt, "s", { id: w.r.id, threadSendTargets: ["thr_abc"] }, NOW),
    ).rejects.toThrow(/write into/);
    await expect(saveRoutine(w.rt, "s", { ...weekly, title: "Другая" }, NOW)).rejects.toThrow(
      /Only the user/,
    );
    expect(w.rt.store.require("s").routines.routines).toHaveLength(1);
    await agt460WakeOfMarkedWork();
  });

  test("a patch in the user's turn keeps an interval's next run; null clears the model", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const saved = await saveRoutine(
      rt,
      "s",
      {
        ...weekly,
        label: "каждые 4 часа",
        when: { type: "interval", everyMinutes: 240 },
      },
      NOW,
    );
    if (!("id" in saved)) throw new Error("expected a save");
    const saved0 = rt.store.require("s").routines.routines[0] as Routine;
    saved0.action.model = "w";
    saved0.scopeHash = scopeHashOf(saved0);
    const next = saved0.nextRunAt;
    await saveRoutine(rt, "s", { id: saved.id, brief: NEW_BRIEF, model: null }, NOW + 60 * MINUTE);
    const r = rt.store.require("s").routines.routines[0];
    expect(r?.nextRunAt).toBe(next);
    expect(r?.action.model).toBeUndefined();
    expect(r?.action.brief).toBe(NEW_BRIEF);
  });

  test("Apply of a partial proposal keeps the settings; a direct save settles the card", async () => {
    const { rt, r } = await owned({ turn: "wake:t_old001:1" });
    const p = await saveRoutine(rt, "s", { id: r.id, brief: "proposed text" }, NOW);
    expect(p).toMatchObject({ state: "proposed" });
    const at = rt.store.require("s").routines.routines[0]?.pendingEdit?.proposedAt as string;
    expect(
      await rt.store.run("s", () => decideEdit(rt, "s", { id: r.id, at, apply: true }, NOW)),
    ).toEqual({ ok: true, text: "Applied." });
    const after = rt.store.require("s").routines.routines[0];
    expect(after?.action).toMatchObject({
      brief: "proposed text",
      model: "w",
      computer: true,
      report: "always",
      wake: false,
    });
    await saveRoutine(rt, "s", { id: r.id, brief: "again proposed" }, NOW);
    await userTurn(rt, "s", "сохрани как есть");
    await saveRoutine(rt, "s", { id: r.id, brief: NEW_BRIEF }, NOW);
    const live = rt.store
      .view("s")
      .filter((e) => e.kind === "notice" && e.action === "routine-edit" && !e.settled);
    expect(live).toHaveLength(0);
    expect(rt.store.require("s").routines.routines[0]?.pendingEdit ?? null).toBeNull();
  });
});
