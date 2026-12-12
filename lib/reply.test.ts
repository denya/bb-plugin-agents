// Replies to an earlier message: the quote, the work it continues, the
// front-desk lines, and chat.send end to end on a fake SDK.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import {
  canQuote,
  QUOTE_MAX,
  quoteCut,
  quoteOf,
  replyLine,
  SWIPE_REPLY_PX,
  shownBefore,
  swipeAxis,
  swipeOffset,
  turnOfKeys,
  turnWork,
  workOf,
} from "./reply.ts";
import { buildFrontDeskInput } from "./stateblock.ts";
import { newAgentJson } from "./store.ts";
import type { AgentEntry, PublicEntry, Task, TaskEntry, UserEntry } from "./types.ts";

const task = (ref: string, extra: Partial<Task> = {}): Task =>
  ({ ref, title: `Task ${ref}`, state: "done", ...extra }) as Task;

const user = (id: string, extra: Partial<UserEntry> = {}): UserEntry => ({
  id,
  ts: "2026-11-29T10:00:00.000Z",
  kind: "user",
  text: "hello",
  clientKey: "ck_aaaaaaaaaaaaaaaa",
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
  ...extra,
});

const agentMsg = (id: string, about?: string): AgentEntry => ({
  id,
  ts: "2026-11-29T10:01:00.000Z",
  kind: "agent",
  text: "The accountant answered.\n::agents-vis v_1\nSee above.",
  ...(about ? { about } : {}),
});

const card = (id: string, ref: string, text = "B is cheapest"): TaskEntry => ({
  id,
  ts: "2026-11-29T10:02:00.000Z",
  kind: "task",
  task: ref,
  thread: null,
  event: "result",
  title: "Compare quotes",
  model: "m",
  text,
});

test("quotes keep one line of text, at most QUOTE_MAX, without vis markers", () => {
  expect(quoteOf(agentMsg("c_000002"))).toEqual({
    by: "agent",
    label: "",
    text: "The accountant answered. See above.",
  });
  const long = quoteOf(user("c_000001", { text: "x".repeat(QUOTE_MAX + 50) }));
  expect(long?.text.length).toBe(QUOTE_MAX);
  expect(long?.text.endsWith("…")).toBe(true);
  expect(quoteOf(card("c_000003", "t_aaaaaa"))).toEqual({
    by: "task",
    label: "Compare quotes",
    text: "B is cheapest",
  });
  const fromAgent = user("c_000004", {
    sender: {
      kind: "agent",
      slug: "manetes",
      exchange: { id: "x", asker: "s", depth: 1, chain: [] },
    },
  });
  expect(quoteOf(fromAgent)).toMatchObject({ by: "relay", label: "manetes" });
});

test("status lines and notices cannot be quoted", () => {
  const started = {
    ...card("c_000005", "t_aaaaaa"),
    event: "started",
    text: undefined,
  } as TaskEntry;
  expect(canQuote(started)).toBe(false);
  const notice: PublicEntry = {
    id: "c_000006",
    ts: "",
    kind: "notice",
    level: "info",
    text: "The agent was stopped.",
  };
  expect(canQuote(notice)).toBe(false);
  expect(quoteOf(notice)).toBeNull();
});

test("the work of a message: card → its task, agent → about, user → its reply target", () => {
  const tasks = [task("t_aaaaaa"), task("t_bbbbbb")];
  expect(workOf(card("c_000003", "t_aaaaaa"), tasks)).toBe("t_aaaaaa");
  expect(workOf(agentMsg("c_000002", "t_bbbbbb"), tasks)).toBe("t_bbbbbb");
  expect(workOf(agentMsg("c_000002"), tasks)).toBeNull();
  expect(workOf(user("c_000001", { replyTo: "t_aaaaaa" }), tasks)).toBe("t_aaaaaa");
  // A task that no longer exists is no target.
  expect(workOf(card("c_000003", "t_gone00"), tasks)).toBeNull();
});

