// AGT-606: what a routine's own send does at the edges: mixed groups at dispatch, two copies
// of one send, the bounds of the owner's say, and routines without approved sections.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineCli } from "@get-bb/plugin-sdk";
import { threadAsk } from "./ask.ts";
import { type CaseWorld, caseWorld, HANDLE, TITLE } from "./caseFakes.ts";
import { moreCommands } from "./cliMore.ts";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { sha256 } from "./ids.ts";
import { pushInbox } from "./inbox.ts";
import { decisionRevision } from "./probeClassify.ts";
import {
  approvedRunEvents,
  cachedProbes,
  loadProbes,
  probeRunSettled,
  saveProbes,
  setProbeApproval,
  sweepProbes,
} from "./probes.ts";
import { dropTitleCache, ownSendProblem, threadSend, trackRoute } from "./route.ts";
import { bindProbe, saveRoutine, scopeHashOf, settleRun } from "./routines.ts";
import { Runtime } from "./runtime.ts";
import {
  eventOutcomesProblem,
  recordNone,
  resolveSend,
  sendDispatch,
  sendStatus,
  submitSend,
  sweepSends,
} from "./send.ts";
import { change, look, markLine } from "./sendStore.ts";
import { newAgentJson, Store } from "./store.ts";
import type { EventRowLike } from "./turns.ts";
import type { Task } from "./types.ts";

const T = "thr_alpha";
const RUN = "thr_run1";
type Text = { type: string; text?: string };
type Row = {
  id: string;
  initiator?: string;
  originPluginId: string | null;
  senderThreadId: string | null;
  content: Text[];
};

const clean: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  setSystemTime();
  while (clean.length) await clean.pop()?.();
});

/** A running routine run beside one open thread; `answer` is what BB says to a send. */
async function world(sections = true) {
  setSystemTime(new Date("2026-03-10T12:00:00Z"));
  dropTitleCache();
  const space = await mkdtemp(join(tmpdir(), "send-"));
  const file = join(space, "text.txt");
  await writeFile(file, "Blue signal");
  const rows: EventRowLike[] = [];
  const queue: Row[] = [];
  const sent: Text[][] = [];
  const on = {
    answer: async (_input: Text[]): Promise<unknown> => ({}),
    queue: async (): Promise<unknown> => queue,
    section: "sec_blue",
  };
  const push = (type: string, data: unknown, turnId?: string) =>
    rows.push({
      seq: rows.length + 1,
      type,
      createdAt: Date.now(),
      scope: turnId ? { kind: "turn", turnId } : { kind: "thread" },
      data,
    });
  const thread = (id: string) => ({
    id,
    title: "Alpha",
    projectId: "proj_personal",
    sectionId: on.section,
    environmentId: "env_1",
    providerId: "first",
    visibility: "visible",
    status: "idle",
    parentThreadId: null,
    originPluginId: null,
  });
  const { rt, root } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => thread(threadId),
      defaultExecutionOptions: async () => ({ permissionMode: "auto", model: "one" }),
      send: async ({ input }: { input: Text[] }) => {
        sent.push(input);
        await on.answer(input);
        return { delivery: "sent", messageSequence: rows.length };
      },
      events: {
        list: async ({ afterSeq, order }: { afterSeq?: string; order?: string }) => {
          const page = rows.filter((r) => r.seq > Number(afterSeq ?? 0));
          return (order === "desc" ? page.reverse() : page).slice(0, 100);
        },
      },
      queuedMessages: { list: () => on.queue() },
      list: async ({ offset }: { offset?: number }) => (offset ? [] : [thread(T)]),
      search: async () => ({ active: { results: [] } }),
    },
    {
      threadSections: { list: async () => [{ id: "sec_blue", name: "Blue" }] },
      environments: { get: async () => ({ id: "env_1", hostId: "host_1", path: space }) },
      providers: {
        list: async () => [],
        models: async () => ({ models: [{ model: "one", id: "one", isDefault: true }] }),
      },
    },
  );
  clean.push(async () => {
    rt.dispose();
    await Promise.all([root, space].map((p) => rm(p, { recursive: true, force: true })));
  });
  rt.timers.set = () => {};
  rt.targetQuota = async () => ({ state: "free" });
  await userTurn(rt.store, "s", "Watch the signals.");
  const saved = await saveRoutine(rt, "s", {
    title: "Signals",
    label: "Daily",
    when: { type: "cron", cron: "0 9 * * *", timezone: "UTC" },
    brief: "Report new signals.",
    confirmed: true,
    ...(sections ? { sendSections: [{ section: "sec_blue" }] } : {}),
  });
  if (!("id" in saved)) throw new Error(JSON.stringify(saved));
  const rec = rt.store.require("s");
  const r = rec.routines.routines[0];
  if (!r) throw new Error("no routine");
  rec.tasks.tasks.push({
    ref: "t_run001",
    threadId: RUN,
    title: "Signals",
    revision: 1,
    state: "running",
    kind: "text",
    createdAt: new Date().toISOString(),
    routine: { id: r.id, title: r.title, rev: r.rev, run: "rr_00000001", report: "always" },
  } as unknown as Task);
  rt.roles.set(RUN, { slug: "s", role: "worker", ref: "t_run001" });
  const request = (input: Text[]) => {
    const requestId = `req_${rows.length + 1}`;
    push("client/turn/requested", { originPluginId: "agents", requestId, input });
    return requestId;
  };
  const hook = (messages: Partial<Row>[], patch: Record<string, unknown> = {}) =>
    sendDispatch(rt, {
      thread: thread(T),
      attempt: "start-turn",
      input: { text: "", blocks: [] },
      requestedExecution: { providerId: "first", model: "one", permissionMode: "auto" },
      queuedMessages: messages,
      ...patch,
    } as never);
  return {
    rt,
    r,
    rows,
    queue,
    sent,
    on,
    request,
    hook,
    refuse: (requestId: string) => push("client/turn/rejected", { requestId, reason: "No" }),
    start: () => push("turn/started", {}, `turn_${rows.length}`),
    sweep: () => sweepSends(rt),
    submit: (key = "one", events: string[] = [], by = RUN) =>
      submitSend(rt, by, { key, file, to: T, events }),
    status: (key = "one") => sendStatus(rt, undefined, "s", { key }),
    resolve: (id: string, how: "arrived" | "resend" | "drop") =>
      resolveSend(rt, undefined, "s", id, how, "Looked"),
  };
}
const later = (minutes: number) => setSystemTime(new Date(Date.now() + minutes * 60_000));

