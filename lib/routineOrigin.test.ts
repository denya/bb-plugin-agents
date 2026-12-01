// B-196 / B-197 follow-ups (Security's re-check): work started in a routine run
// keeps the routine origin in its wakes, and such a turn answers as data.
import { expect, test } from "bun:test";
import { answerGrade } from "./delegate.ts";
import { turnOrigin } from "./exchange.ts";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { newAgentJson } from "./store.ts";
import type { Task } from "./types.ts";

test("a wake of work started in a routine run is a routine turn, and its answers are data", async () => {
  const { rt, store } = await fakeRuntime({});
  store.require("s").tasks.tasks.push({
    ref: "t_child1",
    title: "Child",
    state: "needs_you",
    fromRoutine: true,
    revision: 1,
  } as unknown as Task);
  startTurn(store.require("s").agent.frontDesk, "wake:t_child1:1");
  expect(turnOrigin(rt, "s")).toBe("routine");
  expect(answerGrade(rt, "s", "s")).toBe("data");
});

test("H4 re-check: work a routine run started is refused like the run itself, and answers about it are data", async () => {
  const { routineRefusal, routineBornWake } = await import("./routines.ts");
  const { rt, store } = await fakeRuntime({});
  const child = {
    ref: "t_child2",
    title: "Child",
    state: "needs_you",
    fromRoutine: true,
    revision: 1,
  } as unknown as Task;
  store.require("s").tasks.tasks.push(child);
  startTurn(store.require("s").agent.frontDesk, "wake:t_child2:1");
  expect(routineBornWake(rt, "s")?.ref).toBe("t_child2");
  expect(routineRefusal(rt, "s", "agents_task_start", { authorised: ["send"] })).not.toBeNull();
  expect(routineRefusal(rt, "s", "agents_task_tell", { ref: "t_child2" })).toBeNull();
  expect(routineRefusal(rt, "s", "agents_task_tell", { ref: "t_other" })).not.toBeNull();
  expect(answerGrade(rt, "s", "s", child)).toBe("data");
});

// B-209 (AGT-188): routine-born work is held to the routine's limits in every hook.
test("B-209 hole 3: a routine-born worker read card is decided by the routine gate (B-214)", async () => {
  const resolves: unknown[] = [];
  const { rt, store } = await fakeRuntime({
    interactions: {
      list: async () => [],
      resolve: async (a: unknown) => {
        resolves.push(a);
        return {};
      },
    },
  });
  rt.settings.workerPermissionMode = "auto";
  store.require("s").tasks.tasks.push({
    ref: "t_child3",
    title: "Child",
    state: "running",
    threadId: "thr_c3",
    provider: "claude-code",
    fromRoutine: true,
    revision: 1,
    needsYou: null,
  } as unknown as Task);
  rt.roles.set("thr_c3", { slug: "s", role: "worker", ref: "t_child3" });
  rt.onInteractionPending(
    { id: "thr_c3" } as never,
    {
      id: "pint_r",
      status: "pending",
      origin: { kind: "provider" },
      payload: { kind: "approval", subject: { kind: "command", command: "ls -la" } },
    } as never,
  );
  await rt.store.run("s", async () => undefined);
  // B-214: the routine gate decides it (a read is allowed), never the read shortcut or the user.
  expect(resolves).toHaveLength(1);
  expect(resolves[0]).toMatchObject({ resolution: { decision: "allow_once" } });
  expect(rt.store.require("s").tasks.tasks[0]?.needsYou ?? null).toBeNull();
});

test("B-209 hole 4: a wake of routine-born work cannot carry outside actions on", async () => {
  const { assertMayAuthorise } = await import("./tasks.ts");
  const { rt, store } = await fakeRuntime({});
  store.require("s").tasks.tasks.push({
    ref: "t_child4",
    title: "Child",
    state: "done",
    fromRoutine: true,
    authorised: ["email the landlord"],
    revision: 1,
  } as unknown as Task);
  startTurn(store.require("s").agent.frontDesk, "wake:t_child4:1");
  expect(() => assertMayAuthorise(rt, "s", ["email the landlord"])).toThrow("Refused");
});

// ----- B-214 (AGT-193, P0): routine work never reaches code ------------------------

