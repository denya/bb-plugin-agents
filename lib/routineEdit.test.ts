// AGT-492 (D-096): Edit in a routine row — the form's diff and checks, and
// routines.save: only the changed fields, every trigger kind kept when the
// schedule is untouched, new schedules and their refusals.

import { describe, expect, test } from "bun:test";
import { rpcContract } from "../contract.ts";
import { MINUTE } from "./routine-time.ts";
import { NOW, routineOf, seed, setup, snap, TZ } from "./routineEditFixtures.ts";
import { editPatch, formFrom, patchEmpty, switchKind } from "./routineEditForm.ts";
import { allRoutines, panelRoutineSave, routinesView } from "./routines-view.ts";

describe("routines.save: fields and schedules", () => {
  test("untouched fields stay: title only, then a brief for every kind; the view's schedules; missing and archived refused", async () => {
    const { rt } = await setup();
    const ids = await seed(rt);
    const { cron } = ids;
    const view = rpcContract["routines.list"].output.parse(await routinesView(rt, "s", NOW));
    // Settings → Agents reads the same rows.
    const all = rpcContract["routines.all"].output.parse(await allRoutines(rt, NOW));
    expect(all.groups[0]?.routines[0]?.schedule).toEqual({
      type: "cron",
      cron: "0 9 * * 1-5",
      timezone: TZ,
    });
    expect(view.routines.map((r) => r.schedule)).toEqual([
      { type: "cron", cron: "0 9 * * 1-5", timezone: TZ },
      { type: "interval", everyMinutes: 120 },
      { type: "once", at: "2026-11-30T18:30" },
      { type: "hook" },
      { type: "thread", thread: "Сборка релиза" },
    ]);
    const before = snap(routineOf(rt, cron));
    const out = await panelRoutineSave(rt, "s", { id: cron, title: "Почта утром" }, NOW + MINUTE);
    expect(out).toMatchObject({ ok: true, changed: ["title"] });
    const after = routineOf(rt, cron);
    expect(after.title).toBe("Почта утром");
    for (const k of ["trigger", "nextRunAt", "rev", "scopeHash", "label", "action"] as const)
      expect(snap(after[k])).toEqual(before[k]);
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
    expect(routineOf(rt, cron).title).toBe("Почта утром");
  });

  test("a new schedule: cron, one-time date and interval; floor, budget, past time and zone refused", async () => {
    const { rt } = await setup();
    const { cron, interval, once } = await seed(rt, ["cron", "interval", "once"]);
    rt.settings = { ...rt.settings, routineRunsPerAgentDay: 100, routineRunsPerDay: 200 };
    const out = await panelRoutineSave(
      rt,
      "s",
      { id: cron, when: { type: "cron", cron: "0 10 * * 1-5", timezone: TZ } },
      NOW,
    );
    expect(out.ok).toBe(true);
    expect(out.ok ? out.next : []).toHaveLength(3);
    expect(out.ok && out.timezone).toBe(TZ);
    expect(out.ok && out.changed).toEqual(["label", "when"]);
    const r = routineOf(rt, cron);
    expect(r.trigger).toEqual({ type: "cron", cron: "0 10 * * 1-5", timezone: TZ });
    expect(r.label).toBe(`every weekday 10:00 ${TZ}`);
    expect(r.nextRunAt).toBe("2026-11-30T09:00:00.000Z");
    {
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
    }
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
});

describe("the Edit form", () => {
  const row = {
    title: "Почта",
    brief: "Check mail.",
    zone: TZ,
    schedule: { type: "cron" as const, cron: "0 9 * * 1-5", timezone: TZ },
  };

  test("filled from the row; only changed fields are sent; hook and thread schedules never", () => {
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
    expect(editPatch({ ...start, brief: "Check mail twice." }, start, TZ).patch).toEqual({
      brief: "Check mail twice.",
    });
    for (const schedule of [{ type: "hook" as const }, { type: "thread" as const, thread: "X" }]) {
      const start = formFrom({ ...row, schedule });
      expect(editPatch({ ...start, title: "Новое" }, start, TZ).patch).toEqual({ title: "Новое" });
    }
  });

  test("a new schedule of each clock kind, and errors in words per field", () => {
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
    const blank = switchKind(start, "interval", TZ);
    for (const bad of ["", "10", "15.5", "abc"])
      expect(editPatch({ ...blank, every: bad }, start, TZ).errors.every).toBe(
        "A whole number of minutes, 15 or more.",
      );
    expect(editPatch(switchKind(start, "once", TZ), start, TZ).errors.at).toBe(
      "Pick a date and time.",
    );
  });
});