test("dispatch: a person's message beside a send is theirs, a quoted mark is no send", async () => {
  const w = await world();
  await w.submit();
  await w.sweep();
  const content = w.sent[0] ?? [];
  const own: Row = { id: "q1", originPluginId: "agents", senderThreadId: RUN, content };
  const plain = [{ type: "text", text: "Mine" }];
  const person = {
    initiator: "user",
    originPluginId: null,
    senderThreadId: null,
    content: plain,
  };
  expect(await w.hook([own])).toEqual({ action: "proceed" });
  // Not refused, and not waved through either: the other rules still judge the group.
  expect(await w.hook([own, person])).toBeNull();
  expect(await w.hook([{ ...person, senderThreadId: "thr_other", content }])).toBeNull();
  // BB's own line about the sender is not a change of the text; one mark twice is.
  const led = [
    { type: "text", text: `[bb message from thread:${RUN}]\n\n${content[0]?.text ?? ""}` },
  ];
  expect(await w.hook([{ ...own, content: led }])).toEqual({ action: "proceed" });
  expect((await w.hook([own, { ...own, id: "q2" }]))?.action).toBe("reject");
  // Another thread's or plugin's words have no approval to borrow; BB's own notice needs none.
  const other = { ...person, senderThreadId: "thr_other" };
  expect((await w.hook([own, other]))?.action).toBe("reject");
  expect((await w.hook([own, { ...person, originPluginId: "another" }]))?.action).toBe("reject");
  expect(await w.hook([own, { ...other, initiator: "system" }])).toBeNull();
  // Neither an agent that BB does not name nor a plugin's own «system» message is one of those.
  const plugin = { ...other, initiator: "system", originPluginId: "another" };
  for (const row of [{ ...person, initiator: "agent" }, plugin])
    expect((await w.hook([own, row]))?.action).toBe("reject");
  // A desk's message may quote a mark, made up or real: only the plugin's own last line is one.
  for (const quote of ["<send-attempt>example</send-attempt>", content[0]?.text ?? ""]) {
    const text = `The user wrote:\n\n${quote}\n\nThe answer goes to the user.`;
    const desk = { ...own, senderThreadId: "thr_fd", content: [{ type: "text", text }] };
    expect(await w.hook([desk])).toBeNull();
  }
  // The plugin's own message that ends with a mark nobody knows is refused, its run gone or not.
  const lost = "<send-attempt>00000000-0000-4000-8000-000000000000</send-attempt>";
  const ending = (text: string) => ({
    ...own,
    senderThreadId: "thr_gone",
    content: [{ type: "text", text }],
  });
  expect((await w.hook([ending(`Blue signal\n\n${lost}\n`)]))?.action).toBe("reject");
  expect((await w.hook([ending(`Blue signal\n\n${lost}`), person]))?.action).toBe("reject");
  // Quoted inside the text, at the end of a sentence, or by somebody else, it is ordinary text.
  for (const text of [`Look:\n\n${lost}\n\nWhat is it?`, `What is ${lost}`])
    expect(await w.hook([ending(text)])).toBeNull();
  expect(await w.hook([{ ...ending(`Look:\n${lost}`), originPluginId: null }])).toBeNull();
  const longer = [...content, { type: "text", text: "And more" }];
  expect((await w.hook([{ ...own, content: longer }]))?.action).toBe("reject");
  const elsewhere = { environment: { id: "env_2", hostId: "host_2" } };
  expect((await w.hook([own], elsewhere))?.action).toBe("reject");
  expect((await w.status()).state).toBe("sending");
  // AGT-629: an old send whose own thread was gone expected no sender. A later message with no
  // sender thread (the user's words, passed on) that quotes its mark is not that send.
  const old = "12345678-0000-4000-8000-000000000001";
  const at = Date.now() - 1000;
  const none = { environment: null, provider: null, model: null, mode: null };
  change(w.rt.store, (db) => {
    const proof = { routine: "r_x", rev: 1, run: "rr_x", task: "t_x", scope: "x" };
    db.add({
      id: "send_old",
      slug: "s",
      key: "old",
      text: "Original",
      hash: sha256("Original"),
      target: { id: "thr_other" },
      openKey: null,
      work: null,
      events: [],
      proof: { ...proof, sender: "thr_gone", to: "thr_other" },
      now: at,
    });
    const payload = sha256(`Original\n\n${markLine(old)}`);
    db.addAttempt({
      send: "send_old",
      thread: "thr_other",
      n: 1,
      mark: old,
      intentSeq: 0,
      expect: { sender: null, payload, ...none },
      now: at,
    });
    const attempt = db.attemptOfMark(old);
    if (attempt) db.endAttempt(attempt, "started", at);
    db.setState("send_old", "delivered", at);
  });
  const passedOn = `The user wrote:\n\nWhat does this line mean?\n${markLine(old)}\n\nThe answer goes to the user.`;
  const typed = { ...own, senderThreadId: null, content: [{ type: "text", text: passedOn }] };
  expect(await w.hook([{ ...typed, initiator: "user" }])).toBeNull();
});

