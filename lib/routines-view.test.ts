// Step 3 of routines: the agent's Routines screen —
// trigger words, the view behind routines.list, and the buttons behind routines.do.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { rpcContract } from "../contract.ts";
import { fakeRuntime, startTurn, testSettings } from "./fakes.ts";
import { newClientKey } from "./ids.ts";
import { MINUTE } from "./routine-time.ts";
import { saveRoutine, settleRun, sweepRoutines } from "./routines.ts";
import { parseRoutinesFile } from "./routines-file.ts";
import {
  allRoutines,
  cronWords,
  everyWords,
  panelRoutineDo,
  pendingApprovals,
  routinesView,
  triggerWords,
  whenWords,
} from "./routines-view.ts";
import type { Runtime } from "./runtime.ts";
import type { Routine, UserEntry } from "./types.ts";

const NOW = Date.parse("2026-11-29T12:00:00Z"); // Sunday 13:00 in Madrid
const TZ = "Europe/Madrid";
const BOUND = "thr_bound1";

async function setup() {
  const spawned: string[] = [];
  const f = await fakeRuntime(
    {
      spawn: async () => {
        spawned.push("x");
        return { id: `thr_w${spawned.length}` };
      },
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        environmentId: null,
        projectId: "proj_personal",
        status: "active",
      }),
      list: async ({ threadIds }: { threadIds?: string[] }) =>
        (threadIds ?? []).map((id) => ({
          id,
          title: id === BOUND ? "Сборка релиза" : `Тред ${id}`,
          titleFallback: null,
          projectId: "proj_personal",
          updatedAt: NOW - 60 * MINUTE,
        })),
      archive: async () => ({}),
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
  f.rt.settings = { ...testSettings, maxWorkers: 3 };
  f.rt.onRoutineSettled = (slug, task) => settleRun(f.rt, slug, task);
  f.rt.store.bindings.threads[BOUND] = { agent: "s", by: "user", at: new Date(NOW).toISOString() };
  return { ...f, spawned };
}

