// B-146: the watchdog's decisions (pure) and the caps.

import { expect, test } from "bun:test";
import type { Task } from "./types.ts";
import {
  capsAllow,
  diagnose,
  IDLE_MS,
  PER_AGENT_HOUR,
  PER_REVISION,
  STALL_COMPUTER_MS,
  STALL_MS,
  stepsTaken,
} from "./watchdog.ts";

const now = 10_000_000_000;
const running = { state: "running", computer: null, recovery: null } as Pick<
  Task,
  "state" | "computer" | "recovery"
>;
const thread = (over: Record<string, unknown> = {}) => ({
  status: "active",
  archivedAt: null,
  deletedAt: null,
  queuedMessageCount: 0,
  activeBackgroundAgentCount: 0,
  ...over,
});

test("W1: archived, deleted, 404; a failed read is no proof (B-156)", () => {
  const d = (t: Parameters<typeof diagnose>[0]["thread"]) =>
    diagnose({ task: running, thread: t, newestRowAt: now, now });
  expect(d(thread({ archivedAt: "x" }))).toEqual({ w: "W1", why: "archived" });
  expect(d(thread({ deletedAt: "x" }))).toEqual({ w: "W1", why: "deleted" });
  expect(d("missing")).toEqual({ w: "W1", why: "missing" });
  expect(d("unknown")).toBeNull();
});

test("W2: a thread in error; a queued retry waits", () => {
  expect(
    diagnose({ task: running, thread: thread({ status: "error" }), newestRowAt: now, now }),
  ).toEqual({ w: "W2" });
  expect(
    diagnose({
      task: running,
      thread: thread({ status: "error", queuedMessageCount: 1 }),
      newestRowAt: now,
      now,
    }),
  ).toBeNull();
});

test("W3: idle with no result, below and at 2 min; background work or a queued row waits", () => {
  const idle = thread({ status: "idle" });
  expect(diagnose({ task: running, thread: idle, newestRowAt: now - IDLE_MS + 1, now })).toBeNull();
  expect(diagnose({ task: running, thread: idle, newestRowAt: now - IDLE_MS, now })?.w).toBe("W3");
  expect(
    diagnose({
      task: running,
      thread: thread({ status: "idle", activeBackgroundAgentCount: 1 }),
      newestRowAt: 0,
      now,
    }),
  ).toBeNull();
  expect(
    diagnose({
      task: running,
      thread: thread({ status: "idle", queuedMessageCount: 2 }),
      newestRowAt: 0,
      now,
    }),
  ).toBeNull();
});

test("W4: active and silent 30 min; 60 min with the browser", () => {
  const t = thread();
  expect(diagnose({ task: running, thread: t, newestRowAt: now - STALL_MS + 1, now })).toBeNull();
  expect(diagnose({ task: running, thread: t, newestRowAt: now - STALL_MS, now })?.w).toBe("W4");
  const browser = { ...running, computer: { place: "p" } };
  expect(diagnose({ task: browser, thread: t, newestRowAt: now - STALL_MS, now })).toBeNull();
  expect(diagnose({ task: browser, thread: t, newestRowAt: now - STALL_COMPUTER_MS, now })?.w).toBe(
    "W4",
  );
});

test("only running work is watched", () => {
  for (const state of ["needs_you", "review", "queued", "starting", "done"] as const)
    expect(
      diagnose({ task: { ...running, state }, thread: "missing", newestRowAt: 0, now }),
    ).toBeNull();
});

const attempt = (revision: number, at: number, cause = "stall") => ({
  threadId: "thr",
  provider: "p",
  model: "m",
  cause: cause as never,
  step: "x",
  revision,
  at: new Date(at).toISOString(),
});

test("caps: 3 per revision, 6 per agent per hour, from saved attempts", () => {
  const atCap = { revision: 1, attempts: [attempt(1, now), attempt(1, now), attempt(1, now)] };
  const under = { revision: 1, attempts: atCap.attempts.slice(0, PER_REVISION - 1) };
  expect(capsAllow(under, [under], now).ok).toBe(true);
  expect(capsAllow(atCap, [atCap], now).ok).toBe(false);
  // A new revision starts its own count.
  expect(capsAllow({ ...atCap, revision: 2 }, [atCap], now).ok).toBe(true);
  const others = Array.from({ length: PER_AGENT_HOUR - 1 }, () => ({
    attempts: [attempt(9, now - 60_000)],
  }));
  const fresh = { revision: 1, attempts: [] };
  expect(capsAllow(fresh, others, now).ok).toBe(true);
  expect(capsAllow(fresh, [...others, { attempts: [attempt(9, now)] }], now).ok).toBe(false);
  // Older than an hour: not counted (the count survives a reload: it is in tasks.json).
  expect(capsAllow(fresh, [...others, { attempts: [attempt(9, now - 3_600_001)] }], now).ok).toBe(
    true,
  );
  expect(
    stepsTaken({ revision: 1, attempts: [attempt(1, now), attempt(1, now, "idle")] }, "stall"),
  ).toBe(1);
});