test("a second copy waits for proof: an unknown queue, a refusal of a message still queued", async () => {
  const w = await world();
  w.on.answer = async () => {
    throw new Error("connection lost");
  };
  const { id } = await w.submit();
  await w.sweep();
  later(3);
  await w.sweep();
  const queue = w.on.queue;
  w.on.queue = async () => {
    throw Object.assign(new Error("not found"), { status: 404 });
  };
  await expect(w.resolve(id, "resend")).rejects.toMatchObject({ code: "unsafe_resend" });
  w.on.queue = queue;
  const content = w.sent[0] ?? [];
  w.queue.push({ id: "q1", originPluginId: "agents", senderThreadId: RUN, content });
  w.refuse(w.request(content));
  await expect(w.resolve(id, "resend")).rejects.toMatchObject({ code: "unsafe_resend" });
  // It left the queue as a second request: its start is the delivery, not the first refusal.
  w.queue.length = 0;
  w.request(content);
  w.start();
  await w.sweep();
  expect((await w.status()).state).toBe("delivered");
  expect(w.sent).toHaveLength(1);
});

test("a run keeps the rules it started with, for its desk's wake and for a later run's replay", async () => {
  const w = await world();
  const at = { id: T, sectionId: "sec_blue" };
  const mine = { id: w.r.id, rev: w.r.rev, run: "rr_00000001" };
  const older = { ...mine, run: "rr_00000000", ownSends: true as const };
  const problem = (routine: typeof mine) => ownSendProblem(w.rt, "s", { routine }, at);
  expect(problem(older)).toBeNull();
  await w.submit();
  expect(problem(mine)).toMatch(/already sent/);
  // A later run may not hand in the send once the thread is out of reach; the first may look.
  const task = w.rt.store.require("s").tasks.tasks[0];
  if (!task?.routine) throw new Error("no run");
  w.on.section = "sec_gold";
  expect((await w.submit()).state).toBe("queued");
  task.routine.run = "rr_00000002";
  await expect(w.submit()).rejects.toMatchObject({ code: "forbidden" });
  expect(look(w.rt.store.root, (db) => db.sentBy("s", "rr_00000002"))).toBe(false);
  // The sections are gone: runs of that time get no older rights, later ones do.
  delete w.r.sendSections;
  w.r.rev += 1;
  w.r.scopeHash = scopeHashOf(w.r);
  expect(problem(mine)).toMatch(/already sent/);
  expect(problem(older)).toMatch(/edited or stopped/);
  expect(problem({ ...mine, rev: w.r.rev, run: "rr_00000003" })).toBeNull();
  task.routine.probe = true;
  task.routine.run = "rr_00000001";
  const plain = { senderThreadId: RUN, content: [{ type: "text", text: "Plain" }] };
  expect((await w.hook([plain]))?.action).toBe("reject");
});

