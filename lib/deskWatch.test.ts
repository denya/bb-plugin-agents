// AGT-260 (P0 02.12): a new user wrote to Floquet and saw nothing for 30 min:
// no reply, no work, no error; later messages only said "queued". The desk
// watch turns such a turn into a visible notice with a Retry that really
// starts over.

import { expect, test } from "bun:test";
import { DESK_STALL_MS, DESK_START_MS, deskProblemText, diagnoseDesk } from "./deskWatch.ts";
import { fakeRuntime, userTurn } from "./fakes.ts";
import type { NoticeEntry } from "./types.ts";

const now = 10_000_000_000;
const ago = (ms: number) => new Date(now - ms).toISOString();
const thread = (status: string) => ({ status, archivedAt: null, deletedAt: null });

test("a message with no turn started: quiet before 3 min, a problem after", () => {
  const f = (age: number) =>
    diagnoseDesk({
      entry: { delivery: "pending", ts: ago(age) },
      threadId: "thr_fd",
      thread: thread("running"),
      newestRowAt: now,
      now,
    });
  expect(f(DESK_START_MS - 1)).toBeNull();
  expect(f(30 * 60_000)).toEqual({ kind: "not-started", minutes: 30, status: "running" });
});

test("a started turn: quiet while events come, stalled after 15 min without one", () => {
  const f = (quiet: number, status = "running") =>
    diagnoseDesk({
      entry: { delivery: "sent", ts: ago(40 * 60_000) },
      threadId: "thr_fd",
      thread: thread(status),
      newestRowAt: now - quiet,
      now,
    });
  expect(f(60_000)).toBeNull();
  expect(f(DESK_STALL_MS)?.kind).toBe("stalled");
  // An idle desk with the turn mark still set is settled by the reconcile, not here.
  expect(f(DESK_STALL_MS, "idle")).toBeNull();
});

test("an errored, missing or never-created session is named; an unknown read is no proof", () => {
  const base = { entry: { delivery: "pending", ts: ago(5 * 60_000) }, newestRowAt: null, now };
  expect(diagnoseDesk({ ...base, threadId: "thr_fd", thread: thread("error") })?.kind).toBe(
    "error",
  );
  expect(diagnoseDesk({ ...base, threadId: "thr_fd", thread: "missing" })?.kind).toBe("missing");
  expect(diagnoseDesk({ ...base, threadId: null, thread: "unknown" })?.kind).toBe("missing");
  expect(diagnoseDesk({ ...base, threadId: "thr_fd", thread: "unknown" })).toBeNull();
  expect(
    diagnoseDesk({ ...base, entry: null, threadId: "thr_fd", thread: thread("running") }),
  ).toBeNull();
});

test("the notice says what happened and how to report it", () => {
  const t = deskProblemText({ kind: "not-started", minutes: 30, status: "running" });
  expect(t).toContain("30 min");
  expect(t).toContain("bb agents doctor");
});

test("Sergey's case end to end: a stuck first turn gets a notice; Retry stops it and starts a fresh session", async () => {
  const stopped: string[] = [];
  const spawned: unknown[] = [];
  const { rt, store } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: "running",
        archivedAt: null,
        deletedAt: null,
        queuedMessageCount: 0,
      }),
      stop: async ({ threadId }: { threadId: string }) => {
        stopped.push(threadId);
      },
      spawn: async (input: unknown) => {
        spawned.push(input);
        return { id: "thr_fd2" };
      },
      queuedMessages: { list: async () => [] },
      events: { list: async () => [] },
    },
    {
      providers: {
        list: async () => [{ id: "claude-code", available: true, capabilities: null }],
        models: async () => ({ models: [] }),
      },
    },
  );
  const id = await userTurn(store, "s", "can you spawn new persistent agents?");
  await store.patch("s", id, { delivery: "pending", sentAt: ago(30 * 60_000) });
  // The fake clock: diagnoseDesk reads Date.now(); the message was sent 30 min before it.
  await store.patch("s", id, { sentAt: new Date(Date.now() - 30 * 60_000).toISOString() });
  await store.run("s", () => rt.checkDesk("s"));
  const notices = store.view("s").filter((e): e is NoticeEntry => e.kind === "notice");
  expect(notices).toHaveLength(1);
  expect(notices[0]?.level).toBe("error");
  expect(notices[0]?.deskStuck).toBe(true);
  expect(notices[0]?.retryEntry).toBe(id);
  // A second pass does not repeat it.
  await store.run("s", () => rt.checkDesk("s"));
  expect(store.view("s").filter((e) => e.kind === "notice")).toHaveLength(1);

  await rt.retryFrontDesk("s", notices[0]?.id);
  expect(stopped).toEqual(["thr_fd"]);
  expect(spawned).toHaveLength(1);
  expect(store.require("s").agent.frontDesk.threadId).toBe("thr_fd2");
  rt.dispose?.();
});