test("an agent message is about its turn's wake, reply target, or the one task it started", () => {
  const tasks = [
    task("t_aaaaaa", { turn: "c_000010" }),
    task("t_bbbbbb", { turn: "c_000011" }),
    task("t_cccccc", { turn: "c_000011" }),
  ];
  expect(turnWork("wake:t_bbbbbb:2", undefined, tasks)).toBe("t_bbbbbb");
  expect(turnWork("wake:t_zzzzzz:2", undefined, tasks)).toBeNull();
  expect(turnWork("c_000012", user("c_000012", { replyTo: "t_cccccc" }), tasks)).toBe("t_cccccc");
  expect(turnWork("c_000010", user("c_000010"), tasks)).toBe("t_aaaaaa");
  // Two tasks started in one turn: a reply to its message cannot pick one.
  expect(turnWork("c_000011", user("c_000011"), tasks)).toBeNull();
  expect(turnWork(null, undefined, tasks)).toBeNull();
});

test("the front desk gets Reply target and the quoted message", () => {
  const line = replyLine(
    { by: "agent", label: "", text: "The accountant answered." },
    "2026-11-29T10:01:00.000Z",
  );
  expect(line).toBe("Replying to your message (2026-11-29 10:01 UTC): «The accountant answered.»");
  expect(replyLine({ by: "task", label: "Compare quotes", text: "B" }, null)).toBe(
    "Replying to the result card «Compare quotes»: «B»",
  );
  const agent = newAgentJson({ slug: "s", name: "S" });
  agent.frontDesk.historySentForGeneration = agent.frontDesk.generation;
  const built = buildFrontDeskInput({
    agent,
    entries: [],
    tasks: [],
    tailEntries: 0,
    now: Date.now(),
    sender: { kind: "user" },
    replyToRef: "t_aaaaaa",
    replyQuote: line,
    attachments: [],
    correlationKey: "k",
    wakeRef: null,
    userText: "ok",
    agentOnly: true,
  });
  const state = built.items.map((i) => i.text).join("\n");
  expect(state).toContain(`Reply target: t_aaaaaa\n${line}`);
});

test("swipe: the axis is fixed after 8 px; only a sideways drag to the left is a reply", () => {
  expect(swipeAxis(-5, 1)).toBeNull();
  expect(swipeAxis(-30, 2)).toBe("x");
  expect(swipeAxis(30, 0)).toBe("y");
  expect(swipeAxis(-30, -40)).toBe("y");
  expect(swipeAxis(2, 12)).toBe("y");
  expect(swipeOffset(-30)).toBe(-30);
  expect(swipeOffset(20)).toBe(0);
  expect(swipeOffset(-500)).toBeLessThanOrEqual(-SWIPE_REPLY_PX);
  expect(swipeOffset(-500)).toBe(-72);
});

test("cards the chat shows as messages can be quoted, also without text", () => {
  const filesOnly = { ...card("c_000007", "t_aaaaaa"), text: "" } as TaskEntry;
  expect(canQuote(filesOnly)).toBe(true);
  const question = {
    ...card("c_000008", "t_aaaaaa", "Which bank?"),
    event: "needs_you",
    needsType: "question",
  } as TaskEntry;
  expect(quoteOf(question)).toMatchObject({ by: "task", event: "needs_you" });
  expect(replyLine(quoteOf(question) as NonNullable<ReturnType<typeof quoteOf>>, null)).toBe(
    "Replying to the question card «Compare quotes»: «Which bank?»",
  );
  const approval = { ...question, needsType: "approval" } as TaskEntry;
  expect(canQuote(approval)).toBe(false);
});

test("a finished turn's entry comes from its own request keys, the latest first", () => {
  const entries = [user("c_000010"), user("c_000012", { clientKey: "ck_bbbbbbbbbbbbbbbb" })];
  expect(turnOfKeys(["ck_aaaaaaaaaaaaaaaa"], entries)).toBe("c_000010");
  expect(turnOfKeys(["ck_aaaaaaaaaaaaaaaa", "ck_bbbbbbbbbbbbbbbb"], entries)).toBe("c_000012");
  expect(turnOfKeys(["wake:t_aaaaaa:3"], entries)).toBe("wake:t_aaaaaa:3");
  expect(turnOfKeys(["ck_unknown000000000"], entries)).toBeNull();
  expect(turnOfKeys([], entries)).toBeNull();
});

