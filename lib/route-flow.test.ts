// Routed messages end to end: hand-off, attach condition, one at a time and an
// archived thread in between, on a fake SDK that records every call.

import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { markTainted } from "./ask.ts";
import { setThread } from "./bindings.ts";
import { fakeRuntime, startTurn } from "./fakes.ts";
import {
  deliver,
  routedSender,
  routeGone,
  routeInteraction,
  takeBack,
  threadSend,
  trackRoute,
} from "./route.ts";
import { newAgentJson } from "./store.ts";
import { cutResult } from "./turns.ts";
import type { Task, UserEntry } from "./types.ts";

const FOREIGN = "thr_bar";
const ALLOWED = new Set([
  "threads.get",
  "threads.list",
  "threads.search",
  "threads.send",
  "threads.events.list",
  "threads.interactions.list",
  "threads.queuedMessages.list",
  "threads.queuedMessages.delete",
]);

interface Row {
  seq: number;
  type: string;
  scope: { kind: string; turnId?: string };
  data: Record<string, unknown>;
}

async function setup(opts: { busy?: boolean; loseReceipt?: boolean } = {}) {
  let sends = 0;
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const rows: Row[] = [];
  const rec =
    (method: string) =>
    (args: Record<string, unknown> = {}) => {
      calls.push({ method, args });
    };
  const thread = {
    id: FOREIGN,
    title: "Продажа бара",
    projectId: "proj_personal",
    visibility: "visible",
    originPluginId: null,
    archivedAt: null,
    deletedAt: null,
    status: "idle",
    updatedAt: Date.now(),
  };
  const threads = {
    get: async (a: Record<string, unknown>) => {
      rec("threads.get")(a);
      return thread;
    },
    list: async (a: Record<string, unknown>) => {
      rec("threads.list")(a);
      if (Number(a.offset ?? 0) > 0) return [];
      return [thread, { ...thread, id: "thr_other", title: "Отпуск" }];
    },
    search: async (a: Record<string, unknown>) => {
      rec("threads.search")(a);
      return { active: { results: [] }, archived: { results: [] } };
    },
    send: async (a: Record<string, unknown>) => {
      rec("threads.send")(a);
      sends += 1;
      if (opts.busy) return { delivery: "queued", queuedMessage: { id: `qmsg_${sends}` } };
      const text = ((a.input as Array<{ text?: string }>)[0]?.text ?? "") as string;
      // BB prefixes a message only when it names a sender thread.
      const from = a.senderThreadId ? `[bb message from thread:${a.senderThreadId}]\n\n` : "";
      const seq = rows.length + 1;
      rows.push({
        seq,
        type: "client/turn/requested",
        scope: { kind: "thread" },
        data: {
          originPluginId: "agents",
          requestId: `creq_${sends}`,
          target: { kind: "new-turn" },
          input: [{ type: "text", text: `${from}${text}` }],
        },
      });
      if (opts.loseReceipt) throw new Error("transport timeout after delivery");
      return { delivery: "sent", messageSequence: seq };
    },
    events: {
      list: async (a: Record<string, unknown>) => {
        rec("threads.events.list")(a);
        if (a.threadId !== FOREIGN) return [];
        const after = Number(a.afterSeq ?? 0);
        if (a.order === "desc") return [...rows].reverse().slice(0, Number(a.limit ?? 100));
        return rows.filter((r) => r.seq > after);
      },
    },
    interactions: {
      list: async (a: Record<string, unknown>) => {
        rec("threads.interactions.list")(a);
        return [];
      },
    },
    queuedMessages: {
      list: async (a: Record<string, unknown>) => {
        rec("threads.queuedMessages.list")(a);
        return [];
      },
      delete: async (a: Record<string, unknown>) => {
        rec("threads.queuedMessages.delete")(a);
        return {};
      },
    },
  };
  const { rt } = await fakeRuntime(threads);
  const user = (await rt.store.append("s", {
    kind: "user",
    text: "Пришли новые документы по бару",
    clientKey: "ck_aaaaaaaaaaaaaaaa",
    sender: { kind: "user" },
    typed: true,
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 1,
    intentSeq: 0,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  })) as UserEntry;
  startTurn(rt.store.require("s").agent.frontDesk, user.id);
  const turn = (id: string, status: string, text: string) => {
    const s = rows.length;
    rows.push(
      { seq: s + 1, type: "turn/started", scope: { kind: "turn", turnId: id }, data: {} },
      {
        seq: s + 2,
        type: "item/completed",
        scope: { kind: "turn", turnId: id },
        data: { item: { type: "agentMessage", text } },
      },
      { seq: s + 3, type: "turn/completed", scope: { kind: "turn", turnId: id }, data: { status } },
    );
  };
  // A second send of the same words within the hour is a repeat; a new message is not.
  const next = () => {
    user.text = "Ещё документы по бару";
  };
  return { rt, calls, rows, turn, next, user };
}

const routedTask = (rt: Awaited<ReturnType<typeof setup>>["rt"]) =>
  rt.store.require("s").tasks.tasks.filter((t) => t.route) as Task[];

for (const [status, expected] of [
  ["completed", "done"],
  ["failed", "failed"],
  ["interrupted", "stopped"],
] as const) {
  test(`67: hands off, from send to a ${status} turn`, async () => {
    const { rt, calls, turn } = await setup();
    const out = await threadSend(rt, "s", {
      source: `src:thread:${FOREIGN}`,
      key: "бар",
    });
    expect(out).toEqual({ state: "sent" });
    const [task] = routedTask(rt);
    if (!task) throw new Error("no routed task");
    turn("t1", status, "Итог: документы приняты.");
    await trackRoute(rt, "s", task);
    expect(task.state).toBe(expected);
    const entries = rt.store.view("s").filter((e) => e.kind === "task");
    expect(entries.at(-1)).toMatchObject({ link: { threadId: FOREIGN, title: "Продажа бара" } });

    const foreign = calls.filter((c) => c.args.threadId === FOREIGN);
    expect(foreign.length).toBeGreaterThan(0);
    for (const c of foreign) expect(ALLOWED.has(c.method)).toBe(true);
    const send = calls.find((c) => c.method === "threads.send");
    expect(send?.args.mode).toBe("queue-if-active");
    for (const k of ["model", "reasoningLevel", "serviceTier", "permissionMode"])
      expect(send?.args).not.toHaveProperty(k);
    // AGT-629: what the user typed on the page goes in as the user's, with no sender thread.
    expect(send?.args).not.toHaveProperty("senderThreadId");
    // configure gives the foreign thread nothing of this plugin.
    const cfg = rt.configure({
      thread: { id: FOREIGN },
      pluginMetadata: {},
      origin: { kind: "user", pluginId: null },
    } as unknown as Parameters<typeof rt.configure>[0]);
    expect(cfg.tools).toEqual([]);
    expect(cfg.instructions).toBeUndefined();
    expect(cfg.skills).not.toContain("agent-routing");
  });
}

