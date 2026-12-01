// B-053: a start error a retry does not fix (HTTP 400, 409 «no usable git branch»)
// is classified permanent; the same start again is refused with no new task and
// no new card; a routine run that hits one pauses the routine at once.

import { expect, test } from "bun:test";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { fireRoutine, saveRoutine, settleRun } from "./routines.ts";
import { permanentStartError } from "./runtime.ts";
import { startTask } from "./tasks.ts";
import type { Task, UserEntry } from "./types.ts";

test("which start errors are permanent", () => {
  const msg400 = "Provider acp-antigravity only supports accept-edits, full permission mode.";
  expect(permanentStartError(400, msg400)).toBe(true);
  expect(permanentStartError(400, "Personal project threads must use a personal workspace")).toBe(
    true,
  );
  expect(permanentStartError(404, "not found")).toBe(true);
  expect(permanentStartError(409, "This project checkout has no usable git branch.")).toBe(true);
  expect(permanentStartError(409, "thread is busy")).toBe(false);
  expect(permanentStartError(408, "timeout")).toBe(false);
  expect(permanentStartError(429, "rate limited")).toBe(false);
  expect(permanentStartError(503, "unavailable")).toBe(false);
  expect(permanentStartError(null, "socket hang up")).toBe(false);
});

const models = {
  providers: {
    list: async () => [],
    models: async () => ({
      models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
      modelLoadError: null,
    }),
  },
};

async function failing(status: number, message: string, turn: string | null = "c_000122") {
  let calls = 0;
  const f = await fakeRuntime(
    {
      spawn: async () => {
        calls += 1;
        throw Object.assign(new Error(`HTTP ${status}: ${message}`), { status });
      },
      list: async () => [],
    },
    models,
  );
  startTurn(f.rt.store.require("s").agent.frontDesk, turn);
  return { ...f, calls: () => calls };
}

const brief = {
  title: "Разбор: почему кейс Тима (TIE) не вышел с первого раза",
  brief: "Review.",
  kind: "text" as const,
  where: { mode: "scratch" as const },
};

const failedCards = (rt: Awaited<ReturnType<typeof fakeRuntime>>["rt"]) =>
  rt.store.view("s").filter((e) => e.kind === "task" && e.event === "failed").length;

test("a permanent start error: one card; the same start again is refused before any card", async () => {
  const { rt, calls } = await failing(
    400,
    "Provider only supports accept-edits, full permission mode.",
  );
  await expect(startTask(rt, "s", brief)).rejects.toThrow(/permanent.*Do not retry/s);
  await expect(startTask(rt, "s", brief)).rejects.toThrow(/Not started: the same work/);
  await expect(startTask(rt, "s", brief)).rejects.toThrow(/Not started: the same work/);
  expect(calls()).toBe(1);
  expect(rt.store.require("s").tasks.tasks).toHaveLength(1);
  expect(failedCards(rt)).toBe(1);
  // Other work still starts (and fails on its own).
  await expect(startTask(rt, "s", { ...brief, title: "Other" })).rejects.toThrow(/could not start/);
  expect(calls()).toBe(2);
  // A later turn may try again: the user may have fixed the cause.
  startTurn(rt.store.require("s").agent.frontDesk, "c_000130");
  await expect(startTask(rt, "s", brief)).rejects.toThrow(/could not start/);
  expect(calls()).toBe(3);
});

test("a transient start error (409 busy) does not block a retry", async () => {
  const { rt, calls } = await failing(409, "the agent became busy");
  await expect(startTask(rt, "s", brief)).rejects.toThrow(/could not start/);
  await expect(startTask(rt, "s", brief)).rejects.toThrow(/could not start/);
  expect(calls()).toBe(2);
  expect(rt.store.require("s").tasks.tasks.every((t) => !t.result?.permanent)).toBe(true);
});

test("a routine whose run hits a permanent start error pauses at once", async () => {
  const { rt } = await failing(409, "This project checkout has no usable git branch.");
  rt.onRoutineSettled = (slug, task) => settleRun(rt, slug, task);
  const e = (await rt.store.append("s", {
    kind: "user",
    text: "каждый день",
    clientKey: "ck_0000000000000009",
    sender: { kind: "user" },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: null,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  })) as UserEntry;
  startTurn(rt.store.require("s").agent.frontDesk, e.id);
  const now = Date.parse("2026-11-29T12:00:00Z");
  const saved = await saveRoutine(
    rt,
    "s",
    { title: "Daily", label: "daily", when: { type: "cron", cron: "0 9 * * *" }, brief: "Check." },
    now,
  );
  if (!("id" in saved)) throw new Error("expected a save");
  const out = await fireRoutine(rt, "s", saved.id, { cause: "manual", scheduledFor: null, now });
  expect(out.status).toBe("failed");
  const task = rt.store.require("s").tasks.tasks.at(-1) as Task;
  expect(task.result?.permanent).toBe(true);
  expect(rt.store.require("s").routines.routines[0]?.paused).toBe("failures");
  const notices = rt.store.view("s").filter((x) => x.kind === "notice");
  expect(notices.some((x) => x.kind === "notice" && /fails the same way/.test(x.text))).toBe(true);
  expect(notices.some((x) => x.kind === "notice" && /after 3 failed/.test(x.text))).toBe(false);
});

test("a routine run refused by its plan counts as an ordinary failure, not an instant pause", async () => {
  const { rt } = await failing(400, "unused");
  const task = { routine: { id: "rt_x" } } as unknown as Task;
  (rt as unknown as { planWorker: () => Promise<string> }).planWorker = async () =>
    "That project does not exist. Use agents_find to list projects.";
  const err = await rt.spawnWorker("s", {
    ...task,
    ref: "t_pppppp",
    title: "Run",
    state: "queued",
    revision: 1,
  } as Task);
  expect(err).not.toMatch(/permanent/);
});
