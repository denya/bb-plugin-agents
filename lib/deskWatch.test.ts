// AGT-260 (P0 02.12): a new user wrote to Floquet and saw nothing for 30 min:
// no reply, no work, no error; later messages only said "queued". The desk
// watch turns such a turn into a visible notice with a Retry that really
// starts over.

import { expect, test } from "bun:test";
import {
  DESK_STALL_MS,
  DESK_START_MS,
  deadSession,
  deskProblemText,
  diagnoseDesk,
} from "./deskWatch.ts";
import { fakeRuntime, userTurn, waitFor } from "./fakes.ts";
import type { NoticeEntry } from "./types.ts";

const now = 10_000_000_000;
/** The runtime's private desk-outcome handler, for the tests below. */
type OutcomeFn = (slug: string, threadId: string, o: unknown, who: unknown) => Promise<void>;
const deskOutcome = (rt: unknown): OutcomeFn => {
  const r = rt as { onFrontDeskOutcome: OutcomeFn };
  return r.onFrontDeskOutcome.bind(r);
};
const ago = (ms: number) => new Date(now - ms).toISOString();
const thread = (status: string) => ({ status, archivedAt: null, deletedAt: null });

test("a message with no turn started: quiet before 2 min, a problem after", () => {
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
  await store.patch("s", id, { delivery: "pending" });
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
  rt.dispose();
});

test("a desk waiting on the user's approval card is not called stalled", () => {
  const p = diagnoseDesk({
    entry: { delivery: "sent", ts: ago(40 * 60_000) },
    threadId: "thr_fd",
    thread: thread("running"),
    newestRowAt: now - DESK_STALL_MS * 2,
    now,
    awaitingApproval: true,
  });
  expect(p).toBeNull();
});

test("dead sessions found in the clean-install run (02.12) are classified", () => {
  expect(deadSession("Not logged in · Please run /login")).toBe("login");
  expect(deadSession("401 Failed to authenticate")).toBe("login");
  expect(deadSession("No conversation found with session ID: 1234")).toBe("gone");
  expect(deadSession("Rate limit reached")).toBeNull();
  expect(deadSession(null)).toBeNull();
});

test("clean install: a lost session is replaced once and the message answered by a fresh one", async () => {
  const stopped: string[] = [];
  const spawned: unknown[] = [];
  const { rt, store } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: "idle",
        archivedAt: null,
        deletedAt: null,
        queuedMessageCount: 0,
      }),
      stop: async ({ threadId }: { threadId: string }) => {
        stopped.push(threadId);
      },
      spawn: async (input: unknown) => {
        spawned.push(input);
        return { id: `thr_new${spawned.length}` };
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
  const id = await userTurn(store, "s", "ау?");
  const failed = {
    turnId: "turn_1",
    status: "failed",
    text: "",
    error: "No conversation found with session ID: x",
    seq: 5,
  };
  const call = (o: unknown) =>
    deskOutcome(rt)("s", "thr_fd", o, {
      solicited: true,
      mixed: false,
      turnEntryId: id,
    });
  await store.run("s", () => call(failed));
  // AGT-336: wait for the replacement itself, not a fixed 30 ms.
  await waitFor(() => stopped.length >= 1 && spawned.length >= 1);
  expect(stopped).toEqual(["thr_fd"]);
  expect(spawned).toHaveLength(1);
  expect(store.view("s").some((e) => e.kind === "notice" && e.level === "error")).toBe(false);
  // The fresh session failing the same way gets the visible error with a fresh-session Retry.
  await store.run("s", () =>
    deskOutcome(rt)(
      "s",
      "thr_new1",
      { ...failed, turnId: "turn_2", seq: 9 },
      {
        solicited: true,
        mixed: false,
        turnEntryId: id,
      },
    ),
  );
  const err = store
    .view("s")
    .filter((e): e is NoticeEntry => e.kind === "notice" && e.level === "error");
  expect(err).toHaveLength(1);
  expect(err[0]?.deskStuck).toBe(true);
  expect(spawned).toHaveLength(1);
  rt.dispose();
});

test("not signed in: the error says where to sign in, and Retry starts a fresh session", async () => {
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status: "error", archivedAt: null, deletedAt: null }),
  });
  const id = await userTurn(store, "s", "Привет, что ты умеешь?");
  await store.run("s", () =>
    deskOutcome(rt)(
      "s",
      "thr_fd",
      {
        turnId: "t1",
        status: "failed",
        text: "",
        error: "401 Failed to authenticate",
        seq: 3,
      },
      { solicited: true, mixed: false, turnEntryId: id },
    ),
  );
  const n = store.view("s").find((e): e is NoticeEntry => e.kind === "notice");
  expect(n?.text).toContain("Sign in from BB Settings");
  expect(n?.text).not.toContain("401");
  expect(n?.loginLanguage).toBe("Russian");
  expect(n?.deskStuck).toBe(true);
  rt.dispose();
});

test("the plugin start does not wait for BB's provider list", async () => {
  let asked = false;
  let release: () => void = () => {};
  const { rt } = await fakeRuntime(
    {},
    {
      providers: {
        list: () =>
          new Promise((r) => {
            asked = true;
            release = () => r([{ id: "claude-code", available: true }]);
          }),
        models: async () => ({ models: [{ model: "m1", isDefault: true }] }),
      },
    },
  );
  rt.settings.frontDeskProvider = "";
  rt.settings.frontDeskModel = "";
  const t0 = Date.now();
  rt.refreshDeskInBackground(2, 10);
  expect(Date.now() - t0).toBeLessThan(50);
  await waitFor(() => asked);
  release();
  await waitFor(() => rt.settings.frontDeskProvider === "claude-code");
  expect(rt.settings.frontDeskProvider).toBe("claude-code");
  rt.dispose();
});

test("a settings change during the start's provider lookup wins; one lookup in flight", async () => {
  let calls = 0;
  let release: () => void = () => {};
  const { rt } = await fakeRuntime(
    {},
    {
      providers: {
        list: () => {
          calls += 1;
          return new Promise((r) => {
            release = () => r([{ id: "claude-code", available: true }]);
          });
        },
        models: async () => ({ models: [{ model: "m1", isDefault: true }] }),
      },
    },
  );
  rt.settings = { ...rt.settings, frontDeskProvider: "", frontDeskModel: "" };
  const a = rt.refreshDesk();
  const b = rt.refreshDesk();
  await waitFor(() => calls === 1);
  // The user picks a model while the lookup runs.
  rt.settings = { ...rt.settings, frontDeskProvider: "codex", frontDeskModel: "user-pick" };
  release();
  await Promise.all([a, b]);
  expect(calls).toBe(1);
  expect(rt.settings.frontDeskModel).toBe("user-pick");
  rt.dispose();
});
