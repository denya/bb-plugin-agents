// AGT-295 §3.11: agent lines for a busy worker are held and go as one digest
// when its turn ends (the real thread-settled path), never into ended work.
import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import type { InboxLine, Task, UserEntry } from "./types.ts";
import { digestText, flushIdleInboxes, holdLine } from "./workerInbox.ts";

const line = (
  key: string,
  from: string,
  at: string,
  extra: Partial<InboxLine> = {},
): InboxLine => ({
  key,
  from,
  at,
  summary: `${from} ${key}`,
  text: `${from} ${key} body`,
  ...extra,
});

async function setup(rows: unknown[]) {
  const sends: { threadId: string; text: string }[] = [];
  const { rt, store } = await fakeRuntime({
    get: async ({ threadId }: { threadId: string }) => ({
      id: threadId,
      environmentId: "env_1",
      projectId: "proj_personal",
      status: "idle",
    }),
    send: async (a: { threadId: string; input: { text?: string }[] }) => {
      sends.push({ threadId: a.threadId, text: a.input[0]?.text ?? "" });
      return {};
    },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
    events: { list: async (a: { order?: string }) => (a.order === "desc" ? [] : rows) },
  });
  const task = {
    ref: "t_inb001",
    revision: 1,
    title: "Review",
    kind: "text",
    state: "running",
    threadId: "thr_w",
    environmentId: "env_1",
    provider: "claude-code",
    model: "claude-opus-5-5",
    modelLabel: "Opus 5.5",
    reasoning: "medium",
    where: { mode: "scratch" },
    sources: [],
    attachments: [],
    authorised: [],
    wake: false,
    brief: "Review.",
    eventCursor: 0,
    needsYou: null,
    result: null,
    createdAt: new Date().toISOString(),
  } as unknown as Task;
  store.require("s").tasks.tasks = [task];
  rt.roles.set("thr_w", { slug: "s", role: "worker", ref: task.ref });
  rt.limitDecideMs = 0;
  return { rt, store, task, sends };
}

const done = [
  { seq: 1, type: "turn/started", scope: { kind: "turn", turnId: "u1" }, data: {} },
  {
    seq: 2,
    type: "item/completed",
    scope: { kind: "turn", turnId: "u1" },
    data: { item: { type: "agentMessage", text: "STATUS: done\nAll checked." } },
  },
  {
    seq: 3,
    type: "turn/completed",
    scope: { kind: "turn", turnId: "u1" },
    data: { status: "completed" },
  },
];

test("the worker's turn ends (thread settled): its held lines go as one digest, the inbox empties", async () => {
  const { rt, task, sends } = await setup(done);
  holdLine(task, line("card:security>dev#AGT-295", "security", "2026-12-03T01:10:00.000Z"));
  holdLine(task, line("x_1:result", "pr", "2026-12-03T01:11:00.000Z"));
  rt.onThreadSettled({ id: "thr_w", status: "idle" } as never);
  await new Promise((r) => setTimeout(r, 50));
  await rt.store.run("s", async () => undefined);
  const toW = sends.filter((x) => x.threadId === "thr_w");
  expect(toW).toHaveLength(1);
  expect(toW[0]?.text).toContain("Since your last turn (2 items):");
  expect(task.inbox ?? []).toHaveLength(0);
});

test("a held line with the same key replaces the older one; the digest groups by sender and card", () => {
  const t = { inbox: [] } as unknown as Task;
  holdLine(t, line("card:sec>dev#AGT-295", "sec", "2026-12-03T01:10:00.000Z", { card: "AGT-295" }));
  holdLine(t, line("p1", "pr", "2026-12-03T01:11:00.000Z"));
  holdLine(t, line("card:sec>dev#AGT-295", "sec", "2026-12-03T01:12:00.000Z", { card: "AGT-295" }));
  holdLine(t, line("d1", "des", "2026-12-03T01:13:00.000Z"));
  holdLine(t, line("p2", "pr", "2026-12-03T01:14:00.000Z"));
  expect(t.inbox).toHaveLength(4);
  const text = digestText(t.inbox ?? [], (s) => s.toUpperCase());
  const order = text.split("\n").filter((l) => l.startsWith("- "));
  expect(order.map((l) => l.slice(2, 8))).toEqual(["«PR» ·", "«PR» ·", "«SEC» ", "«DES» "]);
  expect(text).toContain("«SEC» · AGT-295 · 01:12");
});

test("past 30 lines the oldest are dropped and the digest says so", () => {
  const t = { inbox: [] } as unknown as Task;
  for (let i = 0; i < 33; i++)
    holdLine(t, line(`k${i}`, "pr", `2026-12-03T01:${String(10 + i).padStart(2, "0")}:00.000Z`));
  expect(t.inbox).toHaveLength(30);
  expect(digestText(t.inbox ?? [], (s) => s, t.inboxDropped)).toContain(
    "(3 earlier lines dropped)",
  );
});

test("an ended routine run is not revived: held lines go to the front desk as real messages", async () => {
  const { rt, task, sends } = await setup([]);
  const got: UserEntry["sender"][] = [];
  rt.chatSend = (async (_slug: string, input: { sender: UserEntry["sender"] }) => {
    got.push(input.sender);
    return {};
  }) as never;
  Object.assign(task, { state: "done", routine: { id: "rt_x" } });
  holdLine(
    task,
    line("x_9:result", "pr", "2026-12-03T01:10:00.000Z", {
      fallback: {
        clientKey: "k",
        text: "PR's result",
        attachments: [],
        replyTo: null,
        sender: {
          kind: "agent",
          slug: "pr",
          exchange: { id: "x_9", asker: "s", depth: 1, chain: ["s", "pr"] },
        },
      },
    }),
  );
  await flushIdleInboxes(rt);
  expect(sends.filter((x) => x.threadId === "thr_w")).toHaveLength(0);
  expect(got).toHaveLength(1);
  expect(task.inbox ?? []).toHaveLength(0);
});