test("a desk message behind a send says until when, and is written down before it goes", async () => {
  const w = await world();
  await w.submit();
  await userTurn(w.rt.store, "s", "Alpha: my own words");
  const args = { source: `src:thread:${T}`, key: "Alpha" };
  const held = await threadSend(w.rt, "s", args);
  expect(held).toMatchObject({
    state: "held",
    note: expect.stringMatching(/2026-03-11 .*given up/),
  });
  const task = w.rt.store.require("s").tasks.tasks.find((t) => t.route);
  if (!task?.route) throw new Error("no desk message");
  await w.sweep();
  w.request(w.sent[0] ?? []);
  w.start();
  let kept: Task | undefined;
  w.on.answer = async () => {
    const file = JSON.parse(await readFile(join(w.rt.store.root, "s", "tasks.json"), "utf8"));
    kept = file.tasks.find((t: Task) => t.ref === task.ref);
  };
  await w.sweep();
  expect(w.sent).toHaveLength(2);
  expect(kept?.route).toMatchObject({ held: false, deliverySeq: null });
  // As a restart finds it when BB never took it: a doubt with an end, and no second copy.
  Object.assign(task.route, structuredClone(kept?.route));
  await trackRoute(w.rt, "s", task);
  later(3);
  w.queue.push({
    id: "q1",
    originPluginId: "agents",
    senderThreadId: null,
    content: w.sent[1] ?? [],
  });
  await trackRoute(w.rt, "s", task);
  expect(task.state).toBe("queued");
  w.queue.length = 0;
  const twin = structuredClone(task);
  await trackRoute(w.rt, "s", task);
  expect(task.state as string).toBe("failed");
  await w.sweep();
  expect(w.sent).toHaveLength(2);
  // One that leaves BB's queue for the thread while both are read has started.
  w.on.queue = async () => {
    w.request(w.sent[1] ?? []);
    w.start();
    return [];
  };
  await trackRoute(w.rt, "s", twin);
  expect(twin.state).toBe("running");
});

test("a held question of a run's wake does not follow its thread out of the section", async () => {
  const w = await world();
  await w.submit();
  const run = w.rt.store.require("s").tasks.tasks[0];
  if (!run?.routine) throw new Error("no run");
  // The wake of an earlier run of the same routine, which sent nothing itself.
  run.routine.run = "rr_00000000";
  startTurn(w.rt.store.require("s").agent.frontDesk, "wake:t_run001:1");
  const asked = await threadAsk(w.rt, "s", { source: `src:thread:${T}`, question: "What is new?" });
  expect(asked).toMatchObject({ state: "held" });
  await w.sweep();
  w.request(w.sent[0] ?? []);
  w.start();
  w.on.section = "sec_gold";
  await w.sweep();
  expect(w.sent).toHaveLength(1);
  const ask = w.rt.store.require("s").tasks.tasks.find((t) => t.route);
  expect(ask?.result?.text).toMatch(/not in a section/);
});

