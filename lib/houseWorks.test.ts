// AGT-611: one list of work across agents, by what its state says now.

import { beforeAll, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fakeRuntime } from "./fakes.ts";
import { type HouseAgent, houseWorks, statusWords, type WorkRow } from "./houseWorks.ts";
import { houseRead } from "./ops.ts";
import type { Choice, PublicEntry, Task } from "./types.ts";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const t = (ref: string, state: string, extra: Record<string, unknown> = {}) =>
  ({
    ref,
    title: `Work ${ref}`,
    state,
    revision: 1,
    createdAt: ago(60),
    ...extra,
  }) as unknown as Task;
const asks = (ref: string, needsYou: Record<string, unknown> = {}, extra = {}) =>
  t(ref, "needs_you", {
    needsYou: {
      type: "question",
      text: "Which **day**?",
      interactionId: null,
      since: ago(50),
      ...needsYou,
    },
    ...extra,
  });
const entry = (id: string, task: string, event: string, extra = {}) =>
  ({ kind: "task", id, ts: ago(50), task, event, ...extra }) as unknown as PublicEntry;
const card = (id: string, from: Choice["from"], extra: Partial<Choice> = {}) =>
  ({
    id,
    at: ago(40),
    question: "Go?",
    options: [],
    entryId: `m_${id}`,
    state: "open",
    from,
    ...extra,
  }) as Choice;
const agent = (slug: string, tasks: Task[], extra: Partial<HouseAgent> = {}): HouseAgent => ({
  slug,
  name: slug.toUpperCase(),
  archived: false,
  sandbox: false,
  tasks,
  entries: [],
  choices: [],
  slotsFull: false,
  activity: new Map(),
  ...extra,
});
const read = (...agents: HouseAgent[]) =>
  houseWorks(agents, NOW, { approvalMs: 120 * 60_000, stepsMs: 30 * 60_000 });
const lines = (rows: WorkRow[]) => rows.map((r) => [r.title, r.status, r.by?.word ?? null]);

test("a question that was read and not answered waits on you, in a store read again too", async () => {
  const { rt } = await fakeRuntime({});
  const task = asks("t_1");
  rt.store.require("s").tasks.tasks.push(task);
  const e = await rt.store.append("s", {
    kind: "task",
    task: "t_1",
    thread: null,
    event: "needs_you",
    title: task.title,
    model: "",
    text: "Which day?",
    needsType: "question",
  } as never);
  if (!e) throw new Error("no entry");
  // Everything in the chat is read.
  rt.store.require("s").agent.readCursor = e.id;
  await rt.store.saveTasks("s");
  await rt.store.saveAgent("s");
  await rt.store.loadAll();
  expect(rt.store.require("s").agent.readCursor).toBe(e.id);
  const [row] = (await houseRead(rt, NOW)).waits;
  expect(row).toMatchObject({
    chat: "s",
    entryId: e.id,
    ref: "t_1",
    text: "Which day?",
    status: "waits on you",
  });
});

test("a question leaves the list when it is answered, dismissed or closed", () => {
  const s = read(
    agent("a", [asks("t_1", { dismissedAt: ago(1) }), t("t_2", "running"), t("t_3", "closed")]),
  );
  expect(s.waits).toEqual([]);
  expect(s.running.map((r) => r.ref)).toEqual(["t_2"]);
});

test("one row per work: a card for its question is the same row, at the chat that shows it", () => {
  const s = read(
    agent("a", [
      asks("t_1", { atDesk: "b", askedOf: "b" }),
      asks("t_2", { askedOf: "b", askedOfName: "B" }),
    ]),
    agent("b", [], {
      choices: [
        card("c_1", { kind: "held", held: "q1", owner: "a", task: "t_1" }),
        card("c_2", { kind: "desk" }),
        card("c_3", { kind: "desk" }, { state: "dismissed" }),
      ],
    }),
  );
  expect(s.waits.map((r) => [r.key, r.slug, r.chat, r.entryId])).toEqual([
    ["a:t_1:1", "a", "b", "m_c_1"],
    ["b:c_2", "b", "b", "m_c_2"],
  ]);
  // A card with no entry yet: the chat opens, never on an entry of the other chat.
  const early = read(
    agent("a", [asks("t_1", { atDesk: "b" })], { entries: [entry("m_1", "t_1", "needs_you")] }),
    agent("b", [], {
      choices: [
        card("c_1", { kind: "held", held: "q1", owner: "a", task: "t_1" }, { entryId: "" }),
      ],
    }),
  );
  expect(early.waits.map((r) => [r.chat, r.entryId])).toEqual([["b", null]]);
  // Asked of another agent: it waits, and not on you.
  expect(lines(s.running)).toEqual([["Work t_2", "waits for B", null]]);
});