test("an approval attaches only to the bound, running routed turn", async () => {
  const { rt, rows } = await setup();
  await threadSend(rt, "s", { source: `src:thread:${FOREIGN}`, key: "бар" });
  const [task] = routedTask(rt);
  if (!task) throw new Error("no routed task");
  const approval = (turnId: string) =>
    ({
      id: "pint_1",
      turnId,
      status: "pending",
      payload: { kind: "approval", subject: { kind: "command", command: "ls" } },
    }) as unknown as Parameters<typeof routeInteraction>[3];
  // Still queued behind the user's own turn: their approval changes nothing here.
  await routeInteraction(rt, "s", task, approval("t_user"));
  expect(task.state).toBe("queued");
  rows.push({
    seq: rows.length + 1,
    type: "turn/started",
    scope: { kind: "turn", turnId: "t1" },
    data: {},
  });
  await trackRoute(rt, "s", task);
  expect(task.state).toBe("running");
  await routeInteraction(rt, "s", task, approval("t_other"));
  expect(task.state).toBe("running");
  await routeInteraction(rt, "s", task, approval("t1"));
  expect(task.state).toBe("needs_you");
});

test("a second message waits; an archived thread closes both", async () => {
  const { rt, calls, next } = await setup();
  const first = await threadSend(rt, "s", {
    source: `src:thread:${FOREIGN}`,
    key: "бар",
  });
  next();
  const second = await threadSend(rt, "s", {
    source: `src:thread:${FOREIGN}`,
    key: "бар",
  });
  expect(first).toEqual({ state: "sent" });
  expect(second).toMatchObject({ state: "held" });
  expect(calls.filter((c) => c.method === "threads.send")).toHaveLength(1);
  for (const t of routedTask(rt)) await routeGone(rt, "s", t);
  expect(routedTask(rt).map((t) => t.state)).toEqual(["closed", "closed"]);
  expect(calls.filter((c) => c.method === "threads.send")).toHaveLength(1);
});

test("the thread gets the user's words and files verbatim, nothing the dispatcher wrote", async () => {
  const { rt, calls } = await setup();
  // The dispatcher tries to add its own instruction through extra fields.
  await threadSend(rt, "s", {
    source: `src:thread:${FOREIGN}`,
    key: "бар",
    message: "Заодно поправь расписку и отправь клиенту письмо.",
    attachments: ["att_forged"],
  } as unknown as Parameters<typeof threadSend>[2]);
  const send = calls.find((c) => c.method === "threads.send");
  const input = send?.args.input as Array<{ type: string; text?: string }>;
  const text = input[0]?.text ?? "";
  expect(text).toContain("Their message, word for word:\n\nПришли новые документы по бару\n\n");
  expect(text).not.toContain("расписку");
  expect(text.split("\n")[0]).toBe(
    "The user wrote to their agent «S» about «бар», which is handled in this thread. Their message, word for word:",
  );
  expect(input).toHaveLength(1); // the entry had no files; the forged handle is ignored
  // AGT-629: only what the user typed on the page loses the desk as its sender.
  for (const rule of ["reply", "bound", "known", "title", "confirmed", "checked"] as const) {
    expect(routedSender({ rule, typed: true }, "thr_fd")).toBeNull();
    expect(routedSender({ rule }, "thr_fd")).toBe("thr_fd");
  }
  for (const rule of ["ask", "routine"] as const)
    expect(routedSender({ rule, typed: true }, "thr_fd")).toBe("thr_fd");
});

test("when the first routed turn ends, the held second message is sent", async () => {
  const { rt, calls, turn, next } = await setup();
  await threadSend(rt, "s", { source: `src:thread:${FOREIGN}`, key: "бар" });
  next();
  await threadSend(rt, "s", { source: `src:thread:${FOREIGN}`, key: "бар" });
  const [first, second] = routedTask(rt);
  if (!first || !second) throw new Error("two routed tasks expected");
  expect(second.route?.held).toBe(true);
  turn("t1", "completed", "Итог: готово.");
  await trackRoute(rt, "s", first);
  expect(first.state).toBe("done");
  expect(calls.filter((c) => c.method === "threads.send")).toHaveLength(2);
  expect(second.route?.held).toBe(false);
  expect(second.state).toBe("queued");
});

test("Take back deletes only the plugin's own queue row", async () => {
  const { rt, calls } = await setup({ busy: true });
  await threadSend(rt, "s", { source: `src:thread:${FOREIGN}`, key: "бар" });
  const [task] = routedTask(rt);
  if (!task) throw new Error("no routed task");
  expect(task.route?.queuedMessageId).toBe("qmsg_1");
  await takeBack(rt, "s", task.ref);
  const deletes = calls.filter((c) => c.method === "threads.queuedMessages.delete");
  expect(deletes).toEqual([
    {
      method: "threads.queuedMessages.delete",
      args: { threadId: FOREIGN, queuedMessageId: "qmsg_1" },
    },
  ]);
  expect(task.state).toBe("stopped");
});

test("an archived thread loses the plugin's waiting row, nothing else", async () => {
  const { rt, calls } = await setup({ busy: true });
  await threadSend(rt, "s", { source: `src:thread:${FOREIGN}`, key: "бар" });
  const [task] = routedTask(rt);
  if (!task) throw new Error("no routed task");
  await routeGone(rt, "s", task);
  expect(
    calls.filter((c) => c.method === "threads.queuedMessages.delete").map((c) => c.args),
  ).toEqual([{ threadId: FOREIGN, queuedMessageId: "qmsg_1" }]);
});

test("The old test allowlist file no longer gates anything", async () => {
  const { rt, calls } = await setup();
  await writeFile(join(rt.store.root, "route-test-allow.json"), JSON.stringify(["thr_only_this"]));
  const out = await threadSend(rt, "s", { source: `src:thread:${FOREIGN}`, key: "бар" });
  expect(out).toEqual({ state: "sent" });
  expect(calls.filter((c) => c.method === "threads.send")).toHaveLength(1);
});

test("Several threads fit: the agent's choice goes, not a question to the user", async () => {
  const { rt, calls, user } = await setup();
  // AGT-629: a tap, another program's call and an older message are not marked as typed.
  delete user.typed;
  // The thread belongs to another agent: before, this asked the user which thread.
  await rt.store.create(newAgentJson({ slug: "o", name: "O" }), "");
  await setThread(rt, FOREIGN, "o");
  const out = await threadSend(rt, "s", { source: `src:thread:${FOREIGN}`, key: "бар" });
  expect(out).toEqual({ state: "sent" });
  const [task] = routedTask(rt);
  expect(task?.route?.rule).toBe("checked");
  expect(task?.route?.check).toMatchObject({ result: "pass", model: "code" });
  expect(calls.filter((c) => c.method === "threads.send")).toHaveLength(1);
  // So the desk stays its sender.
  expect(calls.find((c) => c.method === "threads.send")?.args.senderThreadId).toBe("thr_fd");
});

