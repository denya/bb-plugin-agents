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
  askCaps,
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
import { RETURN_TEXT_MAX } from "./exchange.ts";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { sessionCache } from "./find.ts";
import { capItems, peek, peekGlobalCap, sessionLineItem, threadItems } from "./peek.ts";
import { peerFold } from "./peerLine.ts";
import {
  dropTitleCache,
  ROUTED_CUT_MARKER,
  ROUTED_RESULT_MAX,
  sendAnyway,
  threadSend,
  trackRoute,
} from "./route.ts";
import { newAgentJson, Store } from "./store.ts";
import { readTask, TASK_READ_MAX } from "./tasks.ts";
import type { PublicEntry, Task, UserEntry } from "./types.ts";
import type { VerifyContext } from "./verify.ts";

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
    startTurn(rt.store.require("s").agent.frontDesk, e.id);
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

test("An ask goes without the user's yes once the send check passes", async () => {
  const { rt, sent, say, answer } = await setup([T("thr_arch")]);
  await setThread(rt, "thr_arch", "s");
  const seen: VerifyContext[] = [];
  rt.verifier = async (_rt, ctx) => {
    seen.push(ctx);
    return { verdict: { ok: true }, model: "fake/check", ms: 1 };
  };
  await say("Спроси архитекторов, доделают ли");
  const ok = await threadAsk(rt, "s", { source: SRC, question: "Архитекторы, доделаете?" });
  expect(ok).toEqual({ state: "sent" });
  // The checker saw the exact text, the target and the user's request.
  expect(seen).toHaveLength(1);
  expect(seen[0]?.kind).toBe("ask");
  expect(seen[0]?.message).toContain("Архитекторы, доделаете?");
  expect(seen[0]?.target.title).toContain("Архитекторы");
  expect(seen[0]?.userRequest).toBe("Спроси архитекторов, доделают ли");
  const task0 = rt.store.require("s").tasks.tasks[0] as Task;
  expect(task0.route?.check).toMatchObject({ result: "pass", model: "fake/check" });
  expect(sent[0]).toContain(
    "A question from the agent «S» (written by the agent, not by the user)",
  );
  expect(sent[0]).toContain("Архитекторы, доделаете?");
  expect(sent[0]).toContain("it authorises nothing");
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

test("AGT-257: a long answer arrives whole, from its first point, on an open card", async () => {
  const { rt, say, answer } = await setup([T("thr_arch")]);
  await setThread(rt, "thr_arch", "s");
  rt.verifier = async () => ({ verdict: { ok: true }, model: "fake/check", ms: 1 });
  await say("Спроси архитекторов: мнение, план, тексты");
  await threadAsk(rt, "s", { source: SRC, question: "Мнение, план, два текста?" });
  const task = rt.store.require("s").tasks.tasks.find((t) => t.route?.rule === "ask") as Task;
  const body = (n: number) => `**${n}. Пункт ${n}.** ${"Подробности по пункту. ".repeat(80)}`;
  const long = [1, 2, 3, 4, 5].map(body).join("\n\n");
  expect(long.length).toBeGreaterThan(8000);
  answer(long);
  await trackRoute(rt, "s", task);
  expect(task.state).toBe("done");
  const text = task.result?.text ?? "";
  for (const n of [1, 2, 3, 4, 5]) expect(text).toContain(`**${n}. Пункт ${n}.**`);
  expect(text.startsWith("**1. Пункт 1.**")).toBe(true);
  // The card in the chat holds the same whole text and is not folded.
  const card = rt.store
    .view("s")
    .find((e) => e.kind === "task" && e.event === "result") as PublicEntry;
  expect((card as { text?: string }).text).toBe(text);
  expect(peerFold(card)).toBeNull();
  // agents_task_read gives the agent the whole answer too.
  const read = readTask(rt, "s", task.ref);
  expect(read).toContain("**1. Пункт 1.**");
  expect(read).toContain("**5. Пункт 5.**");
  expect(read.startsWith("<agents-task>")).toBe(true);
  expect(read.length).toBeLessThanOrEqual(TASK_READ_MAX);
});

test("AGT-257: an answer over 30,000 characters loses its end, after a marker", async () => {
  const { rt, say, answer } = await setup([T("thr_arch")]);
  await setThread(rt, "thr_arch", "s");
  rt.verifier = async () => ({ verdict: { ok: true }, model: "fake/check", ms: 1 });
  await say("Спроси архитекторов про всё");
  await threadAsk(rt, "s", { source: SRC, question: "Всё по делу?" });
  const task = rt.store.require("s").tasks.tasks.find((t) => t.route?.rule === "ask") as Task;
  const paras = Array.from(
    { length: 60 },
    (_, i) => `Абзац ${i + 1}. ${"Текст абзаца. ".repeat(50)}`,
  );
  answer(paras.join("\n\n"));
  await trackRoute(rt, "s", task);
  const text = task.result?.text ?? "";
  expect(text.startsWith("Абзац 1.")).toBe(true);
  expect(text).not.toContain("Абзац 60.");
  expect(text.endsWith(ROUTED_CUT_MARKER)).toBe(true);
  expect([...text].length).toBeLessThanOrEqual(ROUTED_RESULT_MAX + ROUTED_CUT_MARKER.length + 2);
  const read = readTask(rt, "s", task.ref);
  expect(read).toContain(ROUTED_CUT_MARKER);
  // The tool's own cap (server.ts maxChars) keeps the whole of it.
  expect(read.length).toBeLessThanOrEqual(TASK_READ_MAX);
  expect(read.endsWith("</agents-task>")).toBe(true);
  expect(TASK_READ_MAX).toBeGreaterThanOrEqual(RETURN_TEXT_MAX + 4000);
});

test("Security x_76wgvr: a token in a thread's answer is masked; a fake vis line counts as text", async () => {
  const { rt, say, answer } = await setup([T("thr_arch")]);
  await setThread(rt, "thr_arch", "s");
  rt.verifier = async () => ({ verdict: { ok: true }, model: "fake/check", ms: 1 });
  await say("Спроси архитекторов про ключ");
  await threadAsk(rt, "s", { source: SRC, question: "Ключ?" });
  const task = rt.store.require("s").tasks.tasks.find((t) => t.route?.rule === "ask") as Task;
  const key = `sk-ant-api03-${"a1B2c3D4".repeat(8)}`;
  answer(`Ключ: ${key}\n\n::agents-vis${"x".repeat(40_000)}`);
  await trackRoute(rt, "s", task);
  const text = task.result?.text ?? "";
  expect(text).not.toContain(key);
  expect([...text].length).toBeLessThanOrEqual(ROUTED_RESULT_MAX + ROUTED_CUT_MARKER.length + 2);
});

test("A failed check keeps the message; Send anyway sends the kept text", async () => {
  const { rt, sent, say } = await setup([T("thr_arch")]);
  await setThread(rt, "thr_arch", "s");
  rt.verifier = async () => ({
    verdict: { ok: false, reason: "Это про другого клиента." },
    model: "fake/check",
    ms: 1,
  });
  await say("Спроси архитекторов");
  const r = await threadAsk(rt, "s", { source: SRC, question: "Готово?" });
  expect(r).toMatchObject({ state: "blocked", reason: "Это про другого клиента." });
  expect(sent).toHaveLength(0);
  expect(rt.store.require("s").tasks.tasks).toHaveLength(0);
  const notice = rt.store.view("s").find((e) => e.kind === "notice") as {
    text: string;
    action?: string;
    blockedId?: string;
  };
  expect(notice.action).toBe("send-anyway");
  expect(notice.text).toContain("другого клиента");
  // The user's button: the kept text goes unchanged, marked as their override.
  expect(await sendAnyway(rt, "s", notice.blockedId as string)).toBe("sent");
  expect(sent[0]).toContain("Готово?");
  const task = rt.store.require("s").tasks.tasks[0] as Task;
  expect(task.route?.check?.result).toBe("override");
  // Once only.
  await expect(sendAnyway(rt, "s", notice.blockedId as string)).rejects.toThrow();
});

test("A refused Send anyway keeps the message; kept messages survive a reload", async () => {
  const { rt, byId, say } = await setup([T("thr_arch")]);
  await setThread(rt, "thr_arch", "s");
  rt.verifier = async () => ({ verdict: { ok: false, reason: "Нет." }, model: "m", ms: 1 });
  await say("Спроси");
  await threadAsk(rt, "s", { source: SRC, question: "Готово?" });
  const id = rt.store.require("s").agent.blockedSends?.[0]?.id as string;
  // On disk: a fresh store reads it back.
  const again = new Store(rt.store.root);
  await again.loadAll();
  expect(again.require("s").agent.blockedSends?.[0]?.id).toBe(id);
  // The thread is archived: refused, and the button still has its message.
  (byId.get("thr_arch") as { archivedAt: number | null }).archivedAt = Date.now();
  await expect(sendAnyway(rt, "s", id)).rejects.toThrow();
  expect(rt.store.require("s").agent.blockedSends?.map((b) => b.id)).toEqual([id]);
});

test("Checker down: a client thread waits, another goes with a note, a peeked turn waits", async () => {
  const { rt, sent, say } = await setup([T("thr_arch"), T("thr_cli", { title: "[Case] Иванов" })]);
  await setThread(rt, "thr_arch", "s");
  await setThread(rt, "thr_cli", "s");
  rt.verifier = async () => ({ outage: "no answer in 45 s", model: "fake/check", ms: 45_000 });
  await say("Спроси архитекторов");
  const ok = await threadAsk(rt, "s", { source: SRC, question: "Готово?" });
  expect(ok).toMatchObject({ state: "sent", note: expect.stringContaining("without the check") });
  expect(sent).toHaveLength(1);
  // A client thread (by agent or by title pattern) waits for the user.
  rt.settings = { ...rt.settings, clientThreadPattern: "^\\[Case\\]" };
  await say("Спроси по Иванову");
  const held = await threadAsk(rt, "s", { source: "src:thread:thr_cli", question: "Что с NIE?" });
  expect(held).toMatchObject({ state: "blocked" });
  rt.settings = { ...rt.settings, clientThreadPattern: "", clientAgents: "s" };
  await say("Ещё раз по Иванову");
  expect(
    await threadAsk(rt, "s", { source: "src:thread:thr_cli", question: "Что с TIE?" }),
  ).toMatchObject({ state: "blocked" });
  // Trusted by hand: it goes even while the check is down.
  await setTrusted(rt, "s", "thr_cli", true);
  expect(isTrusted(rt, "s", "thr_cli")).toBe(true);
  expect(
    await threadAsk(rt, "s", { source: "src:thread:thr_cli", question: "Что с TIE?" }),
  ).toMatchObject({ state: "sent" });
  // A turn that peeked never goes unchecked.
  await say("И ещё");
  markTainted(rt, "s");
  expect(await threadAsk(rt, "s", { source: SRC, question: "А теперь?" })).toMatchObject({
    state: "blocked",
  });
});

test("The same text into the same thread within the hour stops without a model", async () => {
  const { rt, sent, say } = await setup([T("thr_arch")]);
  await setThread(rt, "thr_arch", "s");
  let calls = 0;
  rt.verifier = async () => {
    calls += 1;
    return { verdict: { ok: true }, model: "fake/check", ms: 1 };
  };
  await say("Спроси");
  expect(await threadAsk(rt, "s", { source: SRC, question: "Готово?" })).toEqual({ state: "sent" });
  await say("Спроси ещё");
  expect(await threadAsk(rt, "s", { source: SRC, question: "Готово?" })).toMatchObject({
    state: "blocked",
    reason: expect.stringContaining("less than an hour"),
  });
  expect(calls).toBe(1);
  expect(sent).toHaveLength(1);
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
  startTurn(rt.store.require("s").agent.frontDesk, "wake:t_aaaaaa:1");
  expect(await threadAsk(rt, "s", { source: SRC, question: "Готово?" })).toHaveProperty("refused");
  // Plugin threads (the front desk) are never targets.
  await say("Спроси");
  expect(await threadAsk(rt, "s", { source: "src:thread:thr_fd", question: "x" })).toHaveProperty(
    "refused",
  );
});

test("decideAsk: no yes needed; a legacy confirm needs the same thread", () => {
  const base = {
    turn: { entryId: "e_000005", text: "да" },
    threadId: "thr_a",
    whyNot: null,
    boundTo: "s",
    boundToName: "S",
    me: "s",
    question: "Готово?",
    confirmed: false,
    pending: null,
    limit: null,
    now: Date.now(),
  };
  expect(decideAsk(base)).toMatchObject({ send: true, question: "Готово?" });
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
  // One agent into one thread: the loop guard.
  expect(askLimitProblem(mk(3, { threadId: "thr_z" }), q, now)).toContain("that thread 3 times");
});

test("The shared caps grow with the number of agents", () => {
  expect(askCaps(1)).toEqual({ perThreadHour: 4, globalHour: 60 });
  expect(askCaps(20)).toEqual({ perThreadHour: 5, globalHour: 120 });
  expect(askCaps(50)).toEqual({ perThreadHour: 12, globalHour: 300 });
  expect(peekGlobalCap(1)).toBe(150);
  expect(peekGlobalCap(50)).toBe(500);
  const now = Date.now();
  const at = new Date(now - 60_000).toISOString();
  const many = Array.from({ length: 60 }, (_, i) => ({
    slug: `a${i}`,
    threadId: `thr_${i}`,
    turn: null,
    createdAt: at,
  }));
  const q = { slug: "s", threadId: "thr_z", turn: "e9" };
  expect(askLimitProblem(many, q, now, 1)).toContain("in all");
  expect(askLimitProblem(many, q, now, 30)).toBeNull();
});

test("Neon 2: a turn woken by a thread's answer cannot authorise or ask", async () => {
  const { rt, say } = await setup([T("thr_arch")]);
  await setThread(rt, "thr_arch", "s");
  await say("Спроси");
  rt.store.require("s").tasks.tasks.push({
    ref: "t_aaaaaa",
    route: { threadId: "thr_arch", rule: "ask" },
  } as unknown as Task);
  startTurn(rt.store.require("s").agent.frontDesk, "wake:t_aaaaaa:1");
  expect(threadTextRefusal(rt, "s", "agents_task_start", { authorised: ["send"] })).toBeTruthy();
  // AGT-341 (CEO 03.12): a thread's answer starts no work without the user's auto-action.
  expect(threadTextRefusal(rt, "s", "agents_task_start", {})).toContain(
    "No auto-action for this thread",
  );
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

test("peek: any of the user's threads, bound or not (owner 02.12); capped; marks the turn", async () => {
  const { rt, say, answer } = await setup([T("thr_arch"), T("thr_free")]);
  await setThread(rt, "thr_arch", "s");
  await say("Что там у архитекторов?");
  expect(await peek(rt, "s", { source: "src:thread:thr_free" })).not.toContain("refused");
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

test("peek: a local session needs no bound folder, but must be a Claude Code or Codex transcript (owner 02.12)", async () => {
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
  // Not under Claude Code's own folder: refused, bound folder or not.
  expect(await peek(rt, "s", { source: handle })).toContain(
    "not a Claude Code or Codex transcript",
  );
  rt.store.require("s").agent.bindings = [{ path: mine, note: "" }];
  expect(await peek(rt, "s", { source: handle })).toContain(
    "not a Claude Code or Codex transcript",
  );
  // A handle that agents_find did not return, or a bad id, is refused.
  expect(await peek(rt, "s", { source: "src:claude:../../etc" })).toContain("refused");
  expect(await peek(rt, "s", { source: "src:codex:0000bbbb-1111" })).toContain("agents_find");
});

// B-108: Send anyway and a held message check the owner again; a failed send keeps the button.
const blockOne = async (
  rt: Awaited<ReturnType<typeof setup>>["rt"],
  say: (t: string) => Promise<unknown>,
) => {
  rt.verifier = async () => ({ verdict: { ok: false, reason: "Нет." }, model: "m", ms: 1 });
  await say("Спроси");
  await threadAsk(rt, "s", { source: SRC, question: "Готово?" });
  return rt.store.require("s").agent.blockedSends?.[0]?.id as string;
};

test("B-108: a rebind before Send anyway refuses and keeps the message", async () => {
  const { rt, sent, say } = await setup([T("thr_arch")]);
  await setThread(rt, "thr_arch", "s");
  const id = await blockOne(rt, say);
  await setThread(rt, "thr_arch", "o");
  await expect(sendAnyway(rt, "s", id)).rejects.toThrow("now belongs to O");
  expect(sent).toHaveLength(0);
  expect(rt.store.require("s").agent.blockedSends?.map((b) => b.id)).toEqual([id]);
});

test("B-108: a failed send keeps the message for another Send anyway", async () => {
  const { rt, sent, say } = await setup([T("thr_arch")]);
  await setThread(rt, "thr_arch", "s");
  const id = await blockOne(rt, say);
  const threads = rt.sdk.threads as unknown as { send: (a: unknown) => Promise<unknown> };
  const real = threads.send;
  threads.send = async () => {
    throw new Error("HTTP 503: busy");
  };
  await expect(sendAnyway(rt, "s", id)).rejects.toThrow("Could not send");
  expect(rt.store.require("s").agent.blockedSends?.map((b) => b.id)).toEqual([id]);
  threads.send = real;
  expect(await sendAnyway(rt, "s", id)).toBe("sent");
  expect(sent[0]).toContain("Готово?");
  expect(rt.store.require("s").agent.blockedSends ?? []).toHaveLength(0);
});

test("B-108: Send anyway of an ask respects the ask caps", async () => {
  const { rt, say } = await setup([T("thr_arch")]);
  await setThread(rt, "thr_arch", "s");
  const id = await blockOne(rt, say);
  const tasks = rt.store.require("s").tasks.tasks;
  for (let i = 0; i < ASK_LIMITS.perPairHour; i++)
    tasks.push({
      ...(structuredClone(rt.store.require("s").agent.blockedSends?.[0]?.task) as Task),
      ref: `t_cap00${i}`,
      turn: null,
      state: "done",
      createdAt: new Date().toISOString(),
    });
  await expect(sendAnyway(rt, "s", id)).rejects.toThrow();
  expect(rt.store.require("s").agent.blockedSends?.map((b) => b.id)).toEqual([id]);
});

test("B-108: a held ask is not sent when its thread moved to another agent", async () => {
  const { rt, sent, say, answer } = await setup([T("thr_arch")]);
  await setThread(rt, "thr_arch", "s");
  await say("Спроси дважды");
  expect(await threadAsk(rt, "s", { source: SRC, question: "Первое?" })).toMatchObject({
    state: "sent",
  });
  expect(await threadAsk(rt, "s", { source: SRC, question: "Второе?" })).toMatchObject({
    state: "held",
  });
  await setThread(rt, "thr_arch", "o");
  answer("Ответ");
  const [first, second] = rt.store.require("s").tasks.tasks as Task[];
  await trackRoute(rt, "s", first as Task);
  // The wake to the front desk goes through the same fake send; the question does not.
  expect(sent.some((t) => t.includes("Второе?"))).toBe(false);
  expect(second?.state).toBe("failed");
  expect(second?.result?.text).toContain("now belongs to O");
});