async function userTurn(rt: Runtime) {
  const e = (await rt.store.append("s", {
    kind: "user",
    text: "каждый будний день в 9 проверь почту",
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
  startTurn(rt.store.require("s").agent.frontDesk, e.id);
}

const brief = "Check the inbox and list what needs the user.";

/** Three routines (cron, once, thread) saved in the user's turn; then the turn ends. */
async function seed(rt: Runtime) {
  await userTurn(rt);
  const ids: string[] = [];
  for (const [title, when] of [
    ["Почта", { type: "cron", cron: "0 9 * * 1-5" }],
    ["Напоминание", { type: "once", at: "2026-11-30T18:30" }],
    ["Разбор сбоя", { type: "thread", thread: "сборка" }],
  ] as const) {
    const out = await saveRoutine(rt, "s", { title, label: title, brief, when }, NOW);
    if (!("id" in out)) throw new Error("expected a save");
    ids.push(out.id);
  }
  startTurn(rt.store.require("s").agent.frontDesk, null);
  return ids as [string, string, string];
}

const finish = (rt: Runtime) => {
  for (const t of rt.store.require("s").tasks.tasks) t.state = "done";
};

describe("words", () => {
  test("cron shapes in plain words; unknown shapes fall back to the raw schedule", () => {
    expect(cronWords("0 9 * * 1-5")).toBe("every weekday 9:00");
    expect(cronWords("30 18 * * 0")).toBe("every Sunday 18:30");
    expect(cronWords("0 9 * * 7")).toBe("every Sunday 9:00");
    expect(cronWords("0 10 * * 0,6")).toBe("every Saturday and Sunday 10:00");
    expect(cronWords("0 8 * * 1,3,5")).toBe("every Mon, Wed, Fri 8:00");
    expect(cronWords("0 8,20 * * *")).toBe("every day 8:00, 20:00");
    expect(cronWords("*/30 * * * *")).toBe("every 30 minutes");
    expect(cronWords("0 */4 * * *")).toBe("every 4 hours");
    expect(cronWords("15 * * * *")).toBe("every hour at :15");
    expect(cronWords("0 9 1 * *")).toBe("on day 1 of every month 9:00");
    expect(cronWords("0 9 * 1 *")).toBeNull();
    expect(cronWords("0 9 * * MON-FRI")).toBe("every weekday 9:00");
    expect(triggerWords({ type: "cron", cron: "0 9 * 1 *", timezone: TZ }, TZ, NOW)).toBe(
      `on the schedule “0 9 * 1 *” ${TZ}`,
    );
  });
  test("times relative to today in the routine's zone", () => {
    expect(whenWords(Date.parse("2026-11-29T17:30:00Z"), TZ, NOW)).toBe("today 18:30");
    expect(whenWords(Date.parse("2026-11-30T08:00:00Z"), TZ, NOW)).toBe("tomorrow 9:00");
    expect(whenWords(Date.parse("2026-11-28T06:05:00Z"), TZ, NOW)).toBe("yesterday 7:05");
    expect(whenWords(Date.parse("2026-12-07T08:00:00Z"), TZ, NOW)).toBe("Mon 7 Dec 9:00");
    expect(whenWords(Date.parse("2027-01-01T08:00:00Z"), TZ, NOW)).toBe("Fri 1 Jan 2027 9:00");
    // 23:30 UTC on the 29th is already the 30th in Madrid.
    expect(whenWords(Date.parse("2026-11-29T23:30:00Z"), TZ, NOW)).toBe("tomorrow 0:30");
  });
  test("intervals, event triggers and one-time routines", () => {
    expect(everyWords(15)).toBe("every 15 minutes");
    expect(everyWords(240)).toBe("every 4 hours");
    expect(everyWords(90)).toBe("every 1 h 30 min");
    expect(everyWords(2880)).toBe("every 2 days");
    expect(triggerWords({ type: "hook" }, TZ, NOW)).toBe("when fired from the command line");
    expect(
      triggerWords({ type: "thread", threadId: BOUND, on: "failed" }, TZ, NOW, "Сборка релиза"),
    ).toBe("when the thread «Сборка релиза» fails");
    expect(triggerWords({ type: "thread", threadId: BOUND, on: "failed" }, TZ, NOW, null)).toBe(
      `when the thread «${BOUND}» fails`,
    );
    expect(triggerWords({ type: "once", at: "2026-11-30T17:30:00Z" }, TZ, NOW)).toBe(
      `once tomorrow 18:30 ${TZ}`,
    );
  });
});

describe("routines.list", () => {
  test("an empty agent: no routines, the budget still shown", async () => {
    const { rt } = await setup();
    const view = rpcContract["routines.list"].output.parse(await routinesView(rt, "s", NOW));
    expect(view.routines).toEqual([]);
    expect(view.agent).toEqual({ used: 0, limit: 30 });
    expect(view.all).toEqual({ used: 0, limit: 60 });
    expect(view.zone).toBe(TZ);
  });
  test("cron, once and thread routines in words, with next run, state and the thread's title", async () => {
    const { rt } = await setup();
    await seed(rt);
    const view = rpcContract["routines.list"].output.parse(await routinesView(rt, "s", NOW));
    const [mail, once, thread] = view.routines;
    expect(mail?.trigger).toBe(`every weekday 9:00 ${TZ}`);
    expect(mail?.next?.when).toBe("tomorrow 9:00");
    expect(mail?.state).toBe("active");
    expect(mail?.last).toBeNull();
    expect(once?.trigger).toBe(`once tomorrow 18:30 ${TZ}`);
    expect(once?.next?.when).toBe("tomorrow 18:30");
    expect(thread?.trigger).toBe("when the thread «Сборка релиза» fails");
    expect(thread?.next).toBeNull();
    expect(thread?.kind).toBe("thread");
  });
});

// AGT-606: the owner's send rules, as every place that turns a routine on shows them.
describe("send rules", () => {
  const host = globalThis as { __bbPluginRuntime?: unknown };
  const before = host.__bbPluginRuntime;
  // What the page's queries answer, by method; the host's own sections and threads.
  let answers: Record<string, unknown> = {};
  beforeAll(() => {
    host.__bbPluginRuntime = {
      react: React,
      pluginSdkApp: {
        experimental_Icon: () => React.createElement("svg"),
        useRpc: () => ({ call: async () => ({}) }),
        experimental_useAppPanel: () => ({}),
        experimental_useRpcQuery: ({ method }: { method: string }) => ({ data: answers[method] }),
        experimental_useSidebarThreads: () => ({
          sections: [{ id: "sec_a", name: "Alpha" }],
          threads: [{ id: "thr_a", displayTitle: "First thread" }],
        }),
      },
    };
  });
  afterAll(() => {
    host.__bbPluginRuntime = before;
  });

  /** Three routines never turned on: all rules, only the outcome rule, none. */
  async function rules() {
    const { rt } = await setup();
    await seed(rt);
    const routines = rt.store.require("s").routines.routines;
    for (const r of routines) Object.assign(r, { paused: "user", approvedAt: null });
    const [all, outcomes] = routines as [Routine, Routine, Routine];
    all.sendSections = [{ section: "sec_a", mayOpen: true }, { section: "sec_b" }];
    all.requireEventOutcomes = true;
    outcomes.requireEventOutcomes = true;
    return rt;
  }

  test("the list, every agent's list and the approval list carry them past the contract; other rows gain no field", async () => {
    const rt = await rules();
    const list = rpcContract["routines.list"].output.parse(await routinesView(rt, "s", NOW));
    const every = rpcContract["routines.all"].output.parse(await allRoutines(rt, NOW));
    const pending = rpcContract["routines.pending"].output.parse({ items: pendingApprovals(rt) });
    for (const rows of [list.routines, every.groups[0]?.routines ?? [], pending.items]) {
      expect(rows).toHaveLength(3);
      expect(rows[0]).toMatchObject({
        sendSections: [{ section: "sec_a", mayOpen: true }, { section: "sec_b" }],
        requireEventOutcomes: true,
      });
      expect(rows[1]).toMatchObject({ requireEventOutcomes: true });
      expect(rows[1]).not.toHaveProperty("sendSections");
      expect(rows[2]).not.toHaveProperty("sendSections");
      expect(rows[2]).not.toHaveProperty("requireEventOutcomes");
    }
    expect(Object.keys(pending.items[2] ?? {}).sort()).toEqual(
      ["agent", "frequent", "id", "label", "slug", "title"].sort(),
    );
  });

  test("a row, the approval block and an archived agent's row show each rule in words; a routine without rules shows none", async () => {
    const { PendingRoutines, RoutineRow } = await import("../ui/RoutinesPart.tsx");
    const { AllRoutines } = await import("../ui/AllRoutines.tsx");
    const rt = await rules();
    const every = await allRoutines(rt, NOW);
    const group = every.groups[0];
    if (!group) throw new Error("expected a group");
    const WRITE = "May write into threads of: Alpha, sec_b";
    const OPEN = "May open new threads in: Alpha";
    const OUTCOME = "Every message of a batch needs a recorded outcome";
    const shown = (html: string) => [WRITE, OPEN, OUTCOME].map((x) => html.split(x).length - 1);
    const opens = (html: string) => html.split("May open new threads in").length - 1;

    const row = (i: number) =>
      renderToStaticMarkup(
        React.createElement(RoutineRow, {
          slug: "s",
          r: group.routines[i] as (typeof group.routines)[number],
          zone: TZ,
        }),
      );
    expect(shown(row(0))).toEqual([1, 1, 1]);
    expect(opens(row(0))).toBe(1);
    expect(shown(row(1))).toEqual([0, 0, 1]);
    expect(shown(row(2))).toEqual([0, 0, 0]);
    // The rules are the only difference they make to a row.
    const { sendSections: _s, requireEventOutcomes: _o, ...bare } = group.routines[0] ?? {};
    const without = renderToStaticMarkup(
      React.createElement(RoutineRow, { slug: "s", r: bare as never, zone: TZ }),
    );
    expect(row(0).replace(/<span class="block[^"]*">[^<]*<\/span>/g, "")).toBe(without);

    answers = { "routines.pending": { items: pendingApprovals(rt) } };
    const block = renderToStaticMarkup(React.createElement(PendingRoutines));
    expect(block).toContain("Turn on selected (3)");
    expect(shown(block)).toEqual([1, 1, 2]);

    for (const archived of [false, true]) {
      answers = { "routines.all": { ...every, groups: [{ ...group, archived }] } };
      expect(shown(renderToStaticMarkup(React.createElement(AllRoutines)))).toEqual([1, 1, 2]);
    }
  });

  test("the thread list reaches every list and place in full, says what it limits, and shows no opening right it cancels", async () => {
    const { PendingRoutines, RoutineRow } = await import("../ui/RoutinesPart.tsx");
    const { AllRoutines } = await import("../ui/AllRoutines.tsx");
    const rt = await rules();
    const [both, threads, none] = rt.store.require("s").routines.routines as [
      Routine,
      Routine,
      Routine,
    ];
    const five = ["thr_a", "thr_b", "thr_c", "thr_d", "thr_e"];
    both.threadSendTargets = five;
    delete threads.requireEventOutcomes;
    threads.threadSendTargets = five;
    none.threadSendTargets = [];

    const list = rpcContract["routines.list"].output.parse(await routinesView(rt, "s", NOW));
    const every = rpcContract["routines.all"].output.parse(await allRoutines(rt, NOW));
    const pending = rpcContract["routines.pending"].output.parse({ items: pendingApprovals(rt) });
    const group = every.groups[0];
    if (!group) throw new Error("expected a group");
    for (const rows of [list.routines, group.routines, pending.items]) {
      expect(rows[0]).toMatchObject({ threadSendTargets: five });
      expect(rows[1]).toMatchObject({ threadSendTargets: five });
      expect(rows[2]).not.toHaveProperty("threadSendTargets");
    }

    const all = "First thread, thr_b, thr_c, thr_d, thr_e";
    const BOTH = `May write into threads of Alpha, sec_b, only these: ${all}<`;
    const THREADS = `Probe reports may go only to ${all}. Scheduled results may go to any of your eligible threads.<`;
    const shown = (html: string) =>
      [BOTH, THREADS, "May write into", "May open"].map((x) => html.split(x).length - 1);
    const row = (i: number) =>
      renderToStaticMarkup(
        React.createElement(RoutineRow, {
          slug: "s",
          r: group.routines[i] as (typeof group.routines)[number],
          zone: TZ,
        }),
      );
    expect(shown(row(0))).toEqual([1, 0, 1, 0]);
    expect(shown(row(1))).toEqual([0, 1, 0, 0]);
    expect(shown(row(2))).toEqual([0, 0, 0, 0]);

    answers = { "routines.pending": pending };
    expect(shown(renderToStaticMarkup(React.createElement(PendingRoutines)))).toEqual([1, 1, 1, 0]);
    for (const archived of [false, true]) {
      answers = { "routines.all": { ...every, groups: [{ ...group, archived }] } };
      expect(shown(renderToStaticMarkup(React.createElement(AllRoutines)))).toEqual([1, 1, 1, 0]);
    }
  });
});

describe("routines.do", () => {
  test("Run now starts a run with cause panel, outside any turn of the user; the file stays valid", async () => {
    const { rt, spawned } = await setup();
    const [mail] = await seed(rt);
    const out = await panelRoutineDo(rt, "s", { id: mail, action: "run" }, NOW);
    expect(out).toEqual({
      ok: true,
      state: "started",
      note: "Started. The result will come to the chat.",
    });
    expect(spawned).toHaveLength(1);
    const run = rt.store.require("s").routines.runs[0];
    expect(run?.cause).toBe("panel");
    expect(run?.slot.startsWith(`${mail}:panel:`)).toBe(true);
    expect(parseRoutinesFile(JSON.stringify(rt.store.require("s").routines))).not.toBeNull();
    const view = await routinesView(rt, "s", NOW);
    const row = view.routines[0];
    expect(row?.running).toBe(true);
    expect(row?.last?.cause).toBe("Run now");
    expect(row?.runs24h).toBe(1);
    expect(view.agent.used).toBe(1);
    // The last run links to its card in the chat once there is one.
    const task = rt.store.require("s").tasks.tasks[0];
    const card = rt.store.view("s").find((e) => e.kind === "task" && e.task === task?.ref);
    expect(row?.last?.anchor ?? null).toBe(card?.id ?? null);
  });
  test("refusals come back as data in plain words: busy, too soon, paused, budget", async () => {
    const { rt } = await setup();
    const [mail, , thread] = await seed(rt);
    await panelRoutineDo(rt, "s", { id: mail, action: "run" }, NOW);
    const busy = await panelRoutineDo(rt, "s", { id: mail, action: "run" }, NOW + MINUTE);
    expect(busy).toMatchObject({ ok: false, code: "busy" });
    expect(busy.ok ? "" : busy.text).toBe("The previous run is still going. Wait for its result.");
    finish(rt);
    const soon = await panelRoutineDo(rt, "s", { id: mail, action: "run" }, NOW + 5 * MINUTE);
    expect(soon).toMatchObject({ ok: false, code: "too-soon" });
    expect(soon.ok ? "" : soon.text).toBe(
      "Too soon: it last ran 5 min ago and may run at most once every 15 minutes. Next possible: today 13:15.",
    );
    // Event routines keep their hourly floor, as from the CLI.
    await panelRoutineDo(rt, "s", { id: thread, action: "run" }, NOW + 20 * MINUTE);
    finish(rt);
    const hourly = await panelRoutineDo(rt, "s", { id: thread, action: "run" }, NOW + 40 * MINUTE);
    expect(hourly.ok ? "" : hourly.text).toMatch(/at most once every 60 minutes/);
    // Paused: refused, unlike "run" asked in chat.
    expect(await panelRoutineDo(rt, "s", { id: mail, action: "pause" }, NOW + 30 * MINUTE)).toEqual(
      { ok: true, state: "paused", note: null },
    );
    const paused = await panelRoutineDo(rt, "s", { id: mail, action: "run" }, NOW + 60 * MINUTE);
    expect(paused).toEqual({
      ok: false,
      code: "paused",
      text: "It is paused. Resume it first, then run it.",
    });
    // Refusals asked on the screen are not kept as skipped runs.
    expect(rt.store.require("s").routines.runs.filter((x) => x.status === "skipped")).toHaveLength(
      0,
    );
    // Budget.
    // Resume checks the planned runs against the budget, so turn it on first.
    await panelRoutineDo(rt, "s", { id: mail, action: "resume" }, NOW + 61 * MINUTE);
    rt.settings = { ...rt.settings, routineRunsPerAgentDay: 2 };
    const over = await panelRoutineDo(rt, "s", { id: mail, action: "run" }, NOW + 90 * MINUTE);
    expect(over).toMatchObject({ ok: false, code: "budget" });
    expect(over.ok ? "" : over.text).toMatch(
      /^Daily limit reached\. This agent already ran 2 routine runs in 24 h \(budget 2\)\. Wait/,
    );
  });
  test("pause, resume and delete need no turn of the user; a spent one-time routine cannot resume", async () => {
    const { rt } = await setup();
    const [mail, once] = await seed(rt);
    await panelRoutineDo(rt, "s", { id: mail, action: "pause" }, NOW);
    let view = await routinesView(rt, "s", NOW);
    expect(view.routines[0]).toMatchObject({ state: "paused", why: "Paused", next: null });
    const resumed = await panelRoutineDo(rt, "s", { id: mail, action: "resume" }, NOW);
    expect(resumed).toMatchObject({ ok: true, state: "on" });
    view = await routinesView(rt, "s", NOW);
    expect(view.routines[0]?.next?.when).toBe("tomorrow 9:00");
    // The one-time routine fires on the clock and is spent (one due routine
    // per tick: the 9:00 mail goes first).
    const at = Date.parse("2026-11-30T17:30:00Z");
    await sweepRoutines(rt, at + 10_000);
    finish(rt);
    await sweepRoutines(rt, at + 10_000);
    view = await routinesView(rt, "s", at + 20_000);
    expect(view.routines[1]).toMatchObject({ state: "done" });
    expect(view.routines[1]?.last?.cause).toBe("on schedule");
    const again = await panelRoutineDo(rt, "s", { id: once, action: "resume" }, at + MINUTE);
    expect(again).toMatchObject({ ok: false, code: "expired" });
    expect(await panelRoutineDo(rt, "s", { id: once, action: "delete" }, at + MINUTE)).toEqual({
      ok: true,
      state: "deleted",
      note: "A run that already started goes on; stop it as work if needed.",
    });
    expect(rt.store.require("s").routines.routines.map((r) => r.id)).not.toContain(once);
    expect(await panelRoutineDo(rt, "s", { id: once, action: "run" }, at + MINUTE)).toEqual({
      ok: false,
      code: "missing",
      text: "This routine no longer exists.",
    });
  });
  test("live update: the clock's fire, its skip and the spent one-time routine signal the screen", async () => {
    const { rt, signals } = await setup();
    const [mail] = await seed(rt);
    const routinesSignals = () =>
      signals.filter((x) => (x as { what?: string }).what === "routines").length;
    let before = routinesSignals();
    await sweepRoutines(rt, Date.parse("2026-11-30T08:00:10Z"));
    expect(rt.store.require("s").routines.runs.at(-1)?.status).toBe("running");
    expect(routinesSignals()).toBeGreaterThan(before);
    // A skip recorded by the clock (previous run still going) also reaches the screen.
    before = routinesSignals();
    const r = rt.store.require("s").routines.routines.find((x) => x.id === mail);
    if (r) r.nextRunAt = "2026-11-30T08:30:00.000Z";
    await sweepRoutines(rt, Date.parse("2026-11-30T08:30:10Z"));
    expect(rt.store.require("s").routines.runs.at(-1)?.status).toBe("skipped");
    expect(routinesSignals()).toBeGreaterThan(before);
  });
  test("a blocked routine resumes only once its cause is gone; resume shows no tool note", async () => {
    const { rt } = await setup();
    const [, , thread] = await seed(rt);
    delete rt.store.bindings.threads[BOUND];
    const run = await panelRoutineDo(rt, "s", { id: thread, action: "run" }, NOW);
    expect(run).toMatchObject({ ok: false, code: "blocked" });
    expect((await routinesView(rt, "s", NOW)).routines[2]).toMatchObject({
      state: "blocked",
      why: "Blocked: its thread is no longer bound to this agent",
    });
    const still = await panelRoutineDo(rt, "s", { id: thread, action: "resume" }, NOW);
    expect(still).toMatchObject({ ok: false, code: "still-blocked" });
    expect(still.ok ? "" : still.text).toMatch(/^Still blocked: its thread is no longer bound/);
    expect(rt.store.require("s").routines.routines[2]?.paused).toBe("blocked");
    rt.store.bindings.threads[BOUND] = { agent: "s", by: "user", at: new Date(NOW).toISOString() };
    expect(await panelRoutineDo(rt, "s", { id: thread, action: "resume" }, NOW)).toEqual({
      ok: true,
      state: "on",
      note: null,
    });
  });
  test("each row names the zone of its times", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    await saveRoutine(
      rt,
      "s",
      {
        title: "NY",
        label: "NY",
        brief,
        when: { type: "cron", cron: "0 9 * * 1-5", timezone: "America/New_York" },
      },
      NOW,
    );
    const view = await routinesView(rt, "s", NOW);
    expect(view.routines[0]).toMatchObject({
      zone: "America/New_York",
      trigger: "every weekday 9:00 America/New_York",
      next: { when: "tomorrow 9:00" },
    });
    expect(view.zone).toBe(TZ);
  });
  test("the contract checks the id and the action", () => {
    const input = rpcContract["routines.do"].input;
    expect(input.safeParse({ slug: "s", id: "rt_abcd1234", action: "run" }).success).toBe(true);
    expect(input.safeParse({ slug: "s", id: "rt_abcd1234", action: "save" }).success).toBe(false);
    expect(input.safeParse({ slug: "s", id: "../x", action: "run" }).success).toBe(false);
  });
});