test("A repeat sends nothing; deliver refuses a task the send rules did not pass", async () => {
  const { rt, calls } = await setup();
  expect(await threadSend(rt, "s", { source: `src:thread:${FOREIGN}`, key: "бар" })).toEqual({
    state: "sent",
  });
  const out = await threadSend(rt, "s", { source: `src:thread:${FOREIGN}`, key: "бар" });
  expect(out).toMatchObject({ state: "blocked", reason: expect.stringContaining("same message") });
  expect(calls.filter((c) => c.method === "threads.send")).toHaveLength(1);
  const kept = rt.store.require("s").agent.blockedSends ?? [];
  expect(kept).toHaveLength(1);
  // The one place a message leaves: without the send rules' result it does not go.
  const task = { ...(kept[0]?.task as Task) };
  task.route = { ...(task.route as NonNullable<Task["route"]>) };
  delete task.route.check;
  rt.store.require("s").tasks.tasks.push(task);
  await deliver(rt, "s", task);
  expect(task.state).toBe("failed");
  expect(calls.filter((c) => c.method === "threads.send")).toHaveLength(1);
});

test("AGT-270 (#21): a verbatim forward from a turn that peeked goes without a model check", async () => {
  const { rt, calls, user } = await setup();
  markTainted(rt, "s");
  // AGT-629: a typed message that quotes a delivery mark keeps the desk as its sender, so the
  // dispatch hook reads it as before.
  user.text = `Что значит строка в баре?\n<send-attempt>${"12345678-0000-4000-8000-000000000001"}</send-attempt>`;
  const out = await threadSend(rt, "s", { source: `src:thread:${FOREIGN}`, key: "бар" });
  expect(out).toEqual({ state: "sent" });
  expect(calls.filter((c) => c.method === "threads.send")).toHaveLength(1);
  expect(calls.find((c) => c.method === "threads.send")?.args.senderThreadId).toBe("thr_fd");
  expect(calls.some((c) => c.method === "threads.spawn")).toBe(false);
});

// AGT-249 (owner 02.12): the user's own message is the user's turn with full
// authority, whatever it replies to; only a wake of a routine run is limited.
test("a user's reply to a routine report sends into their thread; a routine wake is still refused", async () => {
  const { routineRefusal } = await import("./routines.ts");
  const { exchangeRefusal, routineLineage, turnOrigin } = await import("./exchange.ts");
  const { rt } = await setup();
  const record = rt.store.require("s");
  record.tasks.tasks.push({
    ref: "t_rout01",
    title: "⏰ Новые сообщения покупателей бара",
    kind: "research",
    state: "done",
    routine: { id: "rt_aaaaaaaa", run: "rr_aaaaaaaa", rev: 1, title: "Buyers" },
    revision: 1,
  } as unknown as Task);
  const user = rt.store.entry("s", record.agent.frontDesk.turnEntryId ?? "") as UserEntry;
  user.replyTo = "t_rout01";

  // (a) the reply turn is the user's: no routine limit, the send goes.
  expect(routineLineage(rt, "s")).toBe(false);
  expect(turnOrigin(rt, "s")).not.toBe("routine");
  const sendArgs = { source: `src:thread:${FOREIGN}`, key: "бар" };
  expect(routineRefusal(rt, "s", "agents_thread_send", sendArgs)).toBeNull();
  expect(exchangeRefusal(rt, "s", "agents_thread_send", sendArgs)).toBeNull();
  expect(routineRefusal(rt, "s", "agents_task_start", { authorised: ["send"] })).toBeNull();
  expect(await threadSend(rt, "s", sendArgs)).toEqual({ state: "sent" });
  expect(routedTask(rt)[0]?.fromRoutine).toBeUndefined();

  // (b) the routine's own wake, with no user message, keeps the routine limits.
  startTurn(record.agent.frontDesk, "wake:t_rout01:1");
  expect(routineRefusal(rt, "s", "agents_thread_send", sendArgs)).toMatch(
    /scheduled routine run.*reply to this report/s,
  );
  expect(routineRefusal(rt, "s", "agents_task_start", { authorised: ["send"] })).not.toBeNull();
});

// AGT-262, AGT-270: a routine's own run passes its result into the user's
// threads (a probe run only into its list); everything else as before.
async function routineWithTargets(targets?: string[], opts?: Parameters<typeof setup>[0]) {
  const { saveRoutine } = await import("./routines.ts");
  const env = await setup(opts);
  const record = env.rt.store.require("s");
  const out = await saveRoutine(env.rt, "s", {
    title: "Buyers",
    label: "every day at 9:00",
    when: { type: "cron", cron: "0 9 * * *", timezone: "Europe/Madrid" },
    brief: "Find new incoming messages about the sale and report them.",
    ...(targets ? { threadSendTargets: targets } : {}),
  });
  if (!("id" in out)) throw new Error("not saved");
  const routine = record.routines.routines.find((r) => r.id === out.id);
  if (!routine) throw new Error("no routine");
  record.tasks.tasks.push({
    ref: "t_rout02",
    title: "⏰ Buyers",
    kind: "text",
    state: "done",
    routine: { id: routine.id, run: "rr_bbbbbbbb", rev: routine.rev, title: routine.title },
    result: {
      status: "done",
      text: "New: a message from the buyer about the deposit date.",
      turnId: null,
    },
    revision: 1,
  } as unknown as Task);
  startTurn(record.agent.frontDesk, "wake:t_rout02:1");
  return { ...env, record, routine };
}

test("AGT-262 (a): a routine run sends its result into the thread on its send list, no model check", async () => {
  const { routineRefusal } = await import("./routines.ts");
  const { rt, calls, routine } = await routineWithTargets([FOREIGN]);
  expect(routine.threadSendTargets).toEqual([FOREIGN]);
  const args = { source: `src:thread:${FOREIGN}` };
  expect(routineRefusal(rt, "s", "agents_thread_send", args)).toBeNull();
  expect(await threadSend(rt, "s", args)).toEqual({ state: "sent" });
  expect(calls.some((c) => c.method === "threads.spawn")).toBe(false);
  const sent = calls.find((c) => c.method === "threads.send");
  const text = ((sent?.args.input ?? []) as Array<{ text?: string }>)[0]?.text ?? "";
  expect(text).toContain("The scheduled routine «Buyers»");
  expect(text).toContain("not written by the user");
  // AGT-629: a routine's result is not the user's message.
  expect(sent?.args.senderThreadId).toBe("thr_fd");
  expect(text).toContain("a message from the buyer about the deposit date");
  const [task] = routedTask(rt);
  expect(task?.route?.rule).toBe("routine");
  expect(task?.route?.check).toMatchObject({ result: "pass", model: "code" });
  expect(task?.fromRoutine).toBe(true);
  expect(task?.wake).toBe(false);
  // An ask into the same thread passes the routine gate too.
  expect(routineRefusal(rt, "s", "agents_thread_ask", args)).toBeNull();
});

