// Owner 02.12 (AGT-213): an agent creates agents on the user's request; never
// from routine lineage or a thread with no agent.
import { expect, test } from "bun:test";
import { markTainted } from "./ask.ts";
import {
  BIND_COMMAND_FRESH_MS,
  refuseCreateFromRoutine,
  refuseOtherAgentSetup,
  userConsent,
} from "./cliMore.ts";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";

// AGT-479 (D-094): the agent's own setup gates call userConsent with no target.
const userCommandBehind = (rt: Parameters<typeof userConsent>[0], t: string, now?: number) =>
  !!userConsent(rt, t, null, undefined, now);

test("an agent's front desk or direct worker may create an agent; a routine run may not", async () => {
  const { rt } = await fakeRuntime({});
  const r = rt.store.require("s");
  const desk = r.agent.frontDesk.threadId as string;
  expect(desk).toBeTruthy();
  expect(() => refuseCreateFromRoutine(rt, desk)).not.toThrow();
  // The owner's own threads (not the plugin's) were never refused.
  expect(() => refuseCreateFromRoutine(rt, "thr_owner")).not.toThrow();
  expect(() => refuseCreateFromRoutine(rt, undefined)).not.toThrow();
  const base = r.tasks.tasks[0];
  r.tasks.tasks.push({
    ...(base ?? {}),
    ref: "t_direct",
    threadId: "thr_direct",
    routine: null,
  } as never);
  expect(() => refuseCreateFromRoutine(rt, "thr_direct")).not.toThrow();
  r.tasks.tasks.push({
    ...(base ?? {}),
    ref: "t_run",
    threadId: "thr_run",
    routine: { id: "rt_x", run: "rr_x", rev: 1, title: "x", report: "when-something" },
  } as never);
  expect(() => refuseCreateFromRoutine(rt, "thr_run")).toThrow(/routine run/);
});

test("an agent sets up itself or another agent on the user's command; a routine run sets up none", async () => {
  const { rt, store } = await fakeRuntime({});
  const r = rt.store.require("s");
  const desk = r.agent.frontDesk.threadId as string;
  // Security's review of 0.4.7 (high): no setup without the user's own command.
  startTurn(r.agent.frontDesk, null);
  expect(() => refuseOtherAgentSetup(rt, desk, "pr", "Notes")).toThrow(
    /No message of the user proves this/,
  );
  expect(() => refuseOtherAgentSetup(rt, desk, "s", "Notes")).toThrow(
    /No message of the user proves this/,
  );
  startTurn(r.agent.frontDesk, await userTurn(store, "s", "set PR up"));
  expect(() => refuseOtherAgentSetup(rt, desk, "pr", "Notes")).not.toThrow();
  markTainted(rt, "s");
  expect(() => refuseOtherAgentSetup(rt, desk, "pr", "Notes")).toThrow(
    /No message of the user proves this/,
  );
  // AGT-531 (D-113): self-setup passes on verified userConsent too.
  startTurn(r.agent.frontDesk, await userTurn(store, "s", "again"));
  expect(() => refuseOtherAgentSetup(rt, desk, "s", "Notes")).not.toThrow();
  expect(() => refuseOtherAgentSetup(rt, "thr_owner", "s", "Notes")).not.toThrow();
  r.tasks.tasks.push({
    ...(r.tasks.tasks[0] ?? {}),
    ref: "t_run2",
    threadId: "thr_run2",
    routine: { id: "rt_x", run: "rr_x", rev: 1, title: "x", report: "when-something" },
  } as never);
  expect(() => refuseOtherAgentSetup(rt, "thr_run2", "pr", "Notes")).toThrow(
    /No message of the user proves this/,
  );
});

// AGT-226 (owner 02.12): bindings from an agent's thread need the user's own command.
const worker = (over: Record<string, unknown>) =>
  ({ ref: "t_wwwwww", threadId: "thr_w", routine: null, ...over }) as never;
const HOUR = 60 * 60 * 1000;

