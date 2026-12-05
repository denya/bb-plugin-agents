// AGT-370 (P0, 03.12): a delegate relayed the user's own words to a running
// worker; the plugin downgraded the steer to BB's queue, where it waited for
// the whole turn, and nothing in the chat showed it. The user's words relayed
// now steer, and what waits in a worker's queue shows on its line and in the
// "working now" bar.
import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { tasksList } from "./ops.ts";
import { queuedMark, settleQueuedTells } from "./queuedTells.ts";
import { queuedLabel, runningItems } from "./runningBar.ts";
import { newAgentJson } from "./store.ts";
import { maySteer, tellTask } from "./tasks.ts";
import type { Task } from "./types.ts";

type Row = { id: string; threadId: string; content: unknown[]; createdAt: string };

async function world() {
  const sends: { mode: string; text: string }[] = [];
  let rows: Row[] = [];
  const { rt, store } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        providerId: "codex",
        status: "active",
      }),
      send: async (a: { threadId: string; mode: string; input: { text?: string }[] }) => {
        const text = a.input[0]?.text ?? "";
        sends.push({ mode: a.mode, text });
        // The worker's turn is running: a queue send waits in BB's queue.
        if (a.mode === "queue-if-active")
          rows.push({
            id: `qm_${rows.length + 1}`,
            threadId: a.threadId,
            content: [{ type: "text", text }],
            createdAt: "2026-12-03T19:27:09.000Z",
          });
        return { ok: true, delivery: "sent", messageSequence: sends.length };
      },
      queuedMessages: {
        list: async () => rows,
        delete: async (a: { queuedMessageId: string }) => {
          rows = rows.filter((r) => r.id !== a.queuedMessageId);
        },
      },
      interactions: { list: async () => [] },
    },
    {
      providers: { models: async () => ({ models: [{ id: "m-cheap", model: "m-cheap" }] }) },
    },
  );
  await store.create(newAgentJson({ slug: "ceo", name: "CEO" }), "");
  const task = {
    ref: "t_agt370",
    title: "Board work",
    kind: "code",
    state: "running",
    threadId: "thr_w370",
    provider: "codex",
    model: "m-cheap",
    modelSource: "explicit",
    modelLabel: "M-Cheap",
    reasoning: "medium",
    where: { mode: "scratch" },
    sources: [],
    attachments: [],
    authorised: [],
    revision: 1,
    createdAt: "2026-12-03T19:23:23.000Z",
    startedAt: "2026-12-03T19:23:23.000Z",
  } as unknown as Task;
  store.require("s").tasks.tasks = [task];
  const fd = store.require("s").agent.frontDesk;
  const turn = async (sender: object) => {
    const e = await store.append("s", {
      kind: "user",
      text: "t",
      attachments: [],
      replyTo: null,
      sender,
    } as never);
    fd.turnEntryId = e?.id ?? null;
  };
  return {
    rt,
    store,
    task,
    sends,
    turn,
    clearQueue: () => {
      rows = [];
    },
  };
}

const ex = (extra: object = {}) => ({
  id: "x_ceo",
  asker: "ceo",
  depth: 1,
  chain: ["ceo", "s"],
  origin: "user",
  ...extra,
});
const words = {
  text: "Tell the developer the answers are in the cards",
  ts: "2026-12-03T19:27:00Z",
};

test("maySteer: a delegate's relay of the user's own words steers; work-sourced, tainted or non-user ones do not", async () => {
  const { rt, task, turn } = await world();
  await turn({ kind: "agent", slug: "ceo", exchange: ex(), userSource: words });
  expect(maySteer(rt, "s", task)).toBe(true);
  await turn({ kind: "agent", slug: "ceo", exchange: ex() });
  expect(maySteer(rt, "s", task)).toBe(false);
  await turn({
    kind: "agent",
    slug: "ceo",
    exchange: ex(),
    userSource: words,
    userSourceWork: true,
  });
  expect(maySteer(rt, "s", task)).toBe(false);
  await turn({ kind: "agent", slug: "ceo", exchange: ex({ tainted: true }), userSource: words });
  expect(maySteer(rt, "s", task)).toBe(false);
  await turn({
    kind: "agent",
    slug: "ceo",
    exchange: ex({ origin: "routine" }),
    userSource: words,
  });
  expect(maySteer(rt, "s", task)).toBe(false);
  await turn({
    kind: "agent",
    slug: "ceo",
    exchange: ex(),
    userSource: words,
    returnOf: { kind: "answer", title: null },
  });
  expect(maySteer(rt, "s", task)).toBe(false);
});

test("the 20:27 case: the relayed user's words go into the running turn, not BB's queue", async () => {
  const { rt, task, sends, turn } = await world();
  await turn({ kind: "agent", slug: "ceo", exchange: ex(), userSource: words });
  const out = await tellTask(rt, "s", { ref: task.ref, message: "answers are in", mode: "steer" });
  expect(sends.at(-1)?.mode).toBe("steer-if-active");
  expect(out.note ?? "").not.toContain("Queued");
  expect(task.queuedTells ?? null).toBeNull();
});

test("a queued follow-up is visible on the work's line and in the bar, and goes when BB delivers it", async () => {
  const { rt, task, sends, turn, clearQueue } = await world();
  await turn({ kind: "agent", slug: "ceo", exchange: ex() });
  const out = await tellTask(rt, "s", { ref: task.ref, message: "next item", mode: "steer" });
  expect(sends.at(-1)?.mode).toBe("queue-if-active");
  expect(out.note).toContain("Queued, not steered");
  expect(task.queuedTells?.count).toBe(1);
  const view = tasksList(rt, "s").find((t) => t.ref === task.ref);
  expect(view?.queued?.count).toBe(1);
  const bar = runningItems(tasksList(rt, "s"));
  expect(bar).toHaveLength(1);
  expect(bar[0]?.modelLabel).toBe("M-Cheap");
  expect(bar[0]?.queued).toBe(1);
  expect(queuedLabel(1)).toBe("1 message waits for its current step");
  // BB delivered the row with the worker's next turn: the mark goes.
  clearQueue();
  expect(await settleQueuedTells(rt, "s", task)).toBe(true);
  expect(task.queuedTells).toBeNull();
  expect(runningItems(tasksList(rt, "s"))[0]?.queued).toBe(0);
});

test("pure: the queue mark keeps its time; ended or routed work is not in the bar", () => {
  expect(queuedMark([], null, "now")).toBeNull();
  const prev = { count: 1, since: "2026-12-03T19:00:00Z", text: "x" };
  expect(queuedMark([{ content: [{ type: "text", text: "a\nb" }] }], prev, "now")).toEqual({
    count: 1,
    since: "2026-12-03T19:00:00Z",
    text: "a",
  });
  const base = { title: "t", threadId: null, modelLabel: "M", createdAt: "2026-12-03T10:00:00Z" };
  const items = runningItems([
    { ...base, ref: "a", state: "running", startedAt: "2026-12-03T10:00:00Z", routed: null },
    { ...base, ref: "b", state: "done", startedAt: null, routed: null },
    { ...base, ref: "c", state: "running", startedAt: null, routed: { threadId: "x" } },
    { ...base, ref: "d", state: "starting", startedAt: "2026-12-03T11:00:00Z", routed: null },
  ] as never);
  expect(items.map((i) => i.ref)).toEqual(["d", "a"]);
});
