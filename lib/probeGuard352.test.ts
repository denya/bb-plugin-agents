// AGT-352 (D-043): the desk turn a probe run wakes reports only: it cannot start,
// route or ask. Behind the setting probeDeskGuard (off until AGT-355/356 apply).
import { expect, test } from "bun:test";
import { threadTextRefusal } from "./ask.ts";
import { exchangeRefusal } from "./exchange.ts";
import { fakeRuntime, startTurn, testSettings } from "./fakes.ts";
import { newClientKey } from "./ids.ts";
import {
  fireRoutine,
  probeWakeRefusal,
  routineRefusal,
  saveRoutine,
  settleRun,
} from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import { newAgentJson } from "./store.ts";
import { firstRefusal } from "./toolGate.ts";
import type { Task, UserEntry } from "./types.ts";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const BRIEF = "Report new messages from the family chat.";

const chain = (rt: Runtime, slug: string, tool: string, args: Record<string, unknown> = {}) =>
  firstRefusal([
    ["exchange", () => exchangeRefusal(rt, slug, tool, args)],
    ["probe-wake", () => probeWakeRefusal(rt, slug, tool, args)],
    ["routine", () => routineRefusal(rt, slug, tool, args)],
    ["thread-text", () => threadTextRefusal(rt, slug, tool, args)],
  ])?.text ?? null;

async function setup() {
  const spawned: Array<{ input: Array<{ text?: string }> }> = [];
  const f = await fakeRuntime(
    {
      spawn: async (x: { input: Array<{ text?: string }> }) => {
        spawned.push(x);
        return { id: `thr_w${spawned.length}` };
      },
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        environmentId: null,
        projectId: "proj_personal",
        status: "active",
      }),
      archive: async () => ({}),
    },
    {
      providers: {
        list: async () => [],
        models: async () => ({
          models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
        }),
      },
    },
  );
  f.rt.settings = { ...testSettings, maxWorkers: 4 };
  f.rt.onRoutineSettled = (slug, task) => settleRun(f.rt, slug, task);
  await f.store.create(newAgentJson({ slug: "money", name: "Money" }), "Rules.");
  const e = (await f.rt.store.append("s", {
    kind: "user",
    text: "следи за семейным чатом",
    clientKey: newClientKey(),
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
  } as never)) as UserEntry;
  startTurn(f.rt.store.require("s").agent.frontDesk, e.id);
  const saved = await saveRoutine(
    f.rt,
    "s",
    {
      title: "Family chat",
      label: "on new messages",
      when: { type: "cron" as const, cron: "0 * * * *" },
      brief: BRIEF,
    },
    NOW,
  );
  if (!("id" in saved)) throw new Error("expected a save");
  return { ...f, spawned, routineId: saved.id };
}

async function probeRun(f: Awaited<ReturnType<typeof setup>>, probe: boolean) {
  await fireRoutine(f.rt, "s", f.routineId, {
    cause: probe ? "probe" : "manual",
    scheduledFor: null,
    now: NOW,
    ...(probe
      ? {
          slotKey: "p1",
          payload: "Alex: 750 cash",
          probe: { admit: () => null, reserved: () => {} },
        }
      : {}),
  });
  return f.rt.store.require("s").tasks.tasks.at(-1) as Task;
}

const START = { title: "Record", brief: "Record 750 cash." };

test("guard on: a probe run's wake starts, routes and asks nothing; its own run may be told", async () => {
  const f = await setup();
  f.rt.settings = { ...f.rt.settings, probeDeskGuard: true };
  const run = await probeRun(f, true);
  expect(run.routine?.probe).toBe(true);
  startTurn(f.rt.store.require("s").agent.frontDesk, `wake:${run.ref}:1`);
  expect(chain(f.rt, "s", "agents_task_start", START)).toContain("no new work starts");
  expect(chain(f.rt, "s", "agents_ask", { agent: "money", request: "750 cash" })).toContain(
    "nothing is passed",
  );
  expect(chain(f.rt, "s", "agents_thread_send", { source: "thr_other1", text: "x" })).toContain(
    "nothing is passed",
  );
  expect(chain(f.rt, "s", "agents_route_forget", {})).toContain("nothing is passed");
  expect(chain(f.rt, "s", "agents_task_tell", { ref: "t_other1", text: "x" })).toContain(
    "other work",
  );
  expect(probeWakeRefusal(f.rt, "s", "agents_task_tell", { ref: run.ref, text: "x" })).toBeNull();
  // Read-only and answering stay open.
  expect(chain(f.rt, "s", "agents_tasks", {})).toBeNull();
  expect(chain(f.rt, "s", "agents_recall", { query: "x" })).toBeNull();
});

test("guard on: a wake whose work record is gone counts as a probe report (R5)", async () => {
  const f = await setup();
  f.rt.settings = { ...f.rt.settings, probeDeskGuard: true };
  startTurn(f.rt.store.require("s").agent.frontDesk, "wake:t_gone01:1");
  expect(chain(f.rt, "s", "agents_task_start", START)).toContain("no new work starts");
});

test("guard on: a scheduled run's wake and the user's next message start work as before", async () => {
  const f = await setup();
  f.rt.settings = { ...f.rt.settings, probeDeskGuard: true };
  const run = await probeRun(f, false);
  startTurn(f.rt.store.require("s").agent.frontDesk, `wake:${run.ref}:1`);
  expect(chain(f.rt, "s", "agents_task_start", START)).toBeNull();
  expect(chain(f.rt, "s", "agents_ask", { agent: "money", request: "750 cash" })).toBeNull();
  const e = (await f.rt.store.append("s", {
    kind: "user",
    text: "запиши 750 наличными",
    clientKey: newClientKey(),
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
  } as never)) as UserEntry;
  startTurn(f.rt.store.require("s").agent.frontDesk, e.id);
  expect(chain(f.rt, "s", "agents_task_start", START)).toBeNull();
});

test("guard off (default until AGT-355/356 apply): a probe run's wake behaves as in D-038", async () => {
  const f = await setup();
  expect(f.rt.settings.probeDeskGuard).toBe(false);
  const run = await probeRun(f, true);
  startTurn(f.rt.store.require("s").agent.frontDesk, `wake:${run.ref}:1`);
  expect(chain(f.rt, "s", "agents_task_start", START)).toBeNull();
  expect(chain(f.rt, "s", "agents_ask", { agent: "money", request: "750 cash" })).toBeNull();
});