// ----- chat.send end to end ----------------------------------------------------------

async function sendSetup() {
  let busy = false;
  const sent: Array<Array<{ text?: string }>> = [];
  const { rt, store } = await fakeRuntime({
    get: async () => ({
      id: "thr_fd",
      status: busy ? "active" : "idle",
      archivedAt: null,
      deletedAt: null,
    }),
    send: async (a: { input: Array<{ text?: string }> }) => {
      sent.push(a.input);
      return { delivery: "sent", messageSequence: sent.length };
    },
    queuedMessages: { list: async () => [] },
  });
  const rec = store.require("s");
  rec.tasks.tasks.push(
    task("t_aaaaaa", { title: "Compare quotes", state: "done" }),
    task("t_bbbbbb", {
      title: "Bar sale",
      state: "running",
      route: { threadId: "thr_bar", title: "Bar sale" } as Task["route"],
    }),
  );
  return {
    rt,
    store,
    sent,
    setBusy: (value: boolean) => {
      busy = value;
    },
  };
}

const stateOf = (input: Array<{ text?: string }> | undefined) =>
  (input ?? []).map((i) => i.text ?? "").join("\n");

test("chat.send: a reply to an agent notice continues the task it was about", async () => {
  const { rt, store, sent } = await sendSetup();
  const notice = (await store.append("s", {
    kind: "agent",
    text: "Accountant sent the tax certificate.",
    about: "t_aaaaaa",
  })) as AgentEntry;
  const out = await rt.chatSend("s", {
    clientKey: "ck_bbbbbbbbbbbbbbbb",
    text: "Forward it to the client",
    attachments: [],
    replyTo: null,
    replyEntry: notice.id,
    sender: { kind: "user" },
  });
  expect(out.replyTo).toBe("t_aaaaaa");
  expect(out.replyEntry).toBe(notice.id);
  expect(out.quote).toEqual({
    by: "agent",
    label: "",
    text: "Accountant sent the tax certificate.",
  });
  const state = stateOf(sent.at(-1));
  expect(state).toContain("Reply target: t_aaaaaa");
  expect(state).toContain("Replying to your message");
  expect(state).toContain("«Accountant sent the tax certificate.»");
});

test("AGT-515: a reply to a long result card says the quote is cut and how to read it", async () => {
  const { rt, store, sent } = await sendSetup();
  const long = (await store.append(
    "s",
    card("", "t_aaaaaa", "q".repeat(QUOTE_MAX + 1)),
  )) as TaskEntry;
  const out = await rt.chatSend("s", {
    clientKey: "ck_cccccccccccccccc",
    text: "And the second one?",
    attachments: [],
    replyTo: null,
    replyEntry: long.id,
    sender: { kind: "user" },
  });
  expect(stateOf(sent.at(-1))).toContain(
    `…» [cut: ${QUOTE_MAX + 1} characters; full text: agents_task_read t_aaaaaa]`,
  );
  // The stored quote (what the chat shows) keeps no mark.
  expect(out.quote?.text).not.toContain("[cut:");
  expect(quoteCut(card("c_000009", "t_aaaaaa", "q".repeat(QUOTE_MAX)), "t_aaaaaa")).toBe("");
});

