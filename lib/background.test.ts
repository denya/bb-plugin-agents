import { describe, expect, test } from "bun:test";
import {
  background,
  panelOverlays,
  type RoutineLite,
  routineItem,
  toggleLabel,
  untilWords,
  workerItem,
} from "./background.ts";
import type { TaskView } from "./ops.ts";

function task(over: Partial<TaskView> & { ref: string; state: TaskView["state"] }): TaskView {
  return {
    title: over.ref,
    kind: "text",
    modelLabel: "Opus 5.5",
    recoveryNote: null,
    whereLabel: "scratch workspace",
    createdAt: "2026-11-30T10:00:00.000Z",
    startedAt: null,
    finishedAt: null,
    needsType: null,
    needsText: null,
    needsDismissed: false,
    threadId: `thr_${over.ref}`,
    interactionId: null,
    open: true,
    routed: null,
    ...over,
  };
}

function routine(over: Partial<RoutineLite> & { id: string }): RoutineLite {
  return {
    title: over.id,
    label: "every day at 09:00",
    state: "active",
    why: null,
    next: null,
    running: false,
    ...over,
  };
}

describe("background panel", () => {
  test("splits live workers into needs you, running and queued; drops finished ones", () => {
    const bg = background(
      [
        task({ ref: "a", state: "running", startedAt: "2026-11-30T10:05:00.000Z" }),
        task({ ref: "b", state: "starting" }),
        task({ ref: "c", state: "queued" }),
        task({ ref: "d", state: "needs_you", needsType: "question", needsText: "Which bank?" }),
        task({ ref: "e", state: "done" }),
        task({ ref: "f", state: "review" }),
        task({ ref: "g", state: "failed" }),
      ],
      [],
      5,
    );
    expect(bg.running.map((w) => w.ref)).toEqual(["b", "a"]);
    expect(bg.queued.map((w) => w.ref)).toEqual(["c"]);
    expect(bg.needs.map((w) => w.ref)).toEqual(["d"]);
    expect(bg.needs[0]?.question).toBe("Which bank?");
    expect(bg.needs[0]?.detail).toBe("Waits for your answer");
    expect(bg.live).toBe(4);
  });

  test("a queued worker with every slot busy says so, with the count", () => {
    const tasks = [
      ...["1", "2", "3", "4", "5"].map((r) => task({ ref: r, state: "running" })),
      task({ ref: "q", state: "queued", createdAt: "2026-11-30T11:00:00.000Z" }),
    ];
    const bg = background(tasks, [], 5);
    expect(bg.slots).toEqual({ used: 5, max: 5 });
    expect(bg.queued[0]?.detail).toBe("Waits for a free slot · 5 of 5 busy");
  });

  test("slots follow the runtime cap: approvals count, questions and routed messages do not", () => {
    const bg = background(
      [
        task({ ref: "r", state: "running" }),
        task({ ref: "ap", state: "needs_you", needsType: "approval", interactionId: "int_1" }),
        task({ ref: "qs", state: "needs_you", needsType: "question", interactionId: "int_2" }),
        task({
          ref: "rt",
          state: "running",
          routed: { threadId: "thr_x", title: "Taxes", waiting: null, canTakeBack: false },
        }),
      ],
      [],
      10,
    );
    expect(bg.slots).toEqual({ used: 2, max: 10 });
    expect(bg.queued).toEqual([]);
  });

  test("a queued routed message waits in the user's thread, not for a slot", () => {
    const bg = background(
      [
        task({
          ref: "m",
          state: "queued",
          routed: { threadId: "thr_x", title: "Taxes", waiting: "busy", canTakeBack: true },
        }),
      ],
      [],
      5,
    );
    expect(bg.queued[0]?.detail).toBe("Waits for «Taxes» to finish its turn");
  });

  test("approval and native questions get their own words", () => {
    const bg = background(
      [
        task({ ref: "a", state: "needs_you", needsType: "approval", needsText: "Run rm?" }),
        task({ ref: "n", state: "needs_you", needsType: "native-question", needsText: "  " }),
      ],
      [],
      5,
    );
    expect(bg.needs.map((w) => w.detail)).toEqual([
      "Waits for your approval",
      "Asks you in its thread",
    ]);
    expect(bg.needs[1]?.question).toBeNull();
  });

  test("a dismissed approval stays listed (the worker is blocked) and says it was dismissed", () => {
    const bg = background(
      [task({ ref: "a", state: "needs_you", needsType: "approval", needsDismissed: true })],
      [],
      5,
    );
    expect(bg.needs[0]?.detail).toBe("Waits for your approval · dismissed");
  });

  test("routines: running first, then by next run; paused and blocked last; done hidden", () => {
    const bg = background(
      [],
      [
        routine({ id: "late", next: { at: "2026-11-30T18:00:00.000Z", when: "today 19:00" } }),
        routine({ id: "soon", next: { at: "2026-11-30T12:00:00.000Z", when: "today 13:00" } }),
        routine({ id: "paused", state: "paused" }),
        routine({ id: "now", running: true }),
        routine({ id: "spent", state: "done" }),
        routine({ id: "blocked", state: "blocked", why: "three failures in a row" }),
      ],
      5,
    );
    expect(bg.routines.map((r) => r.id)).toEqual(["now", "soon", "late", "paused", "blocked"]);
    expect(bg.routines[1]?.detail).toBe("Next today 13:00");
    expect(bg.routines[0]?.detail).toBe("Running now");
    expect(bg.routines[4]?.detail).toBe("Blocked: three failures in a row");
    // Routines do not add to the live count on the header toggle.
    expect(bg.live).toBe(0);
  });

  test("a routine with no next run shows its trigger", () => {
    expect(routineItem(routine({ id: "hook", label: "when a bound thread fails" }))?.detail).toBe(
      "when a bound thread fails",
    );
  });
});