test("two copies: a late start of the first settles the send and voids the second", async () => {
  const w = await world();
  w.on.answer = async () => {
    throw new Error("connection lost");
  };
  const { id } = await w.submit();
  await w.sweep();
  later(3);
  await w.sweep();
  expect((await w.status()).state).toBe("uncertain");
  await w.resolve(id, "resend");
  await w.sweep();
  expect(w.sent).toHaveLength(2);
  w.request(w.sent[0] ?? []);
  w.start();
  await w.sweep();
  expect(await w.status()).toMatchObject({ state: "delivered", attempts: 2 });
  const second = { originPluginId: "agents", senderThreadId: RUN, content: w.sent[1] ?? [] };
  expect((await w.hook([second]))?.action).toBe("reject");
});

test("the owner drops nothing on its way and gets no sixth copy", async () => {
  const w = await world();
  w.on.answer = async () => {
    throw new Error("connection lost");
  };
  const { id } = await w.submit();
  for (let n = 1; n <= 5; n++) {
    await w.sweep();
    expect(w.sent).toHaveLength(n);
    await expect(w.resolve(id, "drop")).rejects.toMatchObject({ code: "refused" });
    later(3);
    await w.sweep();
    expect((await w.status()).state).toBe("uncertain");
    if (n < 5) await w.resolve(id, "resend");
  }
  await expect(w.resolve(id, "resend")).rejects.toMatchObject({ code: "refused" });
  await w.sweep();
  expect(w.sent).toHaveLength(5);
});

test("no right without approved sections, nor into another agent's thread", async () => {
  const plain = await world(false);
  await expect(plain.submit()).rejects.toMatchObject({ code: "forbidden" });
  const row = {
    originPluginId: null,
    senderThreadId: RUN,
    content: [{ type: "text", text: "As before" }],
  };
  expect(await plain.hook([row])).toBeNull();
  const w = await world();
  await w.rt.store.create(newAgentJson({ slug: "peer", name: "Peer" }), "");
  w.rt.store.bindings.threads[T] = { agent: "peer" } as never;
  await expect(w.submit()).rejects.toMatchObject({ code: "forbidden" });
});

const E = ["inbox:signals#one@1", "inbox:signals#two@1", "inbox:signals#three@1"] as const;
/** The same world, its run started by a probe with three approved messages. */
async function probeWorld() {
  const w = await world();
  const { rt, r } = w;
  r.requireEventOutcomes = true;
  r.scopeHash = scopeHashOf(r);
  const task = rt.store.task("s", "t_run001") as Task;
  Object.assign(task, {
    provider: "first",
    model: "one",
    where: { mode: "scratch" },
    eventCursor: 0,
    sources: [],
    attachments: [],
    authorised: [],
    brief: "Report new signals.",
  });
  Object.assign(task.routine ?? {}, { probe: true });
  await bindProbe(rt, "s", {
    routine: r.id,
    probe: {
      trigger: { rules: ["Any signal"], mode: "on", model: "codex/one" },
      sources: [{ kind: "inbox", name: "signals" }],
      everyMinutes: 1,
    },
  });
  await setProbeApproval(rt, "s", r.id, true, "all", Date.now());
  const p = (await loadProbes(rt, "s")).probes[0];
  if (!p?.trigger) throw new Error("no probe");
  p.pending = {
    run: "rr_00000001",
    task: task.ref,
    cursorAfter: {},
    seenAdd: [],
    firedAt: new Date().toISOString(),
    approval: {
      key: "approval",
      revision: decisionRevision(rt, "s", p, r.title, p.trigger),
      events: [...E],
    },
  };
  await saveProbes(rt, "s");
  await rt.store.saveTasks("s");
  await rt.store.saveRoutines("s");
  return { ...w, task };
}

test("outcomes: one of two that already has another is refused whole; the first record stays", async () => {
  const { rt, task } = await probeWorld();
  const none = (events: readonly string[] | "all", reason = "Known already.") =>
    recordNone(rt, RUN, { events, reason });
  expect(await eventOutcomesProblem(rt, "s", task)).toContain("for 3 message");
  expect(await none([E[0]])).toEqual({ kind: "none", count: 1 });
  await expect(none([E[1], E[0]], "Another reason.")).rejects.toMatchObject({
    code: "event_claimed",
  });
  await expect(none([E[1], "inbox:signals#four@1"])).rejects.toMatchObject({ code: "forbidden" });
  expect(await eventOutcomesProblem(rt, "s", task)).toContain("for 2 message");
  // The same words again change nothing and fill the rest.
  expect(await none("all")).toEqual({ kind: "none", count: 3 });
  expect(await eventOutcomesProblem(rt, "s", task)).toBeNull();
});

