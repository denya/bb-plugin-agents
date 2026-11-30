// docs/THREAD-ASK.md: an agent's own question to a thread, subthread
// inheritance and peeks, on a fake SDK.

import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ASK_LIMITS,
  type AskCount,
  agePendingAsk,
  askLimitProblem,
  decideAsk,
  isYes,
  markTainted,
  threadAsk,
  threadTextRefusal,
} from "./ask.ts";
import {
  inheritedBelow,
  isTrusted,
  onThreadCreated,
  onThreadGone,
  reconcileBindings,
  setThread,
  setTrusted,
} from "./bindings.ts";
import { fakeRuntime } from "./fakes.ts";
import { sessionCache } from "./find.ts";
import { capItems, peek, sessionLineItem, threadItems } from "./peek.ts";
import { dropTitleCache, threadSend, trackRoute } from "./route.ts";
import { newAgentJson } from "./store.ts";
import type { Task, UserEntry } from "./types.ts";

const T = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  projectId: "proj_personal",
  title: `Архитекторы ${id}`,
  titleFallback: null,
  visibility: "visible",
  originPluginId: null,
  archivedAt: null as number | null,
  deletedAt: null,
  parentThreadId: null as string | null,
  status: "idle",
  updatedAt: 1,
  createdAt: Date.now(),
  ...extra,
});

interface Row {
  seq: number;
  type: string;
  scope: { kind: string; turnId?: string };
  data: Record<string, unknown>;
}

async function setup(threads: ReturnType<typeof T>[]) {
  const byId = new Map(threads.map((t) => [t.id, t]));
  const rows: Row[] = [];
  const sent: string[] = [];
  const { rt } = await fakeRuntime({
    get: async ({ threadId }: { threadId: string }) => {
      const t = byId.get(threadId);
      if (!t) throw new Error("404");
      return t;
    },
    list: async (a: { threadIds?: string[]; hasParent?: boolean; offset?: number }) => {
      if (a.offset) return [];
      const all = [...byId.values()].filter((t) => !t.archivedAt);
      if (a.threadIds) return all.filter((t) => a.threadIds?.includes(t.id));
      if (a.hasParent) return all.filter((t) => t.parentThreadId);
      return all;
    },
    search: async () => ({ active: { results: [] }, archived: { results: [] } }),
    send: async (a: { input: Array<{ text?: string }> }) => {
      const text = a.input[0]?.text ?? "";
      sent.push(text);
      const seq = rows.length + 1;
      rows.push({
        seq,
        type: "client/turn/requested",
        scope: { kind: "thread" },
        data: {
          originPluginId: "agents",
          requestId: `creq_${sent.length}`,
          target: { kind: "new-turn" },
          input: [{ type: "text", text: `[bb message from thread:thr_fd]\n\n${text}` }],
        },
      });
      return { delivery: "sent", messageSequence: seq };
    },
    events: {
      list: async (a: { afterSeq?: string; order?: string; limit?: string }) => {
        // As BB: at most 100 events a page (found in the live check).
        if (Number(a.limit ?? 100) > 100)
          throw new Error("HTTP 400: Thread event limit cannot exceed 100");
        if (a.order === "desc") return [...rows].reverse().slice(0, Number(a.limit ?? 100));
        return rows.filter((r) => r.seq > Number(a.afterSeq ?? 0));
      },
    },
    interactions: { list: async () => [] },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
  });
  await rt.store.create(newAgentJson({ slug: "o", name: "O" }), "");
  let n = 0;
  const say = async (text: string) => {
    n += 1;
    const e = (await rt.store.append("s", {
      kind: "user",
      text,
      clientKey: `ck_${String(n).padStart(16, "a")}`,
      sender: { kind: "user" },
      replyTo: null,
      attachments: [],
      delivery: "sent",
      queuedMessageId: null,
      messageSequence: n,
      intentSeq: 0,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
    })) as UserEntry;
    agePendingAsk(rt, "s", e);
    rt.store.require("s").agent.frontDesk.turnEntryId = e.id;
    return e;
  };
  const answer = (text: string) => {
    const s = rows.length;
    rows.push(
      { seq: s + 1, type: "turn/started", scope: { kind: "turn", turnId: "turn_a" }, data: {} },
      {
        seq: s + 2,
        type: "item/completed",
        scope: { kind: "turn", turnId: "turn_a" },
        data: { item: { type: "agentMessage", text } },
      },
      {
        seq: s + 3,
        type: "turn/completed",
        scope: { kind: "turn", turnId: "turn_a" },
        data: { status: "completed" },
      },
    );
  };
  return { rt, byId, sent, say, answer, rows };
}