describe("panel placement", () => {
  test("a column beside a wide chat, a sheet over a narrow one", () => {
    expect(panelOverlays(1100)).toBe(false);
    expect(panelOverlays(720)).toBe(false);
    expect(panelOverlays(480)).toBe(true);
    expect(panelOverlays(360)).toBe(true);
    // Not measured yet: no sheet flash on the first frame.
    expect(panelOverlays(0)).toBe(false);
  });
});

describe("header toggle and countdown", () => {
  test("toggle words", () => {
    expect(toggleLabel(0, 0)).toBe("");
    expect(toggleLabel(3, 0)).toBe("3 working");
    expect(toggleLabel(1, 0, 1)).toBe("1 working · 1 asks you");
    expect(toggleLabel(0, 1, 2)).toBe("2 ask you · 1 needs you");
    expect(toggleLabel(2, 1)).toBe("2 working · 1 needs you");
    expect(toggleLabel(0, 2)).toBe("2 need you");
    expect(toggleLabel(1, 0, 0, 2)).toBe("1 working · 2 waiting");
  });
  test("until words", () => {
    const now = Date.parse("2026-11-30T10:00:00.000Z");
    expect(untilWords(null, now)).toBe("");
    expect(untilWords("2026-11-30T09:59:00.000Z", now)).toBe("");
    expect(untilWords("2026-11-30T10:04:10.000Z", now)).toBe("in 5 min");
    expect(untilWords("2026-11-30T13:00:00.000Z", now)).toBe("in 3 h");
    expect(untilWords("2026-12-02T10:00:00.000Z", now)).toBe("");
  });
});

test("a recovered worker's row says why (B-146/B-147)", () => {
  const item = workerItem(
    task({
      ref: "t_r",
      state: "running",
      modelLabel: "Codex",
      recoveryNote: "Opus 5.5 is at its limit until 03:00; runs on Codex",
    }),
    { used: 1, max: 5 },
  );
  expect(item?.detail).toBe(
    "Working · Codex · Opus 5.5 is at its limit until 03:00; runs on Codex",
  );
});
