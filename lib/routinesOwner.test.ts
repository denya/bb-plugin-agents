// B-185 (AGT-162): an agent's tab shows only its own routines; every routine
// keeps its owner; a routine of an archived agent moves to a live one off.
import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { moveRoutine, otherRoutineCounts, pendingApprovals } from "./routines-view.ts";
import { newAgentJson } from "./store.ts";
import type { Routine } from "./types.ts";

const routine = (id: string, approved: boolean): Routine =>
  ({
    id,
    title: `R ${id}`,
    label: "every day 9:00",
    trigger: { type: "cron", expr: "0 9 * * *", tz: "Europe/Madrid" },
    action: { brief: "b" },
    authorised: [],
    paused: approved ? null : "user",
    pausedNote: null,
    rev: 1,
    scopeHash: "x",
    nextRunAt: null,
    lastStartAt: null,
    failures: 0,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    createdEntryId: null,
    approvedAt: approved ? "2026-12-01T10:00:00.000Z" : null,
  }) as unknown as Routine;

async function world() {
  const { rt, store } = await fakeRuntime({});
  for (const [slug, name] of [
    ["security", "Security"],
    ["hub", "Hub"],
    ["old", "Old"],
  ] as const)
    await store.create(newAgentJson({ slug, name }), "");
  store
    .require("hub")
    .routines.routines.push(routine("rt_hub00001", false), routine("rt_hub00002", true));
  store.require("old").routines.routines.push(routine("rt_old00001", true));
  store.require("old").agent.archivedAt = "2026-11-30T10:00:00.000Z";
  return { rt, store };
}

test("Security's tab: no other agent's waiting routines; the overview still sees them all", async () => {
  const { rt } = await world();
  expect(pendingApprovals(rt, "security")).toEqual([]);
  expect(pendingApprovals(rt).map((p) => p.slug)).toEqual(["hub"]);
  expect(otherRoutineCounts(rt, "security")).toEqual({ others: 2, waiting: 1 });
});

test("a routine of an archived agent moves to a live one, off and unapproved", async () => {
  const { rt, store } = await world();
  expect((await moveRoutine(rt, "old", "rt_old00001", "old")).ok).toBe(false);
  const out = await moveRoutine(rt, "old", "rt_old00001", "security");
  expect(out.ok).toBe(true);
  expect(store.require("old").routines.routines).toEqual([]);
  const moved = store.require("security").routines.routines[0];
  expect(moved).toMatchObject({ title: "R rt_old00001", paused: "user", approvedAt: null });
  expect(pendingApprovals(rt, "security")).toHaveLength(1);
  expect((await moveRoutine(rt, "hub", "rt_hub00001", "old")).text).toContain("archived");
});

test("AGT-606: a routine with sections to send into does not move; one with only a thread list or the outcome rule does", async () => {
  const { rt, store } = await world();
  const old = () => store.require("old").routines.routines;
  Object.assign(old()[0] as Routine, { sendSections: [{ section: "sec_a" }] });
  const before = structuredClone(old());
  const refused = await moveRoutine(rt, "old", "rt_old00001", "security");
  expect(refused).toMatchObject({ ok: false });
  expect(refused.text).toContain("sections");
  expect(old()).toEqual(before);
  expect(store.require("security").routines.routines).toEqual([]);
  delete old()[0]?.sendSections;
  Object.assign(old()[0] as Routine, {
    threadSendTargets: ["thr_a"],
    requireEventOutcomes: true,
  });
  expect((await moveRoutine(rt, "old", "rt_old00001", "security")).ok).toBe(true);
});