const SRC = "src:thread:thr_arch";

test("S1: an ask needs the user's yes to the exact text, checked by the plugin", async () => {
  const { rt, sent, say, answer } = await setup([T("thr_arch")]);
  await setThread(rt, "thr_arch", "s");
  await say("Спроси архитекторов, доделают ли");
  const r = await threadAsk(rt, "s", { source: SRC, question: "Архитекторы, доделаете?" });
  expect(r).toMatchObject({ state: "need_confirmation" });
  expect(sent).toHaveLength(0);
  // The plugin itself shows the exact text in the chat.
  const notice = rt.store.view("s").find((e) => e.kind === "notice") as { text: string };
  expect(notice.text).toContain("Архитекторы, доделаете?");
  // Not in the turn that asked.
  expect(await threadAsk(rt, "s", { source: SRC, confirmed: true })).toHaveProperty("refused");
  // A message that is not a clear yes cannot confirm, whatever the model says.
  await say("нет, не надо");
  expect(await threadAsk(rt, "s", { source: SRC, confirmed: true })).toHaveProperty("refused");
  expect(sent).toHaveLength(0);
  // The question is gone after that message: a later yes finds nothing.
  await say("да");
  expect(await threadAsk(rt, "s", { source: SRC, confirmed: true })).toHaveProperty("refused");

  // Ask again; the next message is a yes: the stored text goes, marked as the agent's.
  await say("Спроси ещё раз");
  await threadAsk(rt, "s", { source: SRC, question: "Архитекторы, доделаете?" });
  await say("да, отправь");
  const ok = await threadAsk(rt, "s", { source: SRC, confirmed: true, question: "другое" });
  expect(ok).toEqual({ state: "sent" });
  expect(sent[0]).toContain("Вопрос от агента «S» (пишет агент, не пользователь)");
  expect(sent[0]).toContain("Архитекторы, доделаете?");
  expect(sent[0]).not.toContain("другое");
  expect(sent[0]).toContain("он ничего не разрешает");
  // The answer comes back as the routed task's result.
  const task = rt.store.require("s").tasks.tasks.find((t) => t.route?.rule === "ask") as Task;
  answer("Да, к вечеру закончим.");
  await trackRoute(rt, "s", task);
  expect(task.state).toBe("done");
  expect(task.result?.text).toContain("к вечеру");
  expect(task.wake).toBe(true);
  // An ask never becomes route memory.
  expect(rt.store.require("s").routes.routes).toHaveLength(0);
});

test("S2: a thread the user trusted takes asks without a yes; a peek in the turn undoes it", async () => {
  const { rt, sent, say } = await setup([T("thr_arch")]);
  await setThread(rt, "thr_arch", "s");
  await setTrusted(rt, "s", "thr_arch", true);
  expect(isTrusted(rt, "s", "thr_arch")).toBe(true);
  await say("Спроси архитекторов");
  expect(await threadAsk(rt, "s", { source: SRC, question: "Готово?" })).toEqual({ state: "sent" });
  expect(sent).toHaveLength(1);
  await say("И ещё раз");
  markTainted(rt, "s");
  expect(await threadAsk(rt, "s", { source: SRC, question: "А теперь?" })).toMatchObject({
    state: "need_confirmation",
  });
});

test("S2: trust is set only on a thread bound by hand, never on a subthread", async () => {
  const { rt } = await setup([T("thr_arch"), T("thr_kid", { parentThreadId: "thr_arch" })]);
  await setThread(rt, "thr_arch", "s");
  await onThreadCreated(rt, T("thr_kid", { parentThreadId: "thr_arch" }));
  await expect(setTrusted(rt, "s", "thr_kid", true)).rejects.toThrow();
  await expect(setTrusted(rt, "o", "thr_arch", true)).rejects.toThrow();
  await setTrusted(rt, "s", "thr_arch", true);
  expect(isTrusted(rt, "s", "thr_kid")).toBe(true);
  // Moving the root to another agent clears the trust for all of them.
  await setThread(rt, "thr_arch", "o");
  expect(isTrusted(rt, "o", "thr_kid")).toBe(false);
  expect(rt.store.bindings.threads.thr_kid?.agent).toBe("o");
});