test("put off by you: it waits until then, and comes back by itself", () => {
  const until = ago(-90);
  const a = agent("a", [asks("t_1", { snoozedUntil: until })]);
  const s = read(a);
  expect(s.waits).toEqual([]);
  expect(s.running[0]).toMatchObject({
    status: "put off by you",
    by: { word: "until", at: until },
  });
  expect(houseWorks([a], NOW + 91 * 60_000, { approvalMs: 0, stepsMs: 0 }).waits).toHaveLength(1);
});

test("failed work shows for seven days, unless closed or a later run of its routine worked", () => {
  const day = 24 * 60;
  const routine = { id: "r_1" };
  const s = read(
    agent(
      "a",
      [
        t("t_1", "failed", { finishedAt: ago(30), result: { text: "\nNo access.\nMore" } }),
        t("t_2", "failed", { finishedAt: ago(8 * day) }),
        t("t_8", "failed", { finishedAt: null, startedAt: null }),
        t("t_3", "closed", { finishedAt: ago(30) }),
        t("t_4", "failed", { finishedAt: ago(2 * day), routine }),
        t("t_5", "done", { finishedAt: ago(day / 2), routine }),
        t("t_6", "stopped", { finishedAt: ago(40), stoppedFor: "approval" }),
        t("t_7", "stopped", { finishedAt: ago(40), stoppedFor: "approval", stoppedBy: "user" }),
      ],
      {
        entries: [
          entry("m_1", "t_1", "failed"),
          entry("m_6", "t_6", "stopped", { audience: "internal" }),
        ],
      },
    ),
  );
  expect(s.late.map((r) => [r.ref, r.status, r.text, r.entryId])).toEqual([
    ["t_1", "failed", "No access.", "m_1"],
    ["t_6", "stopped: an approval got no answer", null, null],
    ["t_8", "failed", null, null],
  ]);
  expect(s.routineRunsDone).toBe(1);
});

test("work past its own time, silent, unreadable or behind work that ended in vain is late", () => {
  const wait = (cause: string, until: string) => ({
    recovery: { phase: "waiting", cause, step: "park", since: ago(50), until },
  });
  const s = read(
    agent(
      "a",
      [
        t("t_1", "running", { startedAt: ago(55) }),
        t("t_2", "running", { startedAt: ago(55) }),
        t("t_3", "running", { startedAt: ago(55), computer: { place: "p" } }),
        t("t_4", "running", { startedAt: ago(55) }),
        t("t_5", "running", { startedAt: ago(54), ...wait("limit", ago(-30)) }),
        t("t_6", "running", { startedAt: ago(53), ...wait("limit", ago(11)) }),
        t("t_7", "running", {
          startedAt: ago(52),
          caseWait: { since: ago(10) },
          ...wait("case-step", ago(1)),
        }),
        t("t_8", "running", { startedAt: ago(51), unread: { since: ago(12) } }),
        t("t_9", "queued", { after: { ref: "x", title: "First", ended: "failed" } }),
      ],
      {
        activity: new Map([
          ["t_1", NOW - 60_000],
          ["t_2", NOW - 31 * 60_000],
          ["t_3", NOW - 31 * 60_000],
        ]),
      },
    ),
  );
  expect(new Set(lines(s.late).map((l) => l.join("|")))).toEqual(
    new Set([
      "Work t_2|no activity|since",
      "Work t_6|waits for the model limit to reset|due",
      "Work t_8|its thread cannot be read|since",
      "Work t_9|waits for «First», which ended without a result|",
    ]),
  );
  // t_4: nothing is known of its activity, so nothing is claimed.
  expect(lines(s.running)).toEqual([
    ["Work t_1", "working", null],
    ["Work t_3", "working", null],
    ["Work t_4", "working", null],
    ["Work t_5", "waits for the model limit to reset", "until"],
    ["Work t_7", "waits for its steps to be confirmed", "until"],
  ]);
  expect(s.running[0]?.at).toBe(ago(1));
});

test("queued work says what it waits for", () => {
  const route = {
    threadId: "thr_u",
    title: "Mine",
    held: false,
    queuedMessageId: "q",
    requestSeq: null,
  };
  const s = read(
    agent(
      "a",
      [
        t("t_1", "queued"),
        t("t_2", "queued", { after: { ref: "x", title: "First" } }),
        t("t_3", "queued", { route }),
      ],
      {
        slotsFull: true,
      },
    ),
    agent("b", [t("t_4", "queued"), t("t_5", "starting")]),
  );
  expect(s.running.map((r) => r.status)).toEqual([
    "waits for a free slot",
    "waits for «First»",
    "waits for «Mine» to finish its turn",
    "waits to start",
    "starting",
  ]);
  expect(s.running[2]).toMatchObject({ threadId: "thr_u", routed: true });
});