test("outcomes: a run that ends right after a start is counted, not refused for an unread file", async () => {
  const { rt } = await probeWorld();
  await recordNone(rt, RUN, { events: "all", reason: "Known already." });
  rt.dispose();
  const store = new Store(rt.store.root);
  await store.claimWriter();
  await store.loadAll();
  const next = new Runtime(rt.bb, store, rt.roles, rt.settings);
  clean.push(async () => next.dispose());
  expect(cachedProbes(next, "s")).toBeNull();
  expect(await eventOutcomesProblem(next, "s", store.task("s", "t_run001") as Task)).toBeNull();
});

test("outcomes: a long report with none recorded fails the run, and its note says why", async () => {
  const { rt, task } = await probeWorld();
  const rec = rt.store.require("s");
  rec.routines.runs.push({
    id: "rr_00000001",
    routine: task.routine?.id ?? "",
    rev: 1,
    slot: "one",
    cause: "probe",
    scheduledFor: null,
    firedAt: new Date().toISOString(),
    task: task.ref,
    status: "running",
    note: null,
    started: true,
  });
  rt.onRoutineSettled = (slug, t) => settleRun(rt, slug, t);
  const scope = { kind: "turn", turnId: "turn_1" };
  const text = `STATUS: done\n${"A long report. ".repeat(60)}`;
  const history = [
    { seq: 1, type: "turn/started", scope, data: {} },
    { seq: 2, type: "item/completed", scope, data: { item: { type: "agentMessage", text } } },
    { seq: 3, type: "turn/completed", scope, data: { status: "completed" } },
  ];
  Object.assign(rt.sdk.threads.events, {
    list: async ({ afterSeq }: { afterSeq?: string }) =>
      history.filter((x) => x.seq > Number(afterSeq ?? 0)),
  });
  await rt.store.run("s", () => rt.processThread("s", RUN));
  expect(task.state).toBe("failed");
  expect(rec.routines.runs[0]).toMatchObject({
    status: "failed",
    note: expect.stringContaining("No outcome recorded for 3 message(s)."),
  });
  expect(task.result?.text).toContain("A long report.");

  // The batch is settled. A later turn of a run that ended well owes nothing more.
  const [p] = (await loadProbes(rt, "s")).probes;
  const [run] = rec.routines.runs;
  if (!p || !run) throw new Error("no run");
  p.pending = null;
  task.state = "running";
  expect(await eventOutcomesProblem(rt, "s", task)).toContain("could not be checked");
  run.status = "reported";
  expect(await eventOutcomesProblem(rt, "s", task)).toBeNull();
});

/** A run that the probe itself starts on `n` new inbox items; the brief is what its thread got. */
async function firedRun(n: number, sections: boolean, name = "item") {
  const w = await world(sections);
  const { rt, r } = w;
  rt.store.require("s").tasks.tasks.length = 0;
  Object.assign(rt.settings, { defaultWorkerProvider: "first", defaultWorkerModel: "one" });
  const briefs: string[] = [];
  rt.sdk.threads.spawn = (async (a: { input: Text[] }) => {
    briefs.push(a.input.map((i) => i.text ?? "").join("\n"));
    return { id: "thr_run2" };
  }) as never;
  rt.classify = async () => ({
    text: '{"decision":"run","evidence":[{"id":"m1","rule":1}],"why":"a signal"}',
    model: "fake",
    ms: 1,
  });
  await bindProbe(rt, "s", {
    routine: r.id,
    probe: {
      trigger: { rules: ["Any signal"], mode: "on", model: "codex/one" },
      sources: [{ kind: "inbox", name: "signals" }],
      everyMinutes: 1,
    },
  });
  await setProbeApproval(rt, "s", r.id, true, "all", Date.now());
  const items = Array.from({ length: n }, (_, i) =>
    JSON.stringify({
      key: `${name}-${i + 1}`,
      text: `Signal ${i + 1}`,
      chat: "Blue",
      from: "Alex",
    }),
  );
  await pushInbox(rt.store.root, "signals", items.join("\n"), Date.now());
  for (let i = 0; i < 6 && !briefs.length; i++) {
    later(2);
    await sweepProbes(rt, Date.now());
  }
  const task = rt.store.require("s").tasks.tasks[0];
  if (!task || !briefs[0]) throw new Error("no run");
  task.state = "running";
  const block = /<routine-trigger>[\s\S]*<\/routine-trigger>/.exec(briefs[0])?.[0] ?? "";
  return { ...w, task, brief: briefs[0], block: block.replace(/DATA_\w+/g, "DATA_0") };
}