test("S4: wakes, other agents' threads and limits refuse", async () => {
  const { rt, say } = await setup([T("thr_arch"), T("thr_other")]);
  await setThread(rt, "thr_other", "o");
  await say("Спроси");
  expect(
    await threadAsk(rt, "s", { source: "src:thread:thr_other", question: "Готово?" }),
  ).toMatchObject({ refused: expect.stringContaining("O") });
  // A wake has no user message.
  rt.store.require("s").agent.frontDesk.turnEntryId = "wake:t_aaaaaa:1";
  expect(await threadAsk(rt, "s", { source: SRC, question: "Готово?" })).toHaveProperty("refused");
  // Plugin threads (the front desk) are never targets.
  await say("Спроси");
  expect(await threadAsk(rt, "s", { source: "src:thread:thr_fd", question: "x" })).toHaveProperty(
    "refused",
  );
});

test("decideAsk: confirm needs the same thread; trusted and tainted", () => {
  const base = {
    turn: { entryId: "e_000005", text: "да" },
    threadId: "thr_a",
    whyNot: null,
    boundTo: "s",
    boundToName: "S",
    me: "s",
    trusted: false,
    tainted: false,
    question: "Готово?",
    confirmed: false,
    pending: null,
    limit: null,
    now: Date.now(),
  };
  expect(decideAsk(base)).toMatchObject({ confirm: true });
  expect(decideAsk({ ...base, trusted: true })).toMatchObject({ send: true });
  expect(decideAsk({ ...base, trusted: true, tainted: true })).toMatchObject({ confirm: true });
  const pending = {
    threadId: "thr_b",
    title: "B",
    question: "Q",
    askedEntryId: "e_000004",
    answerEntryId: "e_000005",
    at: new Date().toISOString(),
    wake: true,
  };
  expect(decideAsk({ ...base, confirmed: true, pending })).toHaveProperty("refused");
  expect(
    decideAsk({ ...base, confirmed: true, pending: { ...pending, threadId: "thr_a" } }),
  ).toMatchObject({ send: true, question: "Q" });
  expect(decideAsk({ ...base, question: "x".repeat(1001) })).toHaveProperty("refused");
  expect(decideAsk({ ...base, turn: null })).toHaveProperty("refused");
});

test("isYes: the whole message is a yes, nothing qualified", () => {
  for (const y of ["да", "Да, отправь", "ок", "yes", "send it", "vale", "давай!"])
    expect(isYes(y)).toBe(true);
  for (const n of [
    "нет",
    "не отправляй",
    "no",
    "да, но позже",
    "ок, подожди",
    "отправь в другой тред",
    "пиши по-другому",
    "можно позже",
    "ok but change it",
    "подумаю",
  ])
    expect(isYes(n)).toBe(false);
});

test("S7: limits per message, agent, thread and in all", () => {
  const now = Date.now();
  const at = new Date(now - 60_000).toISOString();
  const mk = (n: number, f: Partial<AskCount>): AskCount[] =>
    Array.from({ length: n }, () => ({
      slug: "s",
      threadId: "thr_a",
      turn: "e1",
      createdAt: at,
      ...f,
    }));
  const q = { slug: "s", threadId: "thr_z", turn: "e9" };
  expect(askLimitProblem([], q, now)).toBeNull();
  expect(askLimitProblem(mk(3, { turn: "e9" }), q, now)).toContain("per message");
  expect(askLimitProblem(mk(ASK_LIMITS.perAgentHour, {}), q, now)).toContain("this hour");
  expect(askLimitProblem(mk(4, { slug: "o", threadId: "thr_z" }), q, now)).toContain("That thread");
  const many = Array.from({ length: 60 }, (_, i) => ({
    slug: `a${i}`,
    threadId: `thr_${i}`,
    turn: null,
    createdAt: at,
  }));
  expect(askLimitProblem(many, q, now)).toContain("in all");
  // Old asks do not count.
  expect(
    askLimitProblem(mk(10, { createdAt: new Date(now - 2 * 3_600_000).toISOString() }), q, now),
  ).toBeNull();
});

