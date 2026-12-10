// AGT-492 (D-096): Edit in a routine row — the form's diff and checks, and
// routines.save: only the changed fields, no consent, every trigger kind kept
// when the schedule is untouched, a run in progress keeps its old text.

import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { rpcContract } from "../contract.ts";
import { fakeRuntime, startTurn, testSettings } from "./fakes.ts";
import { newClientKey } from "./ids.ts";
import { MINUTE } from "./routine-time.ts";
import { editPatch, formFrom, patchEmpty, switchKind } from "./routineEditForm.ts";
import {
  addRoutine,
  fireRoutine,
  type SaveArgs,
  saveRoutine,
  settleRun,
  sweepRoutines,
} from "./routines.ts";
import { panelRoutineSave, routinesView } from "./routines-view.ts";
import type { Runtime } from "./runtime.ts";
import type { UserEntry } from "./types.ts";

const NOW = Date.parse("2026-11-29T12:00:00Z"); // Sunday 13:00 in Madrid
const TZ = "Europe/Madrid";
const BOUND = "thr_bound1";

async function setup() {
  const f = await fakeRuntime(
    {
      spawn: async () => ({ id: `thr_w${Math.random().toString(36).slice(2, 8)}` }),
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
  return f;
}

async function userTurn(rt: Runtime) {
  const e = (await rt.store.append("s", {
    kind: "user",
    text: "заведи рутины",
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

/** One routine of each kind, saved in the user's turn; then the turn ends (no user turn after). */
async function seed(rt: Runtime) {
  await userTurn(rt);
  const ids: Record<string, string> = {};
  const all: Array<[string, SaveArgs["when"]]> = [
    ["cron", { type: "cron", cron: "0 9 * * 1-5" }],
    ["interval", { type: "interval", everyMinutes: 120 }],
    ["once", { type: "once", at: "2026-11-30T18:30" }],
    ["hook", { type: "hook" }],
    ["thread", { type: "thread", thread: "сборка" }],
  ];
  for (const [title, when] of all) {
    const out = await saveRoutine(rt, "s", { title, label: title, brief, when }, NOW);
    if (!("id" in out)) throw new Error("expected a save");
    ids[title] = out.id;
  }
  startTurn(rt.store.require("s").agent.frontDesk, null);
  return ids as Record<"cron" | "interval" | "once" | "hook" | "thread", string>;
}

const routineOf = (rt: Runtime, id: string) => {
  const r = rt.store.require("s").routines.routines.find((x) => x.id === id);
  if (!r) throw new Error("no routine");
  return r;
};
const snap = (x: unknown) => JSON.parse(JSON.stringify(x));

describe("routines.save", () => {
  test("title only: trigger, next run, rev, scope hash, label and brief stay", async () => {
    const { rt } = await setup();
    const { cron } = await seed(rt);
    const before = snap(routineOf(rt, cron));
    const out = await panelRoutineSave(rt, "s", { id: cron, title: "Почта утром" }, NOW + MINUTE);
    expect(out).toMatchObject({ ok: true, changed: ["title"] });
    const after = routineOf(rt, cron);
    expect(after.title).toBe("Почта утром");
    for (const k of ["trigger", "nextRunAt", "rev", "scopeHash", "label", "action"] as const)
      expect(snap(after[k])).toEqual(before[k]);
  });

  test("brief only, for every kind: the trigger and the next run are the same; rev goes up by one", async () => {
    const { rt } = await setup();
    const ids = await seed(rt);
    for (const [kind, id] of Object.entries(ids)) {
      const before = snap(routineOf(rt, id));
      const out = await panelRoutineSave(
        rt,
        "s",
        { id, brief: `New text for ${kind}.` },
        NOW + 2 * MINUTE,
      );
      expect(out).toMatchObject({ ok: true, changed: ["brief"] });
      const after = routineOf(rt, id);
      expect(snap(after.trigger)).toEqual(before.trigger);
      expect(after.nextRunAt).toBe(before.nextRunAt);
      expect(after.label).toBe(before.label);
      expect(after.rev).toBe(before.rev + 1);
      expect(after.action.brief).toBe(`New text for ${kind}.`);
    }
  });

  test("a new cron: trigger, next run and label follow it; three next times come back", async () => {
    const { rt } = await setup();
    const { cron } = await seed(rt);
    const out = await panelRoutineSave(
      rt,
      "s",
      { id: cron, when: { type: "cron", cron: "0 10 * * 1-5", timezone: TZ } },
      NOW,
    );
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.next).toHaveLength(3);
    expect(out.timezone).toBe(TZ);
    expect(out.changed).toEqual(["label", "when"]);
    const r = routineOf(rt, cron);
    expect(r.trigger).toEqual({ type: "cron", cron: "0 10 * * 1-5", timezone: TZ });
    expect(r.label).toBe(`every weekday 10:00 ${TZ}`);
    expect(r.nextRunAt).toBe("2026-11-30T09:00:00.000Z");
  });

  test("a new one-time date: label names the date, not «tomorrow»", async () => {
    const { rt } = await setup();
    const { once } = await seed(rt);
    const out = await panelRoutineSave(
      rt,
      "s",
      { id: once, when: { type: "once", at: "2026-12-02T08:15", timezone: TZ } },
      NOW,
    );
    expect(out).toMatchObject({ ok: true });
    const r = routineOf(rt, once);
    expect(r.nextRunAt).toBe("2026-12-02T07:15:00.000Z");
    expect(r.label).toBe(`once Wed 2026-12-02 08:15 ${TZ}`);
  });

  test("a 30-minute interval saves with no second yes; under 15 minutes and over budget are refused, nothing stored", async () => {
    const { rt } = await setup();
    const { cron, interval } = await seed(rt);
    rt.settings = { ...rt.settings, routineRunsPerAgentDay: 100, routineRunsPerDay: 200 };
    const ok = await panelRoutineSave(
      rt,
      "s",
      { id: interval, when: { type: "interval", everyMinutes: 30 } },
      NOW,
    );
    expect(ok).toMatchObject({ ok: true });
    expect(routineOf(rt, interval).trigger).toMatchObject({ type: "interval", everyMinutes: 30 });
    const before = snap(routineOf(rt, cron));
    const floor = await panelRoutineSave(
      rt,
      "s",
      { id: cron, when: { type: "cron", cron: "*/10 * * * *", timezone: TZ } },
      NOW,
    );
    expect(floor).toEqual({
      ok: false,
      code: "invalid",
      text: "Runs would be 10 minutes apart; routines run at most every 15 minutes.",
    });
    rt.settings = { ...rt.settings, routineRunsPerAgentDay: 5 };
    const over = await panelRoutineSave(
      rt,
      "s",
      { id: cron, when: { type: "cron", cron: "*/15 * * * *", timezone: TZ } },
      NOW,
    );
    expect(over.ok).toBe(false);
    expect(over.ok ? "" : over.text).toMatch(/runs a day/);
    expect(snap(routineOf(rt, cron))).toEqual(before);
    const past = await panelRoutineSave(
      rt,
      "s",
      { id: cron, when: { type: "once", at: "2026-11-01T10:00", timezone: TZ } },
      NOW,
    );
    expect(past).toEqual({ ok: false, code: "invalid", text: "That time has already passed." });
    const zone = await panelRoutineSave(
      rt,
      "s",
      { id: cron, when: { type: "cron", cron: "0 9 * * *", timezone: "Mars/Base" } },
      NOW,
    );
    expect(zone.ok).toBe(false);
  });

  test("pauses: a user pause stays, a block is lifted, «New · off» stays off and unapproved, a spent one-time routine with a new time comes back", async () => {
    const { rt } = await setup();
    const { cron, interval, once } = await seed(rt);
    routineOf(rt, cron).paused = "user";
    await panelRoutineSave(rt, "s", { id: cron, brief: "x y z" }, NOW);
    expect(routineOf(rt, cron).paused).toBe("user");
    const blocked = routineOf(rt, interval);
    blocked.paused = "blocked";
    blocked.pausedNote = "its scope changed";
    await panelRoutineSave(rt, "s", { id: interval, title: "Каждые два часа" }, NOW);
    expect(routineOf(rt, interval).paused).toBeNull();
    const spent = routineOf(rt, once);
    spent.paused = "expired";
    spent.nextRunAt = null;
    const back = await panelRoutineSave(
      rt,
      "s",
      { id: once, when: { type: "once", at: "2026-12-03T10:00", timezone: TZ } },
      NOW,
    );
    expect(back).toMatchObject({ ok: true });
    expect(routineOf(rt, once).paused).toBeNull();
    // Added from the command line and never turned on.
    const added = await addRoutine(
      rt,
      "s",
      { title: "Импорт", label: "в 8", when: { type: "cron", cron: "0 8 * * *" }, brief },
      NOW,
    );
    const edit = await panelRoutineSave(rt, "s", { id: added.id, brief: "Другой текст." }, NOW);
    expect(edit).toMatchObject({ ok: true });
    const r = routineOf(rt, added.id);
    expect(r.paused).toBe("user");
    expect(r.approvedAt).toBeNull();
    expect(r.action.brief).toBe("Другой текст.");
    const view = await routinesView(rt, "s", NOW);
    expect(view.routines.find((x) => x.id === added.id)?.approved).toBe(false);
  });

  test("a run in progress keeps the old text; the next run takes the new one, once per slot", async () => {
    const { rt } = await setup();
    const { interval } = await seed(rt);
    const res = await rt.store.run("s", () =>
      fireRoutine(rt, "s", interval, { cause: "panel", scheduledFor: null, now: NOW }),
    );
    expect(res.status).toBe("started");
    const task = rt.store.require("s").tasks.tasks.find((t) => t.routine?.id === interval);
    const runningBrief = task?.brief;
    expect(runningBrief).toContain(brief);
    const view = await routinesView(rt, "s", NOW);
    expect(view.routines.find((x) => x.id === interval)?.running).toBe(true);
    await panelRoutineSave(rt, "s", { id: interval, brief: "Совсем новый текст." }, NOW + MINUTE);
    expect(task?.brief).toBe(runningBrief);
    // While it runs, the clock does not start a second one.
    const due = Date.parse(routineOf(rt, interval).nextRunAt as string);
    await sweepRoutines(rt, due + 10_000);
    expect(
      rt.store.require("s").tasks.tasks.filter((t) => t.routine?.id === interval),
    ).toHaveLength(1);
    for (const t of rt.store.require("s").tasks.tasks) t.state = "done";
    const later = Date.parse(routineOf(rt, interval).nextRunAt as string);
    await sweepRoutines(rt, later + 10_000);
    const runs = rt.store.require("s").tasks.tasks.filter((t) => t.routine?.id === interval);
    expect(runs).toHaveLength(2);
    expect(runs[1]?.brief).toContain("Совсем новый текст.");
  });

  test("a pending proposed fix is settled by the panel save", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const saved = await saveRoutine(
      rt,
      "s",
      {
        title: "Еженедельно",
        label: "по воскресеньям",
        when: { type: "cron", cron: "0 9 * * 0" },
        brief,
      },
      NOW,
    );
    if (!("id" in saved)) throw new Error("expected a save");
    startTurn(rt.store.require("s").agent.frontDesk, "wake:t_abcdef:1");
    const p = await saveRoutine(
      rt,
      "s",
      { id: saved.id, label: "в 8", when: { type: "cron", cron: "0 8 * * 0" } },
      NOW,
    );
    expect(p).toMatchObject({ state: "proposed" });
    expect(routineOf(rt, saved.id).pendingEdit).not.toBeNull();
    startTurn(rt.store.require("s").agent.frontDesk, null);
    await panelRoutineSave(rt, "s", { id: saved.id, title: "Воскресенье" }, NOW);
    expect(routineOf(rt, saved.id).pendingEdit).toBeNull();
    const live = rt.store
      .view("s")
      .filter((e) => e.kind === "notice" && e.action === "routine-edit" && !e.settled);
    expect(live).toHaveLength(0);
  });

  test("no user message in the chat at all: the save still goes through, logged «via panel»", async () => {
    const { rt } = await setup();
    const added = await addRoutine(
      rt,
      "s",
      { title: "Без чата", label: "в 8", when: { type: "cron", cron: "0 8 * * *" }, brief },
      NOW,
    );
    expect(rt.store.view("s").some((e) => e.kind === "user")).toBe(false);
    const out = await panelRoutineSave(rt, "s", { id: added.id, title: "Без чата 2" }, NOW);
    expect(out).toMatchObject({ ok: true });
    const dir = join(rt.store.dir("s"), "log");
    const logs = await Promise.all((await readdir(dir)).map((n) => readFile(join(dir, n), "utf8")));
    expect(logs.join("\n")).toMatch(/routine changed «Без чата 2».*via panel/);
  });

  test("missing routine and archived agent are refused as data", async () => {
    const { rt } = await setup();
    const { cron } = await seed(rt);
    expect(await panelRoutineSave(rt, "s", { id: "rt_zzzzzzzz", title: "x" }, NOW)).toEqual({
      ok: false,
      code: "missing",
      text: "This routine no longer exists.",
    });
    rt.store.require("s").agent.archivedAt = new Date(NOW).toISOString();
    expect(await panelRoutineSave(rt, "s", { id: cron, title: "x" }, NOW)).toEqual({
      ok: false,
      code: "archived",
      text: "The agent is archived.",
    });
    expect(routineOf(rt, cron).title).toBe("cron");
  });

  test("the contract: strict input, clock kinds only, at least one field", () => {
    const input = rpcContract["routines.save"].input;
    const base = { slug: "s", id: "rt_abcdefgh" };
    expect(input.safeParse({ ...base, title: "x" }).success).toBe(true);
    expect(input.safeParse(base).success).toBe(false);
    expect(input.safeParse({ ...base, title: "x", label: "y" }).success).toBe(false);
    expect(input.safeParse({ ...base, when: { type: "hook" } }).success).toBe(false);
    expect(input.safeParse({ ...base, when: { type: "thread", thread: "x" } }).success).toBe(false);
    expect(input.safeParse({ ...base, when: { type: "interval", everyMinutes: 10 } }).success).toBe(
      false,
    );
    expect(input.safeParse({ ...base, brief: "x".repeat(4001) }).success).toBe(false);
    expect(input.safeParse({ ...base, id: "rt_ABC", title: "x" }).success).toBe(false);
  });

  test("the view carries each kind's schedule for the form", async () => {
    const { rt } = await setup();
    await seed(rt);
    const view = rpcContract["routines.list"].output.parse(await routinesView(rt, "s", NOW));
    expect(view.routines.map((r) => r.schedule)).toEqual([
      { type: "cron", cron: "0 9 * * 1-5", timezone: TZ },
      { type: "interval", everyMinutes: 120 },
      { type: "once", at: "2026-11-30T18:30" },
      { type: "hook" },
      { type: "thread", thread: "Сборка релиза" },
    ]);
  });
});

describe("the Edit form", () => {
  const row = {
    title: "Почта",
    brief: "Check mail.",
    zone: TZ,
    schedule: { type: "cron" as const, cron: "0 9 * * 1-5", timezone: TZ },
  };

  test("filled from the row; nothing changed means nothing to send", () => {
    const start = formFrom(row);
    expect(start).toMatchObject({
      title: "Почта",
      kind: "cron",
      cron: "0 9 * * 1-5",
      timezone: TZ,
    });
    const { patch, errors } = editPatch(start, start, TZ);
    expect(patchEmpty(patch)).toBe(true);
    expect(errors).toEqual({});
    // Spaces in the cron or around the name are not a change.
    expect(
      patchEmpty(editPatch({ ...start, cron: " 0  9 * * 1-5 ", title: "Почта " }, start, TZ).patch),
    ).toBe(true);
  });

  test("changing only the task sends only the brief, no schedule", () => {
    const start = formFrom(row);
    expect(editPatch({ ...start, brief: "Check mail twice." }, start, TZ).patch).toEqual({
      brief: "Check mail twice.",
    });
  });

  test("hook and thread schedules are never sent", () => {
    for (const schedule of [{ type: "hook" as const }, { type: "thread" as const, thread: "X" }]) {
      const start = formFrom({ ...row, schedule });
      expect(editPatch({ ...start, title: "Новое" }, start, TZ).patch).toEqual({ title: "Новое" });
    }
  });

  test("a new schedule of each clock kind", () => {
    const start = formFrom(row);
    expect(editPatch({ ...start, cron: "0 10 * * *" }, start, TZ).patch).toEqual({
      when: { type: "cron", cron: "0 10 * * *", timezone: TZ },
    });
    const every = { ...switchKind(start, "interval", TZ), every: "30" };
    expect(every.cron).toBe("");
    expect(editPatch(every, start, TZ).patch).toEqual({
      when: { type: "interval", everyMinutes: 30 },
    });
    const once = { ...switchKind(start, "once", TZ), at: "2026-12-01T09:00" };
    expect(editPatch(once, start, TZ).patch).toEqual({
      when: { type: "once", at: "2026-12-01T09:00", timezone: TZ },
    });
  });

  test("errors in words, per field", () => {
    const start = formFrom(row);
    expect(editPatch({ ...start, title: "  " }, start, TZ).errors.title).toBe(
      "Give the routine a name.",
    );
    expect(editPatch({ ...start, brief: "" }, start, TZ).errors.brief).toBe(
      "The task cannot be empty.",
    );
    expect(editPatch({ ...start, brief: "x".repeat(4001) }, start, TZ).errors.brief).toBe(
      "The task is 4001 characters; the limit is 4000.",
    );
    expect(editPatch({ ...start, cron: "0 9" }, start, TZ).errors.cron).toBe(
      "Write the cron expression, e.g. 0 9 * * 1-5.",
    );
    const every = switchKind(start, "interval", TZ);
    for (const bad of ["", "10", "15.5", "abc"])
      expect(editPatch({ ...every, every: bad }, start, TZ).errors.every).toBe(
        "A whole number of minutes, 15 or more.",
      );
    expect(editPatch(switchKind(start, "once", TZ), start, TZ).errors.at).toBe(
      "Pick a date and time.",
    );
  });
});
