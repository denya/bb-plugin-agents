import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { deskStatusLabel, liveStatus, updateLiveProgress } from "./liveStatus.ts";
import type { EventRowLike } from "./turns.ts";
import type { Task } from "./types.ts";

const T0 = Date.parse("2026-11-30T09:00:00Z");
const MIN = 60_000;
const task = { startedAt: new Date(T0).toISOString() };
const step = (
  seq: number,
  minute: number,
  type: "started" | "completed",
  id: string,
  command: string,
): EventRowLike => ({
  seq,
  createdAt: T0 + minute * MIN,
  type: `item/${type}`,
  data: { item: { id, type: "commandExecution", command } },
});

test("only completed outward work changes the detail signature, at five-minute intervals", () => {
  const rows = [step(1, 1, "completed", "a", "bun test")];
  const initial = updateLiveProgress(undefined, rows, T0);
  expect(liveStatus(task, initial, T0, null, T0 + 4 * MIN).detail).toBeNull();
  const first = liveStatus(task, initial, T0, null, T0 + 5 * MIN);
  expect(first.detail).toBe("1 command · ran bun test");
  const noise = updateLiveProgress(
    initial,
    [
      step(2, 6, "completed", "b", "cat README.md"),
      { seq: 3, type: "thread/tokenUsage/updated", createdAt: T0 + 6 * MIN },
    ],
    T0,
  );
  expect(liveStatus(task, noise, T0 + 6 * MIN, null, T0 + 6 * MIN, first).sig).toBe(first.sig);
  const completed = updateLiveProgress(
    noise,
    [step(4, 8, "completed", "c", "bun run build"), step(4, 8, "completed", "c", "bun run build")],
    T0,
  );
  expect(liveStatus(task, completed, T0 + 8 * MIN, null, T0 + 9 * MIN, first).detail).toBe(
    first.detail,
  );
  expect(liveStatus(task, completed, T0 + 8 * MIN, null, T0 + 10 * MIN, first).detail).toBe(
    "2 commands · ran bun run build",
  );
});

test("quiet thresholds, unfinished outward steps and watchdog diagnoses have distinct states", () => {
  const empty = updateLiveProgress(undefined, [], T0);
  expect(liveStatus(task, empty, T0, null, T0 + 14 * MIN).phase).toBe("working");
  expect(liveStatus(task, empty, T0, null, T0 + 15 * MIN).label).toBe("quiet 15 min");
  expect(
    liveStatus({ ...task, computer: { place: "demo" } }, empty, T0, null, T0 + 29 * MIN).phase,
  ).toBe("working");
  expect(
    liveStatus({ ...task, computer: { place: "demo" } }, empty, T0, null, T0 + 30 * MIN).phase,
  ).toBe("quiet");
  const open = updateLiveProgress(empty, [step(1, 0, "started", "a", "sleep 1200")], T0);
  expect(liveStatus(task, open, T0, null, T0 + 18 * MIN).label).toBe("running sleep 1200 · 18 min");
  expect(liveStatus(task, empty, T0, { w: "W2" }, T0 + 18 * MIN).phase).toBe("retrying");
  expect(liveStatus(task, empty, T0, { w: "W3", quietMs: 18 * MIN }, T0 + 18 * MIN).phase).toBe(
    "checking",
  );
});

test("a failed status read keeps the last line and the next read uses the saved cursor", async () => {
  const cursors: Array<string | undefined> = [];
  let failed = false;
  const { rt, store } = await fakeRuntime({
    get: async () => {
      if (failed) throw new Error("host unavailable");
      return { status: "active", archivedAt: null, deletedAt: null };
    },
    events: {
      list: async ({ afterSeq }: { afterSeq?: string }) => {
        cursors.push(afterSeq);
        return afterSeq ? [] : [step(2, 0, "started", "cmd", "sleep 1200")];
      },
    },
    context: async () => {
      throw new Error("status must not query model context");
    },
  });
  const worker = {
    ...task,
    threadId: "thr_status",
    ref: "t_status1",
    revision: 1,
    state: "running",
  } as Task;
  store.require("s").tasks.tasks.push(worker);
  const first = await rt.liveLines("s", [worker.ref], true);
  expect(first[worker.ref]?.activity?.phase).toBe("running");
  failed = true;
  expect(await rt.liveLines("s", [worker.ref], true)).toEqual(first);
  expect(cursors).toEqual([undefined, "2"]);
  expect(store.view("s")).toEqual([]);
});

test("first send has a sign of life by 2 seconds, changes at 60 seconds and yields to Retry", () => {
  const first = { name: "Inbox", working: false, first: true, justSent: false };
  expect(deskStatusLabel({ ...first, age: null, justSent: true })).toContain("is starting");
  expect(deskStatusLabel({ ...first, age: 2_000 })).toContain("is starting");
  expect(deskStatusLabel({ ...first, age: 60_000 })).toBe("Inbox is still starting · 1 min");
  expect(deskStatusLabel({ ...first, age: 120_000 })).toBeNull();
  expect(deskStatusLabel({ ...first, age: 0, first: false })).toBe("Inbox is on it…");
});
