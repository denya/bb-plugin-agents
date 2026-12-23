// Messages the user sends in a row go to the front desk as one turn. That turn
// is recorded under its first message; whatever passes on "what the user said"
// must read all of them (review 2026-11-30: a photo, then "pass this to the
// thread" routed the photo with no words, or the words with no photo).

import { expect, test } from "bun:test";
import { ask } from "./exchange.ts";
import { fakeRuntime } from "./fakes.ts";
import { threadSend } from "./route.ts";
import { correlationKeysOf } from "./stateblock.ts";
import { newAgentJson } from "./store.ts";
import { runAttachments, runOf, runText, runTyped } from "./turnRun.ts";
import type { EventRowLike } from "./turns.ts";
import type { ModelPick, UserEntry } from "./types.ts";

const key = (n: number) => `ck_${String(n).padStart(16, "0")}`;
const textOf = (a: { input: Array<{ text: string; visibility?: string }> }) =>
  a.input
    .filter((i) => !i.visibility)
    .map((i) => i.text)
    .join("");

const FOREIGN = "thr_bar";
const foreign = {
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

/** A front desk thr_fd that is busy after its first message, and a thread of the user's. */
async function setup() {
  let status = "idle";
  const sent: string[] = [];
  const routed: Array<Record<string, unknown>> = [];
  const made = await fakeRuntime({
    get: async ({ threadId }: { threadId: string }) =>
      threadId === FOREIGN ? foreign : { id: "thr_fd", status, queuedMessageCount: 0 },
    list: async ({ offset }: { offset?: number }) => (Number(offset ?? 0) > 0 ? [] : [foreign]),
    search: async () => ({ active: { results: [] }, archived: { results: [] } }),
    send: async (a: { threadId: string; input: Array<{ text: string; visibility?: string }> }) => {
      if (a.threadId === FOREIGN) {
        routed.push(a);
        return { delivery: "queued", queuedMessage: { id: `qr_${routed.length}` } };
      }
      sent.push(textOf(a));
      status = "active";
      return { ok: true, delivery: "sent", messageSequence: sent.length };
    },
    interactions: { list: async () => [] },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
  });
  const { rt, store } = made;
  const say = (
    n: number,
    over: {
      text?: string;
      files?: string[];
      replyEntry?: string;
      pick?: ModelPick;
      typed?: boolean;
    } = {},
  ) =>
    rt.chatSend("s", {
      clientKey: key(n),
      text: over.text ?? `m${n}`,
      attachments: (over.files ?? []).map((name) => ({
        type: "localImage" as const,
        path: `/tmp/${name}`,
        name,
        mimeType: "image/png",
      })),
      replyTo: null,
      ...(over.replyEntry ? { replyEntry: over.replyEntry } : {}),
      ...(over.pick ? { pick: over.pick } : {}),
      ...(over.typed ? { typed: true } : {}),
      sender: { kind: "user" },
    });
  const settle = async () => {
    status = "idle";
    rt.onThreadSettled({ id: "thr_fd" } as never);
    await store.run("s", async () => undefined);
  };
  const user = (n: number) =>
    store
      .view("s")
      .find((e): e is UserEntry => e.kind === "user" && e.clientKey === key(n)) as UserEntry;
  return { ...made, sent, routed, say, settle, user };
}

test("the first message of a merged turn lists the others; a turn of its own lists none", async () => {
  const { rt, sent, say, settle, user } = await setup();
  await say(1, { typed: true });
  await say(2, { files: ["a.png"], typed: true });
  await say(3, { text: "передай это в тред про бар", files: ["b.png"] });
  await settle();
  expect(sent).toEqual(["m1", "m2\n\nпередай это в тред про бар"]);
  expect(user(1).turnWith ?? null).toBeNull();
  expect(user(2).turnWith).toEqual([user(3).id]);
  expect(runOf(rt, "s", user(2)).map((e) => e.id)).toEqual([user(2).id, user(3).id]);
  expect(runText(rt, "s", user(2))).toBe("m2\n\nпередай это в тред про бар");
  expect(runAttachments(rt, "s", user(2)).map((a) => a.name)).toEqual(["a.png", "b.png"]);
  expect(runText(rt, "s", user(1))).toBe("m1");
  // AGT-629: a turn is typed only when the page sent every message of it.
  expect(user(1).typed).toBe(true);
  expect(user(3).typed).toBeUndefined();
  expect(runTyped(rt, "s", user(1))).toBe(true);
  expect(runTyped(rt, "s", user(2))).toBe(false);
});

async function checkGroupedRetry(
  scenario: "grouped" | "legacy spawn" | "later single send" | "legacy with missing journal",
) {
  const { rt, store, sent, say, settle, user } = await setup();
  await say(1);
  await say(2, { files: ["first.png"] });
  await say(3);
  await settle();
  const inputs = [key(2), key(3)].map((k) => ({
    type: "text",
    text: `<agents-key>${k}</agents-key>`,
  }));
  const rows: EventRowLike[] = [
    {
      seq: 10,
      type: "client/turn/requested",
      scope: { kind: "thread" },
      data: { input: inputs, originPluginId: "agents" },
    },
    { seq: 11, type: "turn/started", scope: { kind: "turn", turnId: "t_group" }, data: {} },
    {
      seq: 12,
      type: "turn/completed",
      scope: { kind: "turn", turnId: "t_group" },
      data: { status: "failed" },
    },
  ];
  let journalMissing = false;
  (rt.sdk.threads.events as unknown as { list: unknown }).list = async ({
    afterSeq,
  }: {
    afterSeq?: string;
  }) => {
    if (journalMissing) throw Object.assign(new Error("not found"), { status: 404 });
    return rows.filter((r) => r.seq > Number(afterSeq ?? 0));
  };
  await settle();
  const notice = store
    .view("s")
    .find((e) => e.kind === "notice" && e.action === "retry-front-desk");
  expect(notice).toMatchObject({ retryEntry: user(2).id });

  // Legacy spawn marked the lead sent without a sequence; reconcile found only the member.
  if (scenario !== "grouped") {
    await store.patch("s", user(2).id, { messageSequence: null, intentSeq: null });
    await store.patch("s", user(3).id, { messageSequence: 10, intentSeq: null });
    await store.patch("s", notice?.id ?? "", { retryEntry: user(3).id });
  }
  const single = scenario === "later single send";
  if (single) {
    // The same member key can be dispatched alone in a later turn.
    rows.push(
      { ...rows[0]!, seq: 20, data: { input: [inputs[1]!], originPluginId: "agents" } },
      { ...rows[1]!, seq: 21, scope: { kind: "turn", turnId: "t_group" } },
      { ...rows[2]!, seq: 22, scope: { kind: "turn", turnId: "t_group" } },
    );
    await store.patch("s", user(3).id, { messageSequence: 20, intentSeq: null });
    await store.patch("s", notice?.id ?? "", { eventKey: "thr_fd:t_group:failed:22" });
  }
  const spawns: Array<Record<string, unknown>> = [];
  (rt.sdk.threads as unknown as { spawn: unknown }).spawn = async (
    input: Record<string, unknown>,
  ) => {
    spawns.push(input);
    return { id: "thr_new", providerId: "codex" };
  };
  rt.settings = { ...rt.settings, frontDeskProvider: "codex", frontDeskModel: "gpt-6.1-terra" };
  const retryTwice = () =>
    Promise.all([rt.retryFrontDesk("s", notice?.id), rt.retryFrontDesk("s", notice?.id)]);
  if (scenario === "legacy with missing journal") {
    const agent = store.require("s").agent;
    agent.retiredDesks = ["thr_fd"];
    agent.frontDesk.threadId = null;
    journalMissing = true;
    const original = structuredClone([user(2), user(3)]);
    await retryTwice();
    expect(spawns).toHaveLength(0);
    expect(sent).toEqual(["m1", "m2\n\nm3"]);
    expect([user(2), user(3)]).toEqual(original);
    expect(store.view("s").filter((e) => e.eventKey === `retry-unavailable:${notice?.id}`)).toEqual(
      [
        expect.objectContaining({
          kind: "notice",
          level: "info",
          text: expect.stringContaining("full turn"),
        }),
      ],
    );
    journalMissing = false;
  }
  await retryTwice();
  expect(spawns).toHaveLength(1);
  expect(spawns[0]).toMatchObject({ providerId: "codex", model: "gpt-6.1-terra" });
  const input = spawns[0]?.input as Array<{ type: string; text?: string }>;
  expect(correlationKeysOf(input).sort()).toEqual(single ? [key(3)] : [key(2), key(3)]);
  expect(JSON.stringify(input).includes("first.png")).toBe(!single);
  expect(textOf({ input: input as Array<{ text: string }> })).toBe(single ? "m3" : "m2\n\nm3");
  rt.dispose();
}

test.each(["grouped", "legacy spawn", "later single send", "legacy with missing journal"] as const)(
  "retry of a %s failure sends only the verified request's keys and attachments, once",
  checkGroupedRetry,
);

test("a message routed to a thread carries every text and every file of the turn", async () => {
  const { rt, store, say, settle, user } = await setup();
  await say(1);
  await say(2, { text: "", files: ["scan.png"] });
  await say(3, { text: "передай это в тред про бар" });
  await settle();
  expect(store.require("s").agent.frontDesk.turnEntryId).toBe(user(2).id);
  const out = await store.run("s", () =>
    threadSend(rt, "s", { source: `src:thread:${FOREIGN}`, key: "бар" }),
  );
  expect(out).toMatchObject({ state: expect.stringMatching(/sent|queued/) });
  const task = store.require("s").tasks.tasks.find((t) => t.route);
  expect(task?.brief).toContain("передай это в тред про бар");
  expect(task?.attachments).toEqual(user(2).attachments.map((a) => a.handle));
});

test("a request to another agent quotes every message of the turn as the user's words", async () => {
  const { rt, store, say, settle, user } = await setup();
  await store.create(newAgentJson({ slug: "other", name: "Other" }), "Rules.");
  await say(1);
  await say(2, { text: "Ника подтвердила два заказа." });
  await say(3, { text: "Третий отменила." });
  await settle();
  expect(store.require("s").agent.frontDesk.turnEntryId).toBe(user(2).id);
  expect(await ask(rt, "s", { agent: "other", request: "Запиши заказы." })).toEqual({
    state: "sent",
  });
  const inOther = [...store.view("other")].reverse().find((e) => e.kind === "user") as UserEntry;
  expect(inOther.text).toContain("\nНика подтвердила два заказа.\n\nТретий отменила.\n");
  expect(inOther.sender.kind === "agent" ? inOther.sender.userSource?.text : null).toBe(
    "Ника подтвердила два заказа.\n\nТретий отменила.",
  );
});

test("a reply to something, or another model, gets a turn of its own", async () => {
  const { sent, say, settle, user } = await setup();
  await say(1);
  await say(2);
  await say(3, { replyEntry: user(1).id });
  await say(4, {
    pick: { provider: "codex", model: "gpt-6.2-sol", reasoning: "high", label: "Sol" },
  });
  await settle();
  // m2 alone: m3 quotes a message, so it does not ride on m2's turn.
  expect(sent).toEqual(["m1", "m2"]);
  expect(user(2).turnWith ?? null).toBeNull();
  expect([user(3).held, user(4).held]).toEqual([true, true]);
  await settle();
  // m3 alone again: m4 names another model.
  expect(sent).toHaveLength(3);
  expect(sent[2]).toContain("m3");
  expect(sent[2]).not.toContain("m4");
});

test("a queued turn that is dispatched or cancelled marks every message of it", async () => {
  const a = await setup();
  await a.say(1);
  await a.say(2);
  await a.say(3);
  // The merged turn waits in BB's queue this time.
  (a.rt.sdk.threads as unknown as { send: unknown }).send = async () => ({
    delivery: "queued",
    queuedMessage: { id: "qm_9" },
  });
  await a.settle();
  expect([a.user(2).delivery, a.user(3).delivery]).toEqual(["queued", "queued"]);
  a.rt.onQueueEvent("dispatched", { id: "qm_9", threadId: "thr_fd", content: [] } as never);
  await a.store.run("s", async () => undefined);
  expect([a.user(2).delivery, a.user(3).delivery]).toEqual(["sent", "sent"]);

  const b = await setup();
  await b.say(1);
  await b.say(2);
  await b.say(3);
  (b.rt.sdk.threads as unknown as { send: unknown }).send = async () => ({
    delivery: "queued",
    queuedMessage: { id: "qm_9" },
  });
  await b.settle();
  b.rt.onQueueEvent("cancelled", { id: "qm_9", threadId: "thr_fd", content: [] } as never);
  await b.store.run("s", async () => undefined);
  expect([b.user(2).delivery, b.user(3).delivery]).toEqual(["failed", "failed"]);
});

test("a retry of the first message alone forgets the messages it once carried", async () => {
  const { rt, store, say, settle, user } = await setup();
  await say(1);
  await say(2);
  await say(3);
  // The merged turn is refused by the thread: both messages fail.
  (rt.sdk.threads as unknown as { send: unknown }).send = async () => {
    throw Object.assign(new Error("refused"), { status: 400 });
  };
  await settle();
  expect([user(2).delivery, user(3).delivery]).toEqual(["failed", "failed"]);
  expect(user(2).turnWith).toEqual([user(3).id]);
  // Retry sends the first one on its own.
  const sent: string[] = [];
  (rt.sdk.threads as unknown as { send: unknown }).send = async (a: {
    input: Array<{ text: string; visibility?: string }>;
  }) => {
    sent.push(textOf(a));
    return { ok: true, delivery: "sent", messageSequence: 9 };
  };
  (rt as unknown as { awaiting: Map<string, number> }).awaiting.clear();
  await rt.retrySend("s", user(2).id);
  expect(sent).toEqual(["m2"]);
  expect(user(2).turnWith ?? null).toBeNull();
  expect(runText(rt, "s", user(2))).toBe("m2");
  expect(store.require("s").agent.frontDesk.turnEntryId).toBe(user(2).id);
});

test("the message that got its own turn goes out with its own model on the next drain", async () => {
  const { rt, say, settle, user } = await setup();
  const models: unknown[] = [];
  const send = (rt.sdk.threads as unknown as { send: (a: unknown) => Promise<unknown> }).send;
  (rt.sdk.threads as unknown as { send: unknown }).send = async (a: { model?: string }) => {
    models.push(a.model);
    return send(a);
  };
  await say(1);
  await say(2);
  await say(3, {
    pick: { provider: "claude-code", model: "other-model", reasoning: "high", label: "Other" },
  });
  await settle();
  await settle();
  expect(user(3).held ?? false).toBe(false);
  expect(models).toEqual(["m", "m", "other-model"]);
});

// Security 0.4.1 (low): another agent's message held into the same run never joins it.
test("runOf joins only messages of the same sender, agent by agent", async () => {
  const { rt } = await fakeRuntime({});
  await rt.store.create(newAgentJson({ slug: "s", name: "S" }), "Rules.");
  const add = (text: string, sender: UserEntry["sender"]) =>
    rt.store.append("s", {
      kind: "user",
      text,
      clientKey: key(text.length + Math.floor(Math.random() * 1e6)),
      sender,
      replyTo: null,
      attachments: [],
      delivery: "sent",
      queuedMessageId: null,
      messageSequence: 1,
      intentSeq: 0,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
    }) as Promise<UserEntry>;
  const agentA = {
    kind: "agent",
    slug: "a",
    exchange: { id: "x1", asker: "a", depth: 1, chain: ["a", "s"] },
  } as unknown as UserEntry["sender"];
  const agentB = {
    kind: "agent",
    slug: "b",
    exchange: { id: "x2", asker: "b", depth: 1, chain: ["b", "s"] },
  } as unknown as UserEntry["sender"];
  const first = await add("from A", agentA);
  const sameA = await add("A again", agentA);
  const fromB = await add("from B", agentB);
  first.turnWith = [sameA.id, fromB.id];
  expect(runOf(rt, "s", first).map((e) => e.text)).toEqual(["from A", "A again"]);
  // Security 0.4.2 re-check (low): the same agent, but a tainted request, does not join.
  const taintedA = await add("A tainted", {
    kind: "agent",
    slug: "a",
    exchange: { id: "x3", asker: "a", depth: 1, chain: ["a", "s"], tainted: true },
  } as unknown as UserEntry["sender"]);
  first.turnWith = [sameA.id, taintedA.id];
  expect(runOf(rt, "s", first).map((e) => e.text)).toEqual(["from A", "A again"]);
  // Security 0.4.2 (low): a reply (answer) and a result of the same agent never join.
  const resultA = await add("A result", {
    kind: "agent",
    slug: "a",
    exchange: { id: "x1", asker: "a", depth: 1, chain: ["a", "s"] },
    returnOf: { kind: "result" },
  } as unknown as UserEntry["sender"]);
  first.turnWith = [sameA.id, resultA.id];
  expect(runOf(rt, "s", first).map((e) => e.text)).toEqual(["from A", "A again"]);
  // Security 0.4.2 (low): a message carrying another quote of the user does not join.
  const quotedA = await add("A quoting", {
    kind: "agent",
    slug: "a",
    exchange: { id: "x1", asker: "a", depth: 1, chain: ["a", "s"] },
    userSource: { text: "do it", ts: "2026-12-02T00:00:00Z", entryId: "c_000001" },
  } as unknown as UserEntry["sender"]);
  first.turnWith = [sameA.id, quotedA.id];
  expect(runOf(rt, "s", first).map((e) => e.text)).toEqual(["from A", "A again"]);
});