/** Ids so long that twenty of them alone pass the limit of a run's data. */
const LONG = `item-${"x".repeat(90)}`;

test("a run's brief names every message by the id its commands take", async () => {
  const w = await firedRun(20, true, LONG);
  const approved = approvedRunEvents(w.rt, "s", w.task) ?? [];
  expect(approved).toHaveLength(20);
  const lines = w.block.split("\n");
  expect(lines.filter((l) => approved.includes(l))).toEqual([...approved]);
  const [first = "", second = ""] = lines.filter((l) => /^\S+#\S+@\d+$/.test(l));
  expect((await w.submit("one", [first], "thr_run2")).state).toBe("queued");
  const none = { events: [second], reason: "Known already." };
  expect(await recordNone(w.rt, "thr_run2", none)).toEqual({ kind: "none", count: 1 });
});

test("without sections a run's brief stays as it was", async () => {
  // The hashes were taken before AGT-606 named the ids: a short batch, and one that is cut.
  const short = await firedRun(2, false);
  expect(short.block).toContain("ids: inbox:signals|item-1, inbox:signals|item-2\nclassifier:");
  expect(sha256(short.block)).toBe(
    "34a3bc2cd96c5ab9155ab6627c7885c9ecc93b28102b9f6e869a1c7ff1cf118b",
  );
  const long = await firedRun(20, false, LONG);
  expect(long.block).toContain("(cut)");
  expect(sha256(long.block)).toBe(
    "f23916a6c144ee5574f55b57f0bb7fefa48e01ca8509b59e4bda57d52298e292",
  );
});

test("a question keeps the run's batch; answered after an edit, the run may do nothing new", async () => {
  const { rt, r, task } = await firedRun(2, true);
  const batch = approvedRunEvents(rt, "s", task);
  expect(batch).toHaveLength(2);
  task.state = "needs_you";
  task.needsYou = {
    type: "question",
    text: "Which one?",
    interactionId: null,
    since: new Date().toISOString(),
  };
  // Neither its own settling nor the probe's next checks take the batch away.
  await probeRunSettled(rt, "s", task);
  later(10);
  await sweepProbes(rt, Date.now());
  expect(approvedRunEvents(rt, "s", task)).toBeNull();
  task.state = "running";
  task.needsYou = null;
  expect(approvedRunEvents(rt, "s", task)).toEqual(batch);
  r.rev += 1;
  const none = recordNone(rt, "thr_run2", { events: "all", reason: "Known already." });
  await expect(none).rejects.toMatchObject({ code: "forbidden" });
});

test("the older commands refuse a routine with sections and store nothing", async () => {
  const w = await caseWorld();
  clean.push(async () => w.rt.dispose());
  Object.assign(w.rt.settings, { defaultWorkerProvider: "first", defaultWorkerModel: "one" });
  const cli = defineCli({ name: "agents", summary: "t", commands: moreCommands(w.rt, (s) => s) });
  const run = (args: string[], threadId?: string) =>
    cli.run(["routine", ...args], {
      signal: new AbortController().signal,
      ...(threadId ? { threadId } : {}),
    } as never);
  w.add("thr_root");
  await w.save(["thr_root"]);
  w.threads.get("thr_root")!.archivedAt = 1;
  const [routine] = w.store.require("s").routines.routines;
  if (!routine) throw new Error("no routine");
  routine.sendSections = [{ section: "sec" }] as never;
  routine.scopeHash = scopeHashOf(routine);
  const all = (x: CaseWorld) => JSON.stringify([x.journal((j) => j), routine, x.spawns, x.sends]);
  const before = all(w);
  const open = ["case-open", "s", "case-0001", "--title", TITLE, "--username", HANDLE];
  for (const [args, by] of [
    [["case-step", "--file", "/nowhere.json"], "thr_run"],
    [["case-thread", "case-0001", "--source", "1", "--event", "10|1"], "thr_run"],
    [open, "thr_run"],
    // From the terminal the routine is the one whose updates wait.
    [open, undefined],
  ] as const) {
    const r = await run([...args], by);
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr).toMatch(/`bb agents thread-send`.*`bb agents event-outcome`/);
  }
  expect(all(w)).toBe(before);
});