test("front desk: the user's message binds; a wake or own return binds only while it is fresh", async () => {
  const { rt, store } = await fakeRuntime({});
  const r = rt.store.require("s");
  const fd = r.agent.frontDesk;
  // No user message in the chat at all: refused as before.
  startTurn(fd, null);
  expect(userCommandBehind(rt, "thr_fd")).toBe(false);
  startTurn(fd, "wake:t_xxxxxx:1");
  expect(userCommandBehind(rt, "thr_fd")).toBe(false);
  const said = await userTurn(store, "s", "создай агента PR с папкой сайта");
  const at = Date.parse(store.entry("s", said)?.ts ?? "");
  expect(userCommandBehind(rt, "thr_fd")).toBe(true);
  // The worker's result wakes the desk: the user's message 1 h ago still counts, 7 h ago not.
  r.tasks.tasks.push(worker({ ref: "t_xxxxxx", turn: said }));
  startTurn(fd, "wake:t_xxxxxx:1");
  expect(userCommandBehind(rt, "thr_fd", at + HOUR)).toBe(true);
  expect(userCommandBehind(rt, "thr_fd", at + 7 * HOUR)).toBe(false);
  // A wake of work that read another thread, or came from a say: refused.
  const t = r.tasks.tasks.at(-1) as unknown as Record<string, unknown>;
  t.startTainted = true;
  expect(userCommandBehind(rt, "thr_fd", at + HOUR)).toBe(false);
  delete t.startTainted;
  t.startOrigin = "say";
  expect(userCommandBehind(rt, "thr_fd", at + HOUR)).toBe(false);
  delete t.startOrigin;
  // Another agent's request in the desk's chat: refused; a return of its own ask: allowed.
  const base = store.entry("s", said) as object;
  const other = await store.append("s", {
    ...base,
    id: undefined,
    sender: {
      kind: "agent",
      slug: "lead",
      exchange: { id: "x1", asker: "lead", depth: 1, chain: ["lead"], origin: "user" },
    },
  } as never);
  startTurn(fd, other?.id ?? null);
  expect(userCommandBehind(rt, "thr_fd", at + HOUR)).toBe(false);
  const back = await store.append("s", {
    ...base,
    id: undefined,
    sender: {
      kind: "agent",
      slug: "pr",
      exchange: { id: "x2", asker: "s", depth: 1, chain: ["s"], origin: "user" },
    },
  } as never);
  startTurn(fd, back?.id ?? null);
  expect(userCommandBehind(rt, "thr_fd", at + HOUR)).toBe(true);
  // A turn that peeked at another thread: refused even on the user's message.
  await userTurn(store, "s", "и ещё");
  markTainted(rt, "s");
  expect(userCommandBehind(rt, "thr_fd")).toBe(false);
});

test("worker: binds on the user's recent message behind its work; otherwise refused", async () => {
  const { rt, store } = await fakeRuntime({});
  const r = rt.store.require("s");
  // No user message: a worker of a wake is refused as before.
  r.tasks.tasks.push(worker({ turn: "wake:t_xxxxxx:1" }));
  expect(userCommandBehind(rt, "thr_w")).toBe(false);
  const said = await userTurn(store, "s", "Я все разрешаю, иди создай PR");
  const at = Date.parse(store.entry("s", said)?.ts ?? "");
  const t = r.tasks.tasks.at(-1) as unknown as Record<string, unknown>;
  t.turn = said;
  expect(userCommandBehind(rt, "thr_w", at + HOUR)).toBe(true);
  // AGT-479 (D-094): the work's latest instruction counts for 24 h, not 6.
  expect(userCommandBehind(rt, "thr_w", at + BIND_COMMAND_FRESH_MS + 1)).toBe(true);
  expect(userCommandBehind(rt, "thr_w", at + 24 * HOUR + 1)).toBe(false);
  // Security's review of 0.4.7: work started in a later wake turn does not
  // count the user's other messages; only the one that started it.
  t.turn = "wake:t_xxxxxx:1";
  expect(userCommandBehind(rt, "thr_w", at + HOUR)).toBe(false);
  t.turn = said;
  // AGT-479 (D-094): any work, also another agent's ask, on the user's message behind it.
  for (const [k, v] of [
    ["startOrigin", "say"],
    ["startOrigin", "thread"],
    ["exchange", { id: "x1", asker: "other", depth: 1, chain: ["other"], origin: "user" }],
    ["exchange", { id: "x2", asker: "s", depth: 1, chain: ["s"], origin: "user", tainted: true }],
  ] as const) {
    t[k] = v;
    expect(userCommandBehind(rt, "thr_w", at + HOUR)).toBe(true);
    delete t[k];
  }
  for (const [k, v] of [
    ["startTainted", true],
    ["startOrigin", "routine"],
    ["exchange", { id: "x3", asker: "other", depth: 1, chain: ["other"], origin: "routine" }],
    ["fromRoutine", true],
    ["routine", { id: "rt_x", run: "rr_x", rev: 1, title: "x", report: "when-something" }],
  ] as const) {
    t[k] = v;
    expect(userCommandBehind(rt, "thr_w", at + HOUR)).toBe(false);
    delete t[k];
  }
  expect(userCommandBehind(rt, "thr_w", at + HOUR)).toBe(true);
  // Threads the plugin does not know never pass.
  expect(userCommandBehind(rt, "thr_nobody")).toBe(false);
});

