// AGT-492 (D-096): routines.save from the panel — pauses, a run in progress,
// a pending proposed fix, and no consent path.

import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { startTurn } from "./fakes.ts";
import { MINUTE } from "./routine-time.ts";
import { brief, NOW, routineOf, seed, setup, TZ, userTurn } from "./routineEditFixtures.ts";
import { addRoutine, fireRoutine, saveRoutine, sweepRoutines } from "./routines.ts";
import { panelRoutineSave, routinesView } from "./routines-view.ts";

describe("routines.save: pauses, runs and proposals", () => {
  test("pauses: a user pause stays, a block is lifted, «New · off» stays off and unapproved, a spent one-time routine with a new time comes back", async () => {
    const { rt } = await setup();
    const { cron, interval, once } = await seed(rt, ["cron", "interval", "once"]);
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
    const { interval } = await seed(rt, ["interval"]);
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
});