test("archived and test agents are left out, their cards too", () => {
  const tasks = [asks("t_1"), t("t_2", "failed", { finishedAt: ago(5) }), t("t_3", "running")];
  const choices = [card("c_1", { kind: "desk" })];
  const s = read(
    agent("a", tasks, { archived: true, choices }),
    agent("sandbox-x", tasks, { sandbox: true, choices }),
  );
  expect([s.waits, s.late, s.running, s.done]).toEqual([[], [], [], []]);
});

test("rows keep their key and place while work goes on", () => {
  const two = [
    t("t_1", "running", { startedAt: ago(20) }),
    t("t_2", "running", { startedAt: ago(20) }),
  ];
  const keys = (tasks: Task[], active: string) =>
    read(agent("a", tasks, { activity: new Map([[active, NOW]]) })).running.map((r) => r.key);
  expect(keys(two, "t_1")).toEqual(["a:t_1:1", "a:t_2:1"]);
  expect(keys([...two].reverse(), "t_2")).toEqual(["a:t_1:1", "a:t_2:1"]);
});

test("done in 24 hours: newest first; a result with no clear status says so", () => {
  const s = read(
    agent("a", [
      t("t_1", "done", { finishedAt: ago(90) }),
      t("t_2", "review", { finishedAt: ago(30) }),
      t("t_3", "done", { finishedAt: ago(25 * 60) }),
    ]),
  );
  expect(lines(s.done)).toEqual([
    ["Work t_2", "finished without a clear result", null],
    ["Work t_1", "done", null],
  ]);
});

test("the words of a row carry the time in the reader's clock", () => {
  const at = new Date(2026, 11, 22, 14, 30).toISOString();
  const now = new Date(2026, 11, 22, 12, 0).getTime();
  const words = (iso: string) =>
    statusWords({ status: "waits for X", by: { word: "until", at: iso } }, now);
  expect(words(at)).toMatch(/^waits for X until (14:30|2:30.PM)$/);
  expect(words(new Date(2026, 11, 23, 9, 0).toISOString())).toMatch(/^waits for X until 23 Dec/);
  expect(statusWords({ status: "working", by: null }, now)).toBe("working");
});

// The SDK's Icon looks React and the icon up on the host runtime: a bare svg here.
beforeAll(() => {
  (globalThis as { __bbPluginRuntime?: unknown }).__bbPluginRuntime = {
    react: React,
    pluginSdkApp: { experimental_Icon: () => React.createElement("svg") },
  };
});

test("the list: sections in order, done folded, the rule named, one tap per row, a filter with counts", async () => {
  const { WorkList } = await import("../ui/WorkList.tsx");
  const data = read(
    agent("a", [
      asks("t_1"),
      t("t_2", "failed", { finishedAt: ago(5) }),
      t("t_3", "running"),
      t("t_4", "done", { finishedAt: ago(5) }),
    ]),
  );
  const h = renderToStaticMarkup(
    React.createElement(WorkList, { data, now: NOW, onOpen: () => undefined }),
  );
  expect([...h.matchAll(/data-work-section="(\w+)"/g)].map((m) => m[1])).toEqual([
    "waits",
    "late",
    "running",
    "done",
  ]);
  expect(h).toContain("Work t_1");
  expect(h).toContain("last 7 days");
  expect(h).not.toContain("Work t_4");
  expect(h.match(/data-work-row/g)).toHaveLength(3);
  expect(h.match(/aria-pressed/g)).toHaveLength(4);
  expect(
    renderToStaticMarkup(
      React.createElement(WorkList, { data: read(), now: NOW, onOpen: () => undefined }),
    ),
  ).toBe("");
});

test("the last activity is read from the thread, at most once in 30 s", async () => {
  let reads = 0;
  const { rt } = await fakeRuntime({
    get: async () => ({ status: "active", archivedAt: null, deletedAt: null }),
    events: {
      list: async () => {
        reads++;
        return [{ seq: 1, type: "item/completed", data: {}, createdAt: Date.now() - 31 * 60_000 }];
      },
    },
  });
  rt.store
    .require("s")
    .tasks.tasks.push(t("t_1", "running", { threadId: "thr_1" }), t("t_2", "running"));
  expect((await houseRead(rt)).late.map((r) => [r.ref, r.status])).toEqual([
    ["t_1", "no activity"],
  ]);
  await houseRead(rt);
  expect(reads).toBe(1);
});

test("a thread that cannot be read is never called silent", async () => {
  const { rt } = await fakeRuntime({
    get: async () => ({ status: "active", archivedAt: null, deletedAt: null }),
    events: {
      list: async () => {
        throw new Error("413");
      },
    },
  });
  rt.store.require("s").tasks.tasks.push(t("t_1", "running", { threadId: "thr_1" }));
  const s = await houseRead(rt);
  expect(s.late).toEqual([]);
  expect(s.running.map((r) => r.status)).toEqual(["working"]);
});