test("AGT-230: another agent is set up from the front desk on the user's own turn, or from work the user's fresh message started", async () => {
  const { rt, store } = await fakeRuntime({});
  const r = rt.store.require("s");
  const said = await userTurn(store, "s", "set up PR");
  r.tasks.tasks.push({
    ...(r.tasks.tasks[0] ?? {}),
    ref: "t_www008",
    threadId: "thr_w8",
    routine: null,
    turn: said,
  } as never);
  expect(() => refuseOtherAgentSetup(rt, "thr_w8", "pr", "Notes")).not.toThrow();
  r.tasks.tasks.push({
    ...(r.tasks.tasks[0] ?? {}),
    ref: "t_www009",
    threadId: "thr_w9",
    routine: null,
    turn: "wake:t_www008:1",
  } as never);
  expect(() => refuseOtherAgentSetup(rt, "thr_w9", "pr", "Notes")).toThrow(
    /No message of the user proves this/,
  );
  startTurn(r.agent.frontDesk, "wake:t_www009:1");
  expect(() =>
    refuseOtherAgentSetup(rt, r.agent.frontDesk.threadId as string, "pr", "Notes"),
  ).toThrow(/No message of the user proves this/);
  startTurn(r.agent.frontDesk, said);
  expect(() =>
    refuseOtherAgentSetup(rt, r.agent.frontDesk.threadId as string, "pr", "Notes"),
  ).not.toThrow();
});

// Security's verdict on 0.5.9 (high + critical 1): a subthread a routine run spawned is
// refused agent creation, setup and routine fire; a thread whose parents BB does not
// does not answer (a 503) is never refused — it may be the user's own. A chain it
// answers that never reaches a root (a loop, deeper than DEEP_LIMIT) is the same:
// routine work without grants, never refused (Architect on 59dc8f52, R24).
test("refuseFromSpawnedThread: a routine's subthread is refused; the user's own and unreadable threads pass", async () => {
  const { refuseFromSpawnedThread } = await import("./threadAgent.ts");
  const parents: Record<string, string | null> = {
    thr_kid: "thr_run",
    thr_grandkid: "thr_kid",
    thr_mine: "thr_user",
    thr_loop1: "thr_loop2",
    thr_loop2: "thr_loop1",
    thr_kid503: "thr_broken",
  };
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => {
      const id = String(a.threadId);
      if (id === "thr_broken") throw new Error("503");
      return { id, environmentId: null, parentThreadId: parents[id] ?? null };
    },
  });
  const r = rt.store.require("s");
  r.tasks.tasks.push({
    ...(r.tasks.tasks[0] ?? {}),
    ref: "t_run",
    threadId: "thr_run",
    routine: { id: "rt_x", run: "rr_x", rev: 1, title: "x", report: "when-something" },
  } as never);
  const no = () => {
    throw new Error("refused");
  };
  await expect(refuseFromSpawnedThread(rt, "thr_kid", no)).rejects.toThrow("refused");
  await expect(refuseFromSpawnedThread(rt, "thr_grandkid", no)).rejects.toThrow("refused");
  for (const id of ["thr_mine", "thr_broken", "thr_kid503"])
    await expect(refuseFromSpawnedThread(rt, id, no)).resolves.toBeUndefined();
  // Regression (Architect on 59dc8f52): a cycle and a chain deeper than 32 pass.
  await expect(refuseFromSpawnedThread(rt, "thr_loop1", no)).resolves.toBeUndefined();
  for (let d = 0; d < 40; d++) parents[`thr_deep${d}`] = d === 39 ? "thr_run" : `thr_deep${d + 1}`;
  await expect(refuseFromSpawnedThread(rt, "thr_deep0", no)).resolves.toBeUndefined();
  const { cliFire } = await import("./routines.ts");
  await expect(
    cliFire(rt, "s", { routine: "x", callerThreadId: "thr_grandkid" }),
  ).rejects.toMatchObject({ code: "routine_fire_refused" });
  expect(() => refuseCreateFromRoutine(rt, "thr_mine")).not.toThrow();
});