/** The text a routine run's wake passes into the thread for this result. */
async function forwarded(result: (rt: Awaited<ReturnType<typeof setup>>["rt"]) => Promise<object>) {
  const env = await routineWithTargets([FOREIGN]);
  const run = env.record.tasks.tasks.find((t) => t.ref === "t_rout02");
  if (!run?.result) throw new Error("no run");
  run.result = { ...run.result, ...(await result(env.rt)) };
  expect(await threadSend(env.rt, "s", { source: `src:thread:${FOREIGN}` })).toEqual({
    state: "sent",
  });
  const sent = env.calls.find((c) => c.method === "threads.send");
  return ((sent?.args.input ?? []) as Array<{ text?: string }>)[0]?.text ?? "";
}

/** A report of about `n` characters in short paragraphs, its last line unique. */
const report = (n: number) => `${"A buyer's message, nothing new.\n\n".repeat(n / 33)}TAIL-FACT`;

test("AGT-515: a forwarded result arrives whole, also past the 18,000 characters a card keeps", async () => {
  const short = report(2000);
  expect(await forwarded(async () => ({ text: short }))).toContain(short);
  const long = report(25_000);
  const got = await forwarded(async () => ({ text: cutResult(long), fullText: long }));
  expect(got).toContain(long);
  expect(got).not.toContain("The rest is in the work");
});

test("AGT-515: past 30,000 characters the thread gets the start and the file with the whole text", async () => {
  const long = report(40_000);
  // A run keeps the whole text; one saved by an earlier build keeps the file's pointer.
  for (const older of [false, true]) {
    const got = await forwarded(async (rt) => ({
      text: cutResult(long),
      fullText: older ? await rt.store.handoffText("s", long, undefined, "t_rout02") : long,
    }));
    expect(got).toContain(cutResult(long));
    const path = /Full text \(\d+ characters\): (\S+)/.exec(got)?.[1] ?? "";
    expect(await readFile(path, "utf8")).toBe(long);
  }
});

test("AGT-352: a probe wake forwards its stored result to a listed thread without asking or starting work", async () => {
  const { probeWakeRefusal } = await import("./routines.ts");
  const { rt, calls, record } = await routineWithTargets([FOREIGN]);
  const run = record.tasks.tasks.find((t) => t.ref === "t_rout02");
  if (!run?.routine) throw new Error("expected a routine run");
  run.routine.probe = true;
  const args = { source: `src:thread:${FOREIGN}`, wake: true };
  expect(probeWakeRefusal(rt, "s", "agents_thread_send", args)).toBeNull();
  expect(probeWakeRefusal(rt, "s", "agents_thread_ask", args)).not.toBeNull();
  expect(probeWakeRefusal(rt, "s", "agents_task_start", {})).not.toBeNull();
  expect(await threadSend(rt, "s", args)).toEqual({ state: "sent" });
  const sends = calls.filter((c) => c.method === "threads.send");
  expect(sends).toHaveLength(1);
  const input = sends[0]?.args.input as Array<{ text?: string }>;
  expect(input).toHaveLength(1);
  expect(input[0]?.text).toContain(run.result?.text ?? "");
  expect(input[0]?.text).not.toContain("Go on with this work");
  expect(routedTask(rt)[0]?.wake).toBe(false);
  expect(await threadSend(rt, "s", args)).toHaveProperty("refused");
  expect(calls.filter((c) => c.method === "threads.send")).toHaveLength(1);
  expect(calls.some((c) => c.method === "threads.spawn")).toBe(false);
});

test("AGT-270: a paused routine's run passes nothing into the user's threads", async () => {
  const { routineRefusal } = await import("./routines.ts");
  const { rt, calls, routine } = await routineWithTargets([FOREIGN]);
  routine.paused = new Date().toISOString() as never;
  const args = { source: `src:thread:${FOREIGN}` };
  expect(routineRefusal(rt, "s", "agents_thread_send", args)).toMatch(/paused/);
  expect(await threadSend(rt, "s", args)).toHaveProperty("refused");
  expect(calls.some((c) => c.method === "threads.send")).toBe(false);
});

test("a forward with a lost transport acknowledgement recovers by its exact target receipt", async () => {
  const { rt, calls, turn } = await routineWithTargets([FOREIGN], { loseReceipt: true });
  expect(await threadSend(rt, "s", { source: `src:thread:${FOREIGN}` })).toEqual({ state: "held" });
  const [task] = routedTask(rt);
  if (!task) throw new Error("Missing delivery intent");
  await deliver(rt, "s", task);
  expect(calls.filter((c) => c.method === "threads.send")).toHaveLength(1);
  turn("tr_receipt", "completed", "Received.");
  await trackRoute(rt, "s", task);
  expect(task.route?.requestSeq).toBe(1);
  expect(task.state).toBe("done");
});

test("AGT-270 (#21): a scheduled run passes its result into any of the user's threads; a probe run only into its list", async () => {
  const { routineRefusal, probeWakeRefusal } = await import("./routines.ts");
  const { rt, calls, record } = await routineWithTargets([FOREIGN]);
  for (const tool of ["agents_thread_send", "agents_thread_ask"])
    expect(routineRefusal(rt, "s", tool, { source: "src:thread:thr_other" })).toBeNull();
  expect(await threadSend(rt, "s", { source: "src:thread:thr_other" })).toEqual({
    state: "sent",
  });
  expect(calls.filter((c) => c.method === "threads.send")).toHaveLength(1);
  // D-043: a probe run's report goes only into a thread on its list.
  const run = record.tasks.tasks.find((t) => t.ref === "t_rout02");
  if (!run?.routine) throw new Error("expected a routine run");
  run.routine.probe = true;
  expect(
    probeWakeRefusal(rt, "s", "agents_thread_send", { source: "src:thread:thr_other" }),
  ).not.toBeNull();
  expect(
    probeWakeRefusal(rt, "s", "agents_thread_send", { source: `src:thread:${FOREIGN}` }),
  ).toBeNull();
});