test("chat.send: the server's entry decides the target, not the client's ref", async () => {
  const { rt, store, sent } = await sendSetup();
  const routed = (await store.append(
    "s",
    card("", "t_bbbbbb", "Buyer asked for the lease"),
  )) as TaskEntry;
  const out = await rt.chatSend("s", {
    clientKey: "ck_cccccccccccccccc",
    text: "Tell them yes",
    attachments: [],
    replyTo: "t_aaaaaa",
    replyEntry: routed.id,
    sender: { kind: "user" },
  });
  // The routed message's task, so agents_thread_send sees its thread (route.ts replyThreadId).
  expect(out.replyTo).toBe("t_bbbbbb");
  expect(store.require("s").tasks.tasks.find((t) => t.ref === out.replyTo)?.route?.threadId).toBe(
    "thr_bar",
  );
  expect(stateOf(sent.at(-1))).toContain("Reply target: t_bbbbbb");

  // A named entry that cannot be quoted does not let the client's ref through.
  const forged = await rt.chatSend("s", {
    clientKey: "ck_gggggggggggggggg",
    text: "x",
    attachments: [],
    replyTo: "t_aaaaaa",
    replyEntry: "c_999999",
    sender: { kind: "user" },
  });
  expect(forged.replyTo).toBeNull();
  // Without an entry (an old draft's task chip) the ref of an existing task still counts.
  const legacy = await rt.chatSend("s", {
    clientKey: "ck_hhhhhhhhhhhhhhhh",
    text: "y",
    attachments: [],
    replyTo: "t_aaaaaa",
    sender: { kind: "user" },
  });
  expect(legacy.replyTo).toBe("t_aaaaaa");
});

test("chat.send: a reply to a message with no work still quotes it; unknown entries are dropped", async () => {
  const { rt, store, sent } = await sendSetup();
  const plain = (await store.append("s", {
    kind: "agent",
    text: "Morning summary.",
  })) as AgentEntry;
  const out = await rt.chatSend("s", {
    clientKey: "ck_dddddddddddddddd",
    text: "More on point 2",
    attachments: [],
    replyTo: null,
    replyEntry: plain.id,
    sender: { kind: "user" },
  });
  expect(out.replyTo).toBeNull();
  expect(out.quote?.text).toBe("Morning summary.");
  const state = stateOf(sent.at(-1));
  expect(state).not.toContain("Reply target:");
  expect(state).toContain("«Morning summary.»");

  const ghost = await rt.chatSend("s", {
    clientKey: "ck_eeeeeeeeeeeeeeee",
    text: "?",
    attachments: [],
    replyTo: null,
    replyEntry: "c_999999",
    sender: { kind: "user" },
  });
  expect(ghost.replyEntry).toBeUndefined();
  expect(ghost.quote).toBeUndefined();
});

test("a held message keeps its reply when it goes out later", async () => {
  const { rt, store, sent, setBusy } = await sendSetup();
  const notice = (await store.append("s", {
    kind: "agent",
    text: "Done with the quotes.",
    about: "t_aaaaaa",
  })) as AgentEntry;
  setBusy(true);
  const held = await rt.chatSend("s", {
    clientKey: "ck_ffffffffffffffff",
    text: "Which was cheapest?",
    attachments: [],
    replyTo: null,
    replyEntry: notice.id,
    sender: { kind: "user" },
  });
  expect(held.delivery).toBe("queued");
  expect(sent.length).toBe(0);
  setBusy(false);
  await rt.drainOutbox("s");
  const state = stateOf(sent.at(-1));
  expect(state).toContain("Reply target: t_aaaaaa");
  expect(state).toContain("«Done with the quotes.»");
});

test("handoffs keep a marked reply to a full table ahead of a newer message", () => {
  const table = `| # | Choice |\n|--|--|\n| 2 | ${"B".repeat(6100)} |\n| 3 | C |`;
  const shown = { ...agentMsg("c_000002"), text: table };
  const later = agentMsg("c_000003");
  const reply = user("c_000004", { replyEntry: shown.id, ts: later.ts });
  expect(shownBefore([shown, later, reply], reply, Date.parse(reply.ts))).toMatchObject({
    entryId: shown.id,
    text: table,
  });
});