const agentEntry = (store: Awaited<ReturnType<typeof fakeRuntime>>["store"], origin: string) =>
  store.append("s", {
    kind: "user",
    text: "please fix lib/routines",
    clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "x")}`,
    sender: {
      kind: "agent",
      slug: "lead",
      exchange: { id: "x_r1", asker: "lead", depth: 1, chain: ["lead", "s"], origin },
    },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 1,
    intentSeq: 0,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  } as never);

test("B-214 hop 1: a routine wake cannot start code work or steer it; text in scratch is fine", async () => {
  const { routineRefusal } = await import("./routines.ts");
  const { ROUTINE_CODE_BAN, routineOrigin } = await import("./exchange.ts");
  const { rt, store } = await fakeRuntime({});
  const run = {
    ref: "t_rrun01",
    title: "Run",
    state: "done",
    routine: { id: "rt_aaaaaaaa", run: "rn_1" },
    revision: 1,
    where: { mode: "scratch" },
    kind: "text",
  } as unknown as Task;
  const live = {
    ref: "t_live01",
    title: "Fix",
    state: "running",
    where: { mode: "write", path: "/x" },
    kind: "code",
    revision: 1,
  } as unknown as Task;
  store.require("s").tasks.tasks.push(run, live);
  startTurn(store.require("s").agent.frontDesk, "wake:t_rrun01:1");
  const start = (args: Record<string, unknown>) =>
    routineRefusal(rt, "s", "agents_task_start", args);
  expect(start({ kind: "code", where: { mode: "scratch" } })).toBe(ROUTINE_CODE_BAN);
  for (const mode of ["edit", "write", "reuse"])
    expect(start({ kind: "text", where: { mode } })).toBe(ROUTINE_CODE_BAN);
  expect(start({ kind: "text", where: { mode: "scratch" } })).toBeNull();
  expect(routineRefusal(rt, "s", "agents_task_tell", { ref: "t_live01" })).toBe(ROUTINE_CODE_BAN);
  expect(routineOrigin(run)).toBe(true);
});

test("B-214 hop 2: an ask from a routine turn: turn origin routine, code start and tell refused, no delegate line", async () => {
  const { exchangeRefusal, routineAskBan, routineLineage } = await import("./exchange.ts");
  const ROUTINE_CODE_BAN = routineAskBan("Lead");
  const { technicalDelegateOfTurn } = await import("./delegate.ts");
  const { rt, store } = await fakeRuntime({});
  await store.create(newAgentJson({ slug: "lead", name: "Lead" }), "Rules.");
  store.require("s").agent.delegates = ["lead"];
  const e = await agentEntry(store, "routine");
  startTurn(store.require("s").agent.frontDesk, e?.id ?? null);
  expect(turnOrigin(rt, "s")).toBe("routine");
  expect(routineLineage(rt, "s")).toBe(true);
  expect(technicalDelegateOfTurn(rt, "s")).toBeNull();
  expect(
    exchangeRefusal(rt, "s", "agents_task_start", { kind: "code", where: { mode: "scratch" } }),
  ).toBe(ROUTINE_CODE_BAN);
  expect(
    exchangeRefusal(rt, "s", "agents_task_start", {
      kind: "text",
      where: { mode: "write", path: "/r" },
    }),
  ).toBe(ROUTINE_CODE_BAN);
  store.require("s").tasks.tasks.push({
    ref: "t_live02",
    title: "Fix",
    state: "running",
    where: { mode: "write", path: "/x" },
    kind: "text",
    revision: 1,
    exchange: { id: "x_r1", asker: "lead", depth: 1, chain: ["lead", "s"], origin: "routine" },
  } as unknown as Task);
  expect(exchangeRefusal(rt, "s", "agents_task_tell", { ref: "t_live02" })).toBe(ROUTINE_CODE_BAN);
  // A plain agent ask (not routine) keeps today's grade.
  const clean = await agentEntry(store, "agent");
  startTurn(store.require("s").agent.frontDesk, clean?.id ?? null);
  expect(turnOrigin(rt, "s")).toBe("agent");
  expect(technicalDelegateOfTurn(rt, "s")).toBe("lead");
});

test("B-214 hop 3 and planWorker: lineage stays on the task; routine work gets accept-edits; the backstop refuses code places", async () => {
  const { routineOrigin, ROUTINE_CODE_BAN } = await import("./exchange.ts");
  const { workerModeFor } = await import("./permission.ts");
  const { rt } = await fakeRuntime({});
  rt.settings.workerPermissionMode = "auto";
  const viaAsk = { exchange: { origin: "routine" }, where: { mode: "scratch" } } as unknown as Task;
  expect(routineOrigin(viaAsk)).toBe(true);
  expect(routineOrigin({ fromRoutine: true } as unknown as Task)).toBe(true);
  expect(routineOrigin({ exchange: { origin: "agent", tainted: true } } as unknown as Task)).toBe(
    false,
  );
  expect(workerModeFor(rt, viaAsk)).toBe("accept-edits");
  expect(workerModeFor(rt, { where: { mode: "scratch" } } as unknown as Task)).toBe("auto");
  const write = {
    ref: "t_w",
    provider: "claude-code",
    model: "m",
    fromRoutine: true,
    where: { mode: "write", path: "/x" },
    kind: "text",
    attachments: [],
    brief: "b",
  } as unknown as Task;
  expect(await rt.planWorker("s", write)).toBe(ROUTINE_CODE_BAN);
  const kept = {
    ...write,
    where: { mode: "scratch" },
    handover: { environmentId: "env_1", projectId: "proj_1" },
  } as unknown as Task;
  expect(await rt.planWorker("s", kept)).toBe(ROUTINE_CODE_BAN);
});

test("B-214 e2e: a routine worker's git commit card is denied, a draft and Notion are allowed; nothing for the user", async () => {
  const resolves: Array<{ resolution: { decision: string } }> = [];
  const notifies: string[] = [];
  const { rt, store } = await fakeRuntime({
    interactions: {
      list: async () => [],
      resolve: async (a: never) => {
        resolves.push(a);
        return {};
      },
    },
  });
  rt.notify = async (_s, _t, text) => {
    notifies.push(text);
  };
  store.require("s").tasks.tasks.push({
    ref: "t_rw0001",
    title: "Run",
    state: "running",
    threadId: "thr_rw",
    provider: "claude-code",
    routine: { id: "rt_aaaaaaaa", run: "rn_1" },
    revision: 1,
    needsYou: null,
    where: { mode: "scratch" },
    kind: "text",
  } as unknown as Task);
  rt.roles.set("thr_rw", { slug: "s", role: "worker", ref: "t_rw0001" });
  const card = (id: string, subject: unknown) =>
    rt.onInteractionPending(
      { id: "thr_rw" } as never,
      {
        id,
        status: "pending",
        origin: { kind: "provider" },
        payload: { kind: "approval", availableDecisions: ["allow_once", "deny"], subject },
      } as never,
    );
  card("p1", { kind: "command", command: "git commit -am x", cwd: "/tmp" });
  card("p2", {
    kind: "tool_use",
    tool: "mcp__claude_ai_Notion__notion-create-pages",
    presentation: {},
  });
  await rt.store.run("s", async () => undefined);
  expect(resolves.map((r) => r.resolution.decision)).toEqual(["deny", "allow_once"]);
  expect(store.require("s").tasks.tasks[0]?.needsYou ?? null).toBeNull();
  expect(store.require("s").tasks.tasks[0]?.state).toBe("running");
  expect(notifies).toEqual([]);
  expect(
    rt.store.view("s").filter((e) => e.kind === "task" && e.event === "needs_you"),
  ).toHaveLength(0);
});

// Security's re-check of AGT-193 (medium, low).
test("a routine-lineage ask may tell only routine work; other work stays as it is", async () => {
  const { exchangeRefusal } = await import("./exchange.ts");
  const { rt, store } = await fakeRuntime({});
  await store.create(newAgentJson({ slug: "lead", name: "Lead" }), "Rules.");
  store.require("s").tasks.tasks.push(
    {
      ref: "t_plain1",
      title: "Notes",
      state: "running",
      where: { mode: "scratch" },
      kind: "text",
      revision: 1,
    } as unknown as Task,
    {
      ref: "t_rtn001",
      title: "Routine notes",
      state: "running",
      where: { mode: "scratch" },
      kind: "text",
      revision: 1,
      exchange: { id: "x_r1", asker: "lead", depth: 1, chain: ["lead", "s"], origin: "routine" },
    } as unknown as Task,
  );
  const e = await agentEntry(store, "routine");
  startTurn(store.require("s").agent.frontDesk, e?.id ?? null);
  expect(exchangeRefusal(rt, "s", "agents_task_tell", { ref: "t_plain1", message: "x" })).toContain(
    "only add to work started for routine requests",
  );
  expect(
    exchangeRefusal(rt, "s", "agents_task_tell", { ref: "t_rtn001", message: "x" }),
  ).toBeNull();
  // A clean agent ask keeps today's rules.
  const clean = await agentEntry(store, "agent");
  startTurn(store.require("s").agent.frontDesk, clean?.id ?? null);
  expect(
    exchangeRefusal(rt, "s", "agents_task_tell", { ref: "t_plain1", message: "x" }) ?? "",
  ).not.toContain("routine");
});

test("tainted work leaves auto: accept-edits like routine work", async () => {
  const { workerModeFor } = await import("./permission.ts");
  const rt = { settings: { workerPermissionMode: "auto" as const } };
  const base = { ref: "t_x", title: "x", state: "queued", revision: 1 } as unknown as Task;
  expect(workerModeFor(rt, base)).toBe("auto");
  expect(
    workerModeFor(rt, {
      ...base,
      exchange: { id: "x_1", asker: "a", depth: 1, chain: ["a", "s"], tainted: true },
    } as Task),
  ).toBe("accept-edits");
  expect(workerModeFor(rt, { ...base, fromRoutine: true } as Task)).toBe("accept-edits");
});