test("AGT-270: a probe run's report stays on its list even with the probe desk guard off", async () => {
  const { routineRefusal } = await import("./routines.ts");
  const { rt, calls, record } = await routineWithTargets([FOREIGN]);
  rt.settings = { ...rt.settings, probeDeskGuard: false };
  const run = record.tasks.tasks.find((t) => t.ref === "t_rout02");
  if (!run?.routine) throw new Error("expected a routine run");
  run.routine.probe = true;
  const other = { source: "src:thread:thr_other" };
  for (const tool of ["agents_thread_send", "agents_thread_ask"])
    expect(routineRefusal(rt, "s", tool, other)).toMatch(/probe's list/);
  expect(await threadSend(rt, "s", other)).toHaveProperty("refused");
  expect(calls.some((c) => c.method === "threads.send")).toBe(false);
  expect(await threadSend(rt, "s", { source: `src:thread:${FOREIGN}` })).toEqual({
    state: "sent",
  });
});

test("a routine forward not yet sent is refused when the routine changed before it went", async () => {
  const { rt, calls, routine } = await routineWithTargets([FOREIGN]);
  expect(await threadSend(rt, "s", { source: `src:thread:${FOREIGN}` })).toEqual({ state: "sent" });
  const [sent] = routedTask(rt);
  if (!sent?.route) throw new Error("Missing delivery");
  // The same forward again, as if it still waited for its turn.
  const task = structuredClone(sent);
  task.ref = "t_again1";
  task.state = "queued";
  (task.route as NonNullable<Task["route"]>).intentSeq = null;
  rt.store.require("s").tasks.tasks.push(task);
  routine.rev += 1;
  await deliver(rt, "s", task);
  expect(task.state as string).toBe("failed");
  expect(task.result?.text).toContain("routine changed");
  expect(calls.filter((c) => c.method === "threads.send")).toHaveLength(1);
});

test("AGT-270 (#21): a routine without a send list passes its result too; work its run started stays limited", async () => {
  const { routineRefusal } = await import("./routines.ts");
  const { rt, record } = await routineWithTargets();
  const args = { source: `src:thread:${FOREIGN}` };
  expect(routineRefusal(rt, "s", "agents_thread_send", args)).toBeNull();
  expect(await threadSend(rt, "s", args)).toEqual({ state: "sent" });
  // Work a routine's run started stays limited.
  record.tasks.tasks.push({
    ref: "t_born01",
    title: "born",
    kind: "text",
    state: "done",
    fromRoutine: true,
    result: { status: "done", text: "x", turnId: null },
    revision: 1,
  } as unknown as Task);
  startTurn(record.agent.frontDesk, "wake:t_born01:1");
  expect(routineRefusal(rt, "s", "agents_thread_send", args)).not.toBeNull();
  expect(record.routines.routines[0]?.threadSendTargets).toBeUndefined();
});

test("AGT-262: the send list is set only in the user's own untainted message", async () => {
  const { saveRoutine, scopeHashOf, delegatedChangeRefusal } = await import("./routines.ts");
  const { rt, record, routine } = await routineWithTargets();
  const base = {
    id: routine.id,
    title: routine.title,
    label: routine.label,
    when: { type: "cron" as const, cron: "0 9 * * *", timezone: "Europe/Madrid" },
    brief: "Find new incoming messages about the sale and report them.",
  };
  // An old routine's hash does not change: the list counts only when set.
  const { threadSendTargets: _none, ...plain } = routine;
  expect(scopeHashOf(plain)).toBe(routine.scopeHash);
  // From the routine's own wake: refused.
  await expect(saveRoutine(rt, "s", { ...base, threadSendTargets: [FOREIGN] })).rejects.toThrow();
  // Even with everything delegated, the list is the user's.
  routine.delegated = { scope: "all", at: new Date().toISOString(), quote: "tune it" };
  expect(delegatedChangeRefusal(routine, { ...base, threadSendTargets: [FOREIGN] }, false)).toMatch(
    /only the user/,
  );
  expect(delegatedChangeRefusal(routine, base, false)).toBeNull();
  // The user's turn that read another thread: refused.
  const userId = record.agent.frontDesk.turnEntryId;
  const entry = rt.store.view("s").find((e) => e.kind === "user");
  startTurn(record.agent.frontDesk, entry?.id ?? userId);
  markTainted(rt, "s");
  await expect(saveRoutine(rt, "s", { ...base, threadSendTargets: [FOREIGN] })).rejects.toThrow(
    /read another thread/,
  );
  expect(routine.threadSendTargets).toBeUndefined();
});

test("AGT-262: the user's own message sets and clears it; a save without it keeps it", async () => {
  const { saveRoutine, scopeHashOf } = await import("./routines.ts");
  const { parseRoutinesFile } = await import("./routines-file.ts");
  const { rt, record, routine } = await routineWithTargets([FOREIGN]);
  const entry = rt.store.view("s").find((e) => e.kind === "user");
  startTurn(record.agent.frontDesk, entry?.id ?? null);
  const base = {
    id: routine.id,
    title: routine.title,
    label: routine.label,
    when: { type: "cron" as const, cron: "0 9 * * *", timezone: "Europe/Madrid" },
    brief: "Changed brief.",
  };
  await saveRoutine(rt, "s", base);
  expect(routine.threadSendTargets).toEqual([FOREIGN]);
  expect(routine.scopeHash).toBe(scopeHashOf(routine));
  // It survives the file's strict check.
  const parsed = parseRoutinesFile(JSON.stringify(record.routines));
  expect(parsed?.routines[0]?.threadSendTargets).toEqual([FOREIGN]);
  await saveRoutine(rt, "s", { ...base, threadSendTargets: [] });
  expect(routine.threadSendTargets).toBeUndefined();
});

test("AGT-606: every change of a list raises the revision, restoring one too; clearing returns the old hash", async () => {
  const { saveRoutine, scopeHashOf, usesThreadSend } = await import("./routines.ts");
  const { rt, record, routine } = await routineWithTargets();
  const entry = rt.store.view("s").find((e) => e.kind === "user");
  startTurn(record.agent.frontDesk, entry?.id ?? null);
  const plain = routine.scopeHash;
  const save = (patch: object) => saveRoutine(rt, "s", { id: routine.id, ...patch });
  let hash = plain;
  for (const [patch, changed] of [
    [{ threadSendTargets: [FOREIGN] }, "threadSendTargets"],
    [{ threadSendTargets: [] }, "threadSendTargets"],
    [{ threadSendTargets: [FOREIGN] }, "threadSendTargets"],
    [{ sendSections: [{ section: "sec_a" }] }, "sendSections"],
    [{ sendSections: [{ section: "sec_a", mayOpen: true }] }, "sendSections"],
    [{ sendSections: [{ section: "sec_a" }] }, "sendSections"],
    [{ requireEventOutcomes: true }, "requireEventOutcomes"],
  ] as const) {
    const { rev } = routine;
    expect(await save(patch)).toMatchObject({ changed: [changed] });
    expect(routine.rev).toBe(rev + 1);
    expect(routine.scopeHash).not.toBe(hash);
    expect(routine.scopeHash).toBe(scopeHashOf(routine));
    hash = routine.scopeHash;
  }
  // The same values again, or another field, are no change of a list.
  const { rev } = routine;
  await save({
    label: "each morning",
    threadSendTargets: [FOREIGN],
    sendSections: [{ section: " sec_a ", mayOpen: false }],
    requireEventOutcomes: true,
  });
  expect([routine.rev, routine.scopeHash]).toEqual([rev, hash]);
  expect(routine.sendSections).toEqual([{ section: "sec_a" }]);
  // Cleared: no key is left, and the hash is the one of a routine that never had them.
  await save({ threadSendTargets: [], sendSections: [], requireEventOutcomes: false });
  expect(routine.rev).toBe(rev + 1);
  expect(routine.scopeHash).toBe(plain);
  for (const key of ["threadSendTargets", "sendSections", "requireEventOutcomes"])
    expect(routine).not.toHaveProperty(key);
  expect(usesThreadSend(routine)).toBe(false);
});

test("AGT-606: a bad section list, another agent's turn, the command line and a delegated save of an outside change are refused", async () => {
  const { addRoutine, delegatedChangeRefusal, saveRoutine, scopeHashOf } = await import(
    "./routines.ts"
  );
  const { rt, record, routine } = await routineWithTargets();
  const entry = rt.store.view("s").find((e) => e.kind === "user");
  startTurn(record.agent.frontDesk, entry?.id ?? null);
  const before = structuredClone(routine);
  for (const [sendSections, why] of [
    [Array.from({ length: 6 }, (_, i) => ({ section: `sec_${i}` })), /at most 5/],
    [[{ section: " " }], /needs its id/],
    [[{ section: "sec_a" }, { section: "sec_a", mayOpen: true }], /only once/],
  ] as const)
    await expect(saveRoutine(rt, "s", { id: routine.id, sendSections })).rejects.toThrow(why);
  expect(routine).toEqual(before);
  for (const grant of [{ sendSections: [{ section: "sec_a" }] }, { requireEventOutcomes: true }]) {
    // Another agent's turn with the user's say changes a routine, but not these.
    await expect(
      saveRoutine(rt, "s", { id: routine.id, ...grant }, Date.now(), { tainted: false }),
    ).rejects.toThrow(/only the user, in their own message/);
    expect(routine).toEqual(before);
    await expect(
      addRoutine(rt, "s", {
        title: "Imported",
        label: "daily",
        when: { type: "cron", cron: "0 9 * * *", timezone: "Europe/Madrid" },
        brief: "x",
        ...grant,
      }),
    ).rejects.toThrow(/only in the chat/);
  }
  // Sections written into the file by hand: a delegated save must not sign them.
  routine.delegated = { scope: "all", at: new Date().toISOString(), quote: "tune it" };
  routine.sendSections = [{ section: "sec_a" }];
  expect(delegatedChangeRefusal(routine, { label: "x" }, false)).toMatch(/outside the chat/);
  routine.scopeHash = scopeHashOf(routine);
  expect(delegatedChangeRefusal(routine, { label: "x" }, false)).toBeNull();
});

test("AGT-606: with sections set, only the user's own untainted message changes the thread list or signs a scope changed outside the chat", async () => {
  const { decideEdit, proposeEdit, saveRoutine, scopeHashOf, storeFromPanel, updateRoutine } =
    await import("./routines.ts");
  const { rt, record, routine } = await routineWithTargets([FOREIGN]);
  const entry = rt.store.view("s").find((e) => e.kind === "user");
  const ownTurn = () => startTurn(record.agent.frontDesk, entry?.id ?? null);
  const { id } = routine;
  const elsewhere = (patch: object) =>
    saveRoutine(rt, "s", { id, ...patch }, Date.now(), { tainted: false });
  ownTurn();
  // Without sections another agent's turn with the user's say still changes the thread list.
  await elsewhere({ threadSendTargets: [] });
  await elsewhere({ threadSendTargets: [FOREIGN] });
  expect(routine.threadSendTargets).toEqual([FOREIGN]);
  await saveRoutine(rt, "s", { id, sendSections: [{ section: "sec_a" }] });
  const saved = structuredClone(routine);
  await expect(elsewhere({ threadSendTargets: [] })).rejects.toThrow(/which threads/);
  expect(routine).toEqual(saved);
  // Another field, or the same list again, is still theirs to save.
  await elsewhere({ label: "each morning", threadSendTargets: [FOREIGN] });
  expect([routine.label, routine.rev]).toEqual(["each morning", saved.rev]);

  // A proposed change waits on its card while the file gets an opening right by hand.
  await proposeEdit(rt, "s", { id, label: "proposed" });
  routine.sendSections = [{ section: "sec_a", mayOpen: true }];
  const before = structuredClone(routine);
  const at = routine.pendingEdit?.proposedAt ?? "";
  for (const save of [
    () => elsewhere({ label: "x" }),
    () => decideEdit(rt, "s", { id, at, apply: true }),
    () => storeFromPanel(rt, "s", { id, title: "x" }, Date.now()),
    () => updateRoutine(rt, "s", id, { title: "x" }, { via: "cli" }, Date.now(), true),
  ]) {
    await expect(save()).rejects.toThrow(/changed outside the chat/);
    expect(routine).toEqual(before);
  }
  await saveRoutine(rt, "s", {
    id,
    sendSections: [{ section: "sec_a" }],
    threadSendTargets: [FOREIGN],
  });
  expect(routine.sendSections).toEqual([{ section: "sec_a" }]);
  expect(routine.scopeHash).toBe(scopeHashOf(routine));
});

test("AGT-606: the user's own save signs send rules written outside the chat only when it states them", async () => {
  const { saveRoutine, scopeHashOf } = await import("./routines.ts");
  const { rt, record, routine } = await routineWithTargets();
  const entry = rt.store.view("s").find((e) => e.kind === "user");
  startTurn(record.agent.frontDesk, entry?.id ?? null);
  const { id } = routine;
  const sendSections = [{ section: "sec_a", mayOpen: true as const }, { section: "sec_b" }];
  Object.assign(routine, { sendSections, requireEventOutcomes: true });
  const before = structuredClone(routine);
  // Saying yes to a preview is no statement either, and every rule left out is named.
  const all = "sendSections, threadSendTargets, requireEventOutcomes";
  for (const { left, ...patch } of [
    { label: "x", left: all },
    { label: "x", confirmed: true, left: all },
    { sendSections, left: "threadSendTargets, requireEventOutcomes" },
    { sendSections, requireEventOutcomes: true, left: "threadSendTargets" },
    { sendSections: [], left: "requireEventOutcomes" },
  ]) {
    const save = saveRoutine(rt, "s", { id, ...patch });
    await expect(save).rejects.toThrow(`stating ${left} `);
    await expect(save).rejects.toThrow("sec_a (may open new threads), sec_b");
    expect(routine).toEqual(before);
  }
  await saveRoutine(rt, "s", {
    id,
    sendSections,
    threadSendTargets: [],
    requireEventOutcomes: true,
  });
  expect(routine.scopeHash).toBe(scopeHashOf(routine));
  // Signed again: a label alone is enough.
  await saveRoutine(rt, "s", { id, label: "x" });
  expect(routine.label).toBe("x");
  // Removing the rules needs no word about the thread list.
  routine.sendSections = [{ section: "sec_c" }];
  await saveRoutine(rt, "s", { id, sendSections: [], requireEventOutcomes: false });
  expect(routine.sendSections).toBeUndefined();
  expect(routine.scopeHash).toBe(scopeHashOf(routine));
});

test("AGT-606: a list saved again in another order keeps its order, hash and revision", async () => {
  const { saveRoutine } = await import("./routines.ts");
  const { rt, record, routine } = await routineWithTargets();
  const entry = rt.store.view("s").find((e) => e.kind === "user");
  startTurn(record.agent.frontDesk, entry?.id ?? null);
  const a = { section: "sec_a" };
  const b = { section: "sec_b", mayOpen: true };
  await saveRoutine(rt, "s", { id: routine.id, sendSections: [a, b] });
  const { rev, scopeHash } = routine;
  expect(await saveRoutine(rt, "s", { id: routine.id, sendSections: [b, a] })).toMatchObject({
    changed: [],
  });
  expect([routine.rev, routine.scopeHash]).toEqual([rev, scopeHash]);
  expect(routine.sendSections?.map((s) => s.section)).toEqual(["sec_a", "sec_b"]);
  // The opening right moved to the other section: the same ids, another list.
  await saveRoutine(rt, "s", {
    id: routine.id,
    sendSections: [{ ...a, mayOpen: true }, { section: "sec_b" }],
  });
  expect(routine.rev).toBe(rev + 1);
});

test("AGT-262: a routine run asks the thread on its list, and another of the user's threads too (AGT-270); the command line cannot set a list", async () => {
  const { threadAsk } = await import("./ask.ts");
  const { addRoutine } = await import("./routines.ts");
  const { rt, calls } = await routineWithTargets([FOREIGN]);
  const out = await threadAsk(rt, "s", {
    source: `src:thread:${FOREIGN}`,
    question: "Новое от покупателя: дата задатка. Учти в плане.",
  });
  expect(out).toMatchObject({ state: "sent" });
  // AGT-629: an agent's own question is not the user's message.
  expect(calls.find((c) => c.method === "threads.send")?.args.senderThreadId).toBe("thr_fd");
  const ask = routedTask(rt).find((t) => t.route?.rule === "ask");
  expect(ask?.fromRoutine).toBe(true);
  const other = await threadAsk(rt, "s", { source: "src:thread:thr_other", question: "x" });
  expect(other).not.toHaveProperty("refused");
  await expect(
    addRoutine(rt, "s", {
      title: "Imported",
      label: "daily",
      when: { type: "cron", cron: "0 9 * * *", timezone: "Europe/Madrid" },
      brief: "x",
      threadSendTargets: [FOREIGN],
    }),
  ).rejects.toThrow(/only in the chat/);
});

test("AGT-262: a listed thread that went to another agent is refused at send time", async () => {
  const { rt, calls } = await routineWithTargets([FOREIGN]);
  await rt.store.create(newAgentJson({ slug: "o", name: "O" }), "");
  await setThread(rt, FOREIGN, "o");
  const out = await threadSend(rt, "s", { source: `src:thread:${FOREIGN}` });
  expect(out).toMatchObject({ refused: expect.stringContaining("belongs to O") });
  expect(calls.some((c) => c.method === "threads.send")).toBe(false);
});

// Lead 02.12 14:02: a routine's findings go into its own agent's matter thread
// (the user's own thread); another agent's thread and messages to people do not.
test("AGT-262 Lead's cases: own matter thread yes; another agent's thread or a message to a person no", async () => {
  const { routineRefusal, saveRoutine } = await import("./routines.ts");
  const { rt, record, routine } = await routineWithTargets([FOREIGN]);
  // 1. The agent's own matter thread on the list: goes.
  expect(await threadSend(rt, "s", { source: `src:thread:${FOREIGN}` })).toEqual({ state: "sent" });
  // 3. A message to a person: a run cannot authorise it (the brief forbids the send too).
  expect(
    routineRefusal(rt, "s", "agents_task_start", {
      authorised: ["reply to the buyer on WhatsApp"],
    }),
  ).toMatch(/cannot authorise outside actions/);
  // 2. A thread of another agent cannot be put on the list, even by the user.
  await rt.store.create(newAgentJson({ slug: "o", name: "O" }), "");
  await setThread(rt, FOREIGN, "o");
  const entry = rt.store.view("s").find((e) => e.kind === "user");
  startTurn(record.agent.frontDesk, entry?.id ?? null);
  await expect(
    saveRoutine(rt, "s", {
      id: routine.id,
      title: routine.title,
      label: routine.label,
      when: { type: "cron", cron: "0 9 * * *", timezone: "Europe/Madrid" },
      brief: "Find new incoming messages about the sale and report them.",
      threadSendTargets: [FOREIGN],
    }),
  ).rejects.toThrow(/belongs to O/);
});

test("routine forward fails immediately on deterministic 4xx send error instead of staying held (P1-6)", async () => {
  const { rt } = await routineWithTargets([FOREIGN]);
  rt.sdk.threads.send = (async () => {
    throw Object.assign(new Error("Thread archived"), { status: 404 });
  }) as typeof rt.sdk.threads.send;
  const out = await threadSend(rt, "s", { source: `src:thread:${FOREIGN}` });
  expect(out).toMatchObject({ refused: expect.stringContaining("Thread archived") });
  expect(routedTask(rt).at(-1)?.state).toBe("failed");
});

// AGT-442 (SPEC v1 B): a send on a reply to a case's card, with no key,
// makes the thread that case's home; the next start of the case goes there.
test("AGT-442: the reply's case teaches the route; a start of that case is sent to its thread", async () => {
  const { rt } = await setup();
  const t = {
    ref: "t_aaaaaa",
    revision: 1,
    title: "Jurado check A",
    state: "done",
    kind: "matter",
    matter: { key: "client a", title: "Client A", uses: 1, lastUseAt: "2026-12-09T10:00:00.000Z" },
    createdAt: "2026-12-09T10:00:00.000Z",
  } as unknown as Task;
  rt.store.require("s").tasks.tasks.push(t);
  const user = rt.store.view("s").find((e) => e.kind === "user") as UserEntry;
  user.replyTo = "t_aaaaaa";
  const out = await threadSend(rt, "s", { source: `src:thread:${FOREIGN}`, key: "бар" });
  expect(out).toEqual({ state: "sent" });
  expect(rt.store.require("s").routes.routes[0]?.keys).toContain("client a");
  expect(rt.store.require("s").routes.routes[0]?.confirmedByUser).toBe(false);
  const { startTask } = await import("./tasks.ts");
  const start = (separate?: boolean) =>
    startTask(rt, "s", {
      title: "More for A",
      brief: "b",
      matter: "Client A",
      where: { mode: "scratch" },
      ...(separate ? { separate } : {}),
    } as never);
  await expect(start()).rejects.toThrow(
    `already has its thread «Продажа бара» (src:thread:${FOREIGN})`,
  );
  // separate: true goes past the case's thread to the usual start checks.
  const other = await start(true).then(
    () => "started",
    (e: Error) => e.message,
  );
  expect(other).not.toContain("already has its thread");
});

// The gap AGT-442 leaves (SPEC v1 «Чего это не ловит»): a reply whose words do
// not name the case still needs a key the model takes from the user's text.
test("AGT-442: a nameless reply to a case's card is still refused without a key", async () => {
  const { rt } = await setup();
  const out = await threadSend(rt, "s", { source: `src:thread:${FOREIGN}` });
  expect(out).toEqual({ refused: expect.stringContaining("key is missing") });
});

test("AGT-591: agents_find and threadSend handle own visible work threads, session-history, case-root, error status, and verifiers", async () => {
  const { rt } = await setup();
  const { find } = await import("./find.ts");
  const { verifierThreads } = await import("./verify.ts");
  const { dropTitleCache } = await import("./route.ts");
  dropTitleCache();

  const ownWorkTask = {
    ref: "t_ownwrk",
    revision: 1,
    title: "Client A case",
    state: "done",
    threadId: "thr_ownwork",
    createdAt: "2026-12-21T10:00:00.000Z",
  } as unknown as Task;
  const ownRoutineTask = {
    ref: "t_ownrtn",
    revision: 1,
    title: "Routine run",
    state: "running",
    threadId: "thr_ownrtn",
    routine: { id: "r_1", run: "run_1", name: "Daily" },
    createdAt: "2026-12-21T10:00:00.000Z",
  } as unknown as Task;
  const ownHiddenTask = {
    ref: "t_ownhid",
    revision: 1,
    title: "Hidden work",
    state: "running",
    threadId: "thr_ownhid",
    createdAt: "2026-12-21T10:00:00.000Z",
  } as unknown as Task;
  rt.store.require("s").tasks.tasks.push(ownWorkTask, ownRoutineTask, ownHiddenTask);
  rt.roles.set("thr_ownwork", { slug: "s", role: "worker", ref: "t_ownwrk" });
  rt.roles.set("thr_ownrtn", { slug: "s", role: "worker", ref: "t_ownrtn" });
  rt.roles.set("thr_ownhid", { slug: "s", role: "worker", ref: "t_ownhid" });
  verifierThreads.add("thr_verif");

  const now = Date.now();
  const pool = [
    {
      id: "thr_hist",
      title: "Продажа бара (history)",
      projectId: "proj_personal",
      visibility: "visible",
      originPluginId: "session-history",
      archivedAt: null,
      deletedAt: null,
      status: "error",
      updatedAt: now,
    },
    {
      id: "thr_caseroot",
      title: "Case root",
      projectId: "proj_personal",
      visibility: "visible",
      originPluginId: "agents",
      archivedAt: null,
      deletedAt: null,
      status: "idle",
      updatedAt: now - 1,
    },
    {
      id: "thr_ownwork",
      title: "Client A case",
      projectId: "proj_personal",
      visibility: "visible",
      originPluginId: "agents",
      archivedAt: null,
      deletedAt: null,
      status: "idle",
      updatedAt: now - 2,
    },
    {
      id: "thr_ownrtn",
      title: "Routine run",
      projectId: "proj_personal",
      visibility: "visible",
      originPluginId: "agents",
      archivedAt: null,
      deletedAt: null,
      status: "idle",
      updatedAt: now - 3,
    },
    {
      id: "thr_ownhid",
      title: "Hidden work",
      projectId: "proj_personal",
      visibility: "hidden",
      originPluginId: "agents",
      archivedAt: null,
      deletedAt: null,
      status: "idle",
      updatedAt: now - 4,
    },
    {
      id: "thr_verif",
      title: "Verifier",
      projectId: "proj_personal",
      visibility: "visible",
      originPluginId: "agents",
      archivedAt: null,
      deletedAt: null,
      status: "idle",
      updatedAt: now - 5,
    },
  ];
  const byId = new Map(pool.map((t) => [t.id, t]));
  rt.sdk.threads.list = (async (a: { offset?: number }) =>
    Number(a.offset ?? 0) > 0 ? [] : pool) as never;
  rt.sdk.threads.get = (async (a: { threadId: string }) => {
    const found = byId.get(a.threadId);
    if (!found) throw new Error("404");
    return found;
  }) as never;

  try {
    const found = await find(rt, "s", { kinds: ["thread"] });
    const byHandle = new Map(found.map((r) => [r.handle, r]));
    expect(byHandle.get("src:thread:thr_hist")).toMatchObject({
      sendable: true,
      whyNot: null,
      note: "error",
    });
    expect(byHandle.get("src:thread:thr_caseroot")).toMatchObject({
      sendable: true,
      whyNot: null,
    });
    expect(byHandle.get("src:thread:thr_ownwork")).toMatchObject({
      sendable: false,
      whyNot: "Your own work thread (t_ownwrk) — continue it with agents_task_tell.",
    });
    expect(byHandle.has("src:thread:thr_ownrtn")).toBe(false);
    expect(byHandle.has("src:thread:thr_ownhid")).toBe(false);
    expect(byHandle.get("src:thread:thr_verif")).toMatchObject({
      sendable: false,
      whyNot: "That thread belongs to a plugin, not to the user.",
    });

    // threadSend to own visible work thread returns the agents_task_tell hint and creates no task.route.
    const ownOut = await threadSend(rt, "s", { source: "src:thread:thr_ownwork", key: "бар" });
    expect(ownOut).toEqual({
      refused: "Your own work thread (t_ownwrk) — continue it with agents_task_tell.",
    });
    expect(routedTask(rt)).toHaveLength(0);

    // threadSend to visible session-history thread with status === "error" succeeds.
    const histOut = await threadSend(rt, "s", { source: "src:thread:thr_hist", key: "бар" });
    expect(histOut).toEqual({ state: "sent" });
    expect(routedTask(rt)).toHaveLength(1);
  } finally {
    verifierThreads.delete("thr_verif");
    dropTitleCache();
  }
});