test("Neon 2: a turn woken by a thread's answer cannot authorise or ask", async () => {
  const { rt, say } = await setup([T("thr_arch")]);
  await setThread(rt, "thr_arch", "s");
  await say("Спроси");
  rt.store.require("s").tasks.tasks.push({
    ref: "t_aaaaaa",
    route: { threadId: "thr_arch", rule: "ask" },
  } as unknown as Task);
  rt.store.require("s").agent.frontDesk.turnEntryId = "wake:t_aaaaaa:1";
  expect(threadTextRefusal(rt, "s", "agents_task_start", { authorised: ["send"] })).toBeTruthy();
  expect(threadTextRefusal(rt, "s", "agents_task_start", {})).toBeNull();
  expect(threadTextRefusal(rt, "s", "agents_ask", {})).toBeTruthy();
  expect(threadTextRefusal(rt, "s", "agents_remember", { target: "note" })).toBeTruthy();
  expect(threadTextRefusal(rt, "s", "agents_remember", { target: "working" })).toBeNull();
});

test("subthreads: inherited at any depth; a tombstone stops it; unbinding cascades", async () => {
  const { rt, byId } = await setup([
    T("thr_root"),
    T("thr_c1", { parentThreadId: "thr_root", visibility: "hidden" }),
    T("thr_c2", { parentThreadId: "thr_c1" }),
    T("thr_x"),
  ]);
  await setThread(rt, "thr_root", "s");
  expect(await onThreadCreated(rt, byId.get("thr_c1") as ReturnType<typeof T>)).toBe(true);
  expect(await onThreadCreated(rt, byId.get("thr_c2") as ReturnType<typeof T>)).toBe(true);
  expect(rt.store.bindings.threads.thr_c2).toMatchObject({
    agent: "s",
    by: "parent",
    via: "thr_root",
    parent: "thr_c1",
  });
  expect(inheritedBelow(rt, "thr_root").sort()).toEqual(["thr_c1", "thr_c2"]);
  // Hidden inherited rows survive reconcile.
  await reconcileBindings(rt);
  expect(rt.store.bindings.threads.thr_c1?.agent).toBe("s");
  // Binding the middle child by hand to another agent takes its subtree along.
  await setThread(rt, "thr_c2", null);
  expect(rt.store.bindings.threads.thr_c2).toMatchObject({ agent: null, by: "user" });
  const c3 = T("thr_c3", { parentThreadId: "thr_c2" });
  byId.set("thr_c3", c3);
  expect(await onThreadCreated(rt, c3)).toBe(false);
  // Unbinding the root drops every inherited row below it.
  await setThread(rt, "thr_root", null);
  expect(rt.store.bindings.threads.thr_c1).toBeUndefined();
  // Reconcile binds a missed child; archiving the root drops it at once.
  await setThread(rt, "thr_root", "s");
  await reconcileBindings(rt);
  expect(rt.store.bindings.threads.thr_c1?.agent).toBe("s");
  await onThreadGone(rt, "thr_root");
  expect(rt.store.bindings.threads.thr_c1).toBeUndefined();
});

test("peek: only threads bound to the agent; capped; marks the turn", async () => {
  const { rt, say, answer } = await setup([T("thr_arch"), T("thr_free")]);
  await setThread(rt, "thr_arch", "s");
  await say("Что там у архитекторов?");
  expect(await peek(rt, "s", { source: "src:thread:thr_free" })).toContain("refused");
  answer(`Готово. ${"x".repeat(2000)}`);
  const out = await peek(rt, "s", { source: SRC });
  expect(out).toContain("<agents-peek>");
  expect(out).toContain("Готово.");
  expect(out.length).toBeLessThan(4000);
  expect(threadTextRefusal(rt, "s", "agents_task_start", { authorised: ["x"] })).toBeTruthy();
  // No folders: no local session.
  expect(await peek(rt, "s", { source: "src:claude:0000aaaa-1111" })).toContain("refused");
});