test("handoffs without a marked reply find only the preceding shown content", () => {
  const shown = agentMsg("c_000002");
  const reply = user("c_000005", { ts: "2026-11-29T10:03:00.000Z" });
  const now = Date.parse(reply.ts);
  const notice: PublicEntry = {
    kind: "notice",
    id: "c_000003",
    ts: shown.ts,
    level: "info",
    text: "Notice",
  };
  expect(shownBefore([shown, notice, reply], reply, now)).toMatchObject({
    entryId: shown.id,
    text: "The accountant answered.\n[visual not quoted]\nSee above.",
    label: expect.stringContaining("did not mark a reply"),
  });
  const result = card("c_000003", "t_aaaaaa", "Whole result");
  expect(shownBefore([shown, result, reply], reply, now)?.text).toBe("Whole result");
  expect(shownBefore([shown, reply], reply, now + 24 * 3_600_000)).toBeNull();
  expect(shownBefore([shown, user("c_000004", { ts: shown.ts }), reply], reply, now)).toBeNull();
  for (const sender of [
    { kind: "cli" },
    { kind: "agent-thread", threadId: "thr_example" },
    { kind: "agent", slug: "peer", exchange: { id: "x", asker: "peer", depth: 1, chain: [] } },
  ] satisfies UserEntry["sender"][]) {
    expect(shownBefore([shown, reply], { ...reply, sender }, now)).toBeNull();
  }
});

test("AGT-530: lastPublic and quoteOf strip DETAILS:, while shownBefore keeps entry.details for follow-ups", async () => {
  const { lastPublic } = await import("./ops.ts");
  const agentWithInline: AgentEntry = {
    ...agentMsg("c_000010"),
    text: "Абонемент ещё не куплен.\n\nDETAILS:\n- gws gmail users messages list",
  };
  const agentWithField: AgentEntry = {
    ...agentMsg("c_000011"),
    text: "Скидка действует до 15.12.",
    details: "- Сверена family-profile.md",
  };
  const taskWithDetails: TaskEntry = {
    ...card("c_000012", "t_det01", "Писем нет.\n\nDETAILS:\n- HTTP 200 OK"),
    details: "- HTTP 200 OK",
  };
  expect(lastPublic([agentWithInline]).line).toBe("Абонемент ещё не куплен.");
  expect(lastPublic([taskWithDetails]).line).toBe("Писем нет.");
  expect(quoteOf(agentWithInline)?.text).toBe("Абонемент ещё не куплен.");
  expect(quoteOf(taskWithDetails)?.text).toBe("Писем нет.");

  const reply = user("c_000013", {
    replyEntry: taskWithDetails.id,
    ts: "2026-11-29T10:03:00.000Z",
  });
  const shownTask = shownBefore([taskWithDetails, reply], reply, Date.parse(reply.ts));
  expect(shownTask?.text).toContain("Писем нет.");
  expect(shownTask?.text).toContain("DETAILS:\n- HTTP 200 OK");

  const replyAgent = user("c_000014", {
    replyEntry: agentWithField.id,
    ts: "2026-11-29T10:03:00.000Z",
  });
  const shownAgent = shownBefore(
    [agentWithField, replyAgent],
    replyAgent,
    Date.parse(replyAgent.ts),
  );
  expect(shownAgent?.text).toBe(
    "Скидка действует до 15.12.\n\nDETAILS:\n- Сверена family-profile.md",
  );
});

test("AGT-530: stateblock marks short results with [+details: agents_task_read <ref>] and strips DETAILS:", () => {
  const shortCard: TaskEntry = {
    ...card("c_000020", "t_det02", "Писем нет."),
    details: "- gws gmail users messages list",
  };
  const longCard: TaskEntry = {
    ...card("c_000021", "t_det03", "Длинный текст. ".repeat(40)),
    details: "- HTTP 200 OK",
  };
  const built = buildFrontDeskInput({
    agent: {
      slug: "s",
      name: "Family Hub",
      frontDesk: {
        generation: 1,
        historySentForGeneration: 0,
        lastOpenTasksHash: null,
      },
      stateCursor: null,
    } as never,
    entries: [shortCard, longCard],
    tasks: [],
    tailEntries: 10,
    now: Date.parse("2026-11-29T10:05:00.000Z"),
    sender: { kind: "user" },
    replyToRef: null,
    attachments: [],
    correlationKey: "k1",
    wakeRef: null,
    userText: "а почему так?",
    agentOnly: false,
  });
  const combined = built.items.map((i) => i.text).join("\n");
  expect(combined).toContain("[+details: agents_task_read t_det02]");
  expect(combined).not.toContain("gws gmail users messages list");
  expect(combined).toContain("[cut:");
  expect(combined).not.toContain("[+details: agents_task_read t_det03]");
});