test("peek helpers: thread items, session lines without tools, caps", () => {
  const items = threadItems([
    {
      seq: 1,
      type: "client/turn/requested",
      data: { input: [{ type: "text", text: "сделай" }] },
    },
    { seq: 2, type: "turn/started", scope: { kind: "turn", turnId: "a" }, data: {} },
    {
      seq: 3,
      type: "item/completed",
      scope: { kind: "turn", turnId: "a" },
      data: { item: { type: "agentMessage", text: "сделал" } },
    },
    {
      seq: 4,
      type: "turn/completed",
      scope: { kind: "turn", turnId: "a" },
      data: { status: "completed" },
    },
  ]);
  expect(items).toEqual([
    { who: "user", text: "сделай" },
    { who: "thread", text: "сделал" },
  ]);
  expect(
    sessionLineItem({ type: "assistant", message: { content: [{ type: "tool_use", input: {} }] } }),
  ).toBeNull();
  expect(
    sessionLineItem({
      type: "user",
      message: { content: [{ type: "tool_result", content: "secret" }] },
    }),
  ).toBeNull();
  expect(
    sessionLineItem({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } }),
  ).toEqual({
    who: "assistant",
    text: "hi",
  });
  expect(
    sessionLineItem({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "ok" }],
      },
    }),
  ).toEqual({ who: "assistant", text: "ok" });
  expect(
    sessionLineItem({
      type: "response_item",
      payload: { type: "function_call_output", output: "x" },
    }),
  ).toBeNull();
  const capped = capItems(
    Array.from({ length: 20 }, (_, i) => ({
      who: "user" as const,
      text: `${i} ${"я".repeat(900)}`,
    })),
    6,
  );
  expect(capped.length).toBeLessThanOrEqual(6);
  expect(capped.map((c) => c.text).join("").length).toBeLessThanOrEqual(3000);
  expect(capped.at(-1)?.text.startsWith("19")).toBe(true);
});

test("verbatim routing ignores inherited subthreads: a bound root still goes directly", async () => {
  const { rt, byId, sent, say } = await setup([
    T("thr_root", { title: "Продажа бара" }),
    T("thr_kid", { title: "Продажа бара: документы", parentThreadId: "thr_root" }),
  ]);
  dropTitleCache();
  await setThread(rt, "thr_root", "s");
  await onThreadCreated(rt, byId.get("thr_kid") as ReturnType<typeof T>);
  expect(rt.store.bindings.threads.thr_kid?.by).toBe("parent");
  await say("Пришли новые документы по бару");
  const r = await threadSend(rt, "s", { source: "src:thread:thr_root", key: "бар" });
  expect(r).toMatchObject({ state: "sent" });
  expect(sent).toHaveLength(1);
  dropTitleCache(); // the cache is module-wide: leave none for other files
});

test("peek: a local session needs a bound folder that holds its cwd", async () => {
  const { rt, say } = await setup([]);
  await say("Что в сессии?");
  const mine = await mkdtemp(join(tmpdir(), "peek-mine-"));
  const other = await mkdtemp(join(tmpdir(), "peek-other-"));
  const handle = "src:claude:0000aaaa-1111-2222-3333-444455556666";
  sessionCache.set(handle, {
    provider: "claude",
    id: "0000aaaa-1111-2222-3333-444455556666",
    title: "t",
    cwd: other,
    branch: null,
    updatedAt: new Date().toISOString(),
    path: join(other, "x.jsonl"),
    note: "",
  });
  expect(await peek(rt, "s", { source: handle })).toContain("no bound folders");
  rt.store.require("s").agent.bindings = [{ path: mine, note: "" }];
  expect(await peek(rt, "s", { source: handle })).toContain("outside your bound folders");
  // In the folder, but the transcript is not under Claude Code's own folder.
  const row = sessionCache.get(handle);
  if (row) row.cwd = mine;
  expect(await peek(rt, "s", { source: handle })).toContain("outside your bound folders");
  // A handle that agents_find did not return, or a bad id, is refused.
  expect(await peek(rt, "s", { source: "src:claude:../../etc" })).toContain("refused");
  expect(await peek(rt, "s", { source: "src:codex:0000bbbb-1111" })).toContain("agents_find");
});
