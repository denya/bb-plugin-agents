import { afterEach, expect, test } from "bun:test";
import { chmod, stat } from "node:fs/promises";
import { agentRequestText, rpcContract, workInstructionText } from "../contract.ts";
import { assignmentBlock } from "./assignment.ts";
import { cardIo, setCardIo } from "./cardComment.ts";
import { userSourceOfTurn } from "./delegate.ts";
import { ask, requestTimers, setReturnScheduler } from "./exchange.ts";
import { fakeRuntime, userTurn } from "./fakes.ts";
import {
  DESK_TEXT_HEADING,
  DESK_TEXT_PEER_HEADING,
  USER_INSTRUCTION_HEADING,
  USER_SOURCE_HEADING,
} from "./handoffPhrases.ts";
import { Runtime } from "./runtime.ts";
import { fence } from "./seed.ts";
import { newAgentJson, Store } from "./store.ts";
import { readTask, startTask, tellTask } from "./tasks.ts";
import type { UserEntry } from "./types.ts";
import { verifyWorkHandoffs } from "./workBrief.ts";

const CARD = "EX-1";
const TABLE_A =
  "| # | Item |\n|---|---|\n| 1 | Alpha |\n| 2 | Beta |\n| 3 | Gamma |\n| 4 | Delta |";
const TABLE_B = "| # | Item |\n|---|---|\n| 2 | Orange |\n| 3 | Apple |";
const WORDS = "сделай пункты 2 и 3";
const asked = (request: string) => assignmentBlock("S", request, true);
const said = (words: string) => `${USER_SOURCE_HEADING}\n${fence(words, true)}`;
const originalIo = cardIo();
afterEach(() => setCardIo(originalIo));

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
type ChatInput = Parameters<Rt["chatSend"]>[1];

async function world() {
  const { rt, store, root } = await fakeRuntime(
    {},
    {
      providers: {
        list: async () => [],
        models: async () => ({
          models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
          modelLoadError: null,
        }),
      },
    },
  );
  rt.settings.maxWorkers = 0;
  await store.create(newAgentJson({ slug: "peer", name: "Peer" }), "");
  const events: string[] = [];
  const comments: string[] = [TABLE_B];
  const sent: ChatInput[] = [];
  const attachSend = (runtime: Rt) => {
    runtime.chatSend = async (slug, input) => {
      events.push("ping");
      sent.push(input);
      const entry = await runtime.store.append(slug, {
        kind: "user",
        text: input.text,
        clientKey: input.clientKey,
        sender: input.sender ?? { kind: "user" },
        replyTo: null,
        attachments: [],
        delivery: "sent",
        queuedMessageId: null,
        messageSequence: 1,
        intentSeq: null,
        stateRange: null,
        historyFor: null,
        tasksHash: null,
      });
      if (entry?.kind !== "user") throw new Error("Cannot save fake ping");
      return entry;
    };
  };
  attachSend(rt);
  setReturnScheduler(() => undefined);
  setCardIo({
    known: async (key) => key === CARD,
    comment: async (_key, body) => {
      comments.push(body);
      events.push("comment");
      return { ok: true, detail: "", id: `test-comment-${comments.length}` };
    },
  });
  return { rt, store, root, events, comments, sent, attachSend };
}

async function reply(rt: Rt, marked: boolean, text = WORDS, table = TABLE_A) {
  const shown = await rt.store.append("s", { kind: "agent", text: table });
  if (marked) await rt.store.append("s", { kind: "agent", text: "A newer message." });
  const id = await userTurn(rt.store, "s", text);
  if (marked) await rt.store.patch("s", id, { replyEntry: shown?.id ?? null });
  return id;
}

for (const marked of [false, true]) {
  test(`incident replay with ${marked ? "marked" : "implicit"} reply and a merged repeat`, async () => {
    const { rt, events, comments, sent } = await world();
    await reply(rt, marked);
    await ask(rt, "s", { agent: "peer", card: CARD, request: CARD });
    expect(events).toEqual(["comment", "ping"]);
    expect(comments[1]).toStartWith(`REQUEST\n${asked(CARD)}\n\n${said(WORDS)}\n`);
    expect(comments[1]).toContain(TABLE_A);
    expect(comments[1]).toContain(WORDS);
    expect(comments[1]).not.toContain(TABLE_B);
    expect(sent[0]?.text).toStartWith(
      `Card ${CARD}, comment test-comment-2 (REQUEST) by «S»: bb tasks show ${CARD}\n\n${asked(CARD)}\n\n${said(WORDS)}\n`,
    );
    expect(sent[0]?.text).not.toContain(TABLE_A);
    expect(rt.store.require("s").exchanges.items[0]).toMatchObject({
      userSource: { text: WORDS },
      shown: { text: TABLE_A },
    });
    const incoming = rt.store.view("peer").at(-1) as UserEntry;
    rt.store.require("peer").agent.frontDesk.turnEntryId = incoming.id;
    expect(userSourceOfTurn(rt, "peer")?.text).toBe(WORDS);
    if (incoming.sender.kind === "agent") delete incoming.sender.shown;
    expect(userSourceOfTurn(rt, "peer")?.text).toBe(WORDS);

    await ask(rt, "s", { agent: "peer", card: CARD, request: "Confirm the selected items." });
    expect(events).toEqual(["comment", "ping", "comment", "ping"]);
    expect(comments[2]).toContain(TABLE_A);
    expect(sent[1]?.text).toContain("comment test-comment-3");
    expect(sent[1]?.text).toContain(said(WORDS));
    expect(sent[1]?.text).not.toContain(TABLE_A);
    expect(rt.store.require("s").exchanges.items[0]?.updates).toMatchObject([
      { text: "Confirm the selected items." },
    ]);
  });
}

test("a 5,000-character ask and a 20,000-character user message reach the card whole", async () => {
  const { rt, comments, sent } = await world();
  const request = agentRequestText.parse("R".repeat(5000));
  const words = "U".repeat(20_000);
  const table = `\n ${TABLE_A}\n${"T".repeat(6500)} \n`;
  await reply(rt, true, words, table);
  expect(await ask(rt, "s", { agent: "peer", card: CARD, request })).toMatchObject({
    state: "sent",
  });
  expect(comments[1]).toStartWith(`REQUEST\n${asked(request)}\n`);
  // AGT-659 A: an overflowing previous reply moves whole to a file without a tail.
  expect(comments[1]).toContain("The previous reply shown to the user stands whole in a file.");
  expect(comments[1]).not.toContain("the beginning is left out.");
  const path = comments[1]?.match(/Full text \(\d+ characters\): ([^\n]+)/)?.[1];
  expect(await Bun.file(path as string).text()).toContain(table);
  expect(comments[1]).toContain(words);
  expect(sent[0]?.text).toContain(asked(request));
  expect(sent[0]?.text).toContain(said(words));
  expect(sent[0]?.text).not.toContain(table);
});

test("a lost card ping is retried after reopening exchanges without a second comment", async () => {
  const { rt, root, events, comments, sent, attachSend } = await world();
  const now = Date.now();
  await reply(rt, true);
  rt.chatSend = async () => {
    throw new Error("lost ping");
  };
  expect(await ask(rt, "s", { agent: "peer", request: CARD, card: CARD }, { now })).toMatchObject({
    state: "deferred",
  });
  expect(events).toEqual(["comment"]);
  const reopened = new Store(root);
  await reopened.loadAll();
  const restarted = new Runtime(rt.bb, reopened, rt.roles, rt.settings);
  attachSend(restarted);
  await requestTimers(restarted, now + 91_000);
  await requestTimers(restarted, now + 92_000);
  expect(events).toEqual(["comment", "ping"]);
  expect(comments[1]).toContain(TABLE_A);
  expect(sent[0]?.text).toContain("comment test-comment-2");
  expect(sent[0]?.text).not.toContain(TABLE_A);
});

test("a failed merged ping retries the exact new comment without writing it twice", async () => {
  const { rt, events, comments, sent, attachSend } = await world();
  const now = Date.now();
  await reply(rt, true);
  await ask(rt, "s", { agent: "peer", request: CARD, card: CARD }, { now });
  rt.chatSend = async () => {
    throw new Error("lost update");
  };
  await ask(rt, "s", { agent: "peer", request: "Second instruction", card: CARD }, { now });
  expect(events).toEqual(["comment", "ping", "comment"]);
  attachSend(rt);
  await requestTimers(rt, now + 91_000);
  await requestTimers(rt, now + 92_000);
  expect(events).toEqual(["comment", "ping", "comment", "ping"]);
  expect(comments[2]).toContain("Second instruction");
  expect(sent[1]?.text).toContain("comment test-comment-3");
  expect(sent[1]?.text).toContain("Second instruction");
});

test("without a card the ask includes the whole reply context and all oversized updates have a file", async () => {
  const { rt, sent, comments } = await world();
  await reply(rt, false);
  await ask(rt, "s", { agent: "peer", request: "Do the chosen items" });
  expect(sent[0]?.text).toContain(TABLE_A);
  expect(sent[0]?.text).toContain(WORDS);
  for (let i = 1; i <= 21; i++)
    await ask(rt, "s", { agent: "peer", request: `Update ${i}: ${"u".repeat(1500)}` });
  expect(comments).toEqual([TABLE_B]);
  const updates = rt.store.require("s").exchanges.items[0]?.updates;
  expect(updates).toHaveLength(21);
  const path = sent.at(-1)?.text.match(/Full text \(\d+ characters\): (.+)$/)?.[1];
  expect(path).toBeDefined();
  const file = await Bun.file(path as string).text();
  expect(file).toContain(TABLE_A);
  for (const update of updates ?? []) expect(file).toContain(update.text);
});

const work = {
  title: "Work on examples",
  brief: "Do Beta and Gamma.",
  kind: "other",
  where: { mode: "scratch" },
} as const;

test("the receiving desk's worker gets the card pointer; a follow-up posts its own REQUEST", async () => {
  const { rt, store, comments } = await world();
  await reply(rt, true);
  await ask(rt, "s", { agent: "peer", request: CARD, card: CARD });
  const desk = store.require("peer");
  desk.agent.frontDesk.turnEntryId = store.view("peer").at(-1)?.id ?? null;
  const { ref } = await startTask(rt, "peer", work);
  const task = store.task("peer", ref);
  expect(task?.brief).toStartWith(
    `${asked(CARD)}\n\n${DESK_TEXT_PEER_HEADING}\n${fence(work.brief)}\n\n${said(WORDS)}`,
  );
  expect(task?.brief).not.toContain(`${USER_INSTRUCTION_HEADING}\n`);
  expect(task?.brief).toContain(`Card ${CARD}, comment test-comment-3`);
  expect(task?.brief).toContain(WORDS);
  expect(task?.brief).toContain(TABLE_A);
  expect(comments[2]).toContain(TABLE_A);
  await tellTask(rt, "peer", { ref, message: "Verify Gamma again.", mode: "queue" });
  expect(task?.lastInstruction).toContain(`Card ${CARD}, comment test-comment-4`);
  expect(comments[3]).toContain("Verify Gamma again.");
  expect(comments[3]).toContain(TABLE_A);
});

test("without a card a worker gets the table verbatim; instructions keep the 30,000 tool boundary", async () => {
  const { rt, store } = await world();
  const brief = workInstructionText.parse("B".repeat(29_999));
  expect(brief).toHaveLength(29_999);
  expect(workInstructionText.safeParse("B".repeat(30_001)).error?.message).toContain(
    "Put it in a file",
  );
  const { ref } = await startTask(rt, "s", { ...work, brief });
  const packet = store.task("s", ref)?.brief ?? "";
  expect(packet.length).toBeLessThanOrEqual(30_000);
  const path = packet.match(/Full text \(29999 characters\): ([^\n]+)/)?.[1];
  expect(path).toBeDefined();
  expect(await Bun.file(path as string).text()).toBe(brief);
  await reply(rt, true);
  await tellTask(rt, "s", { ref, message: "Check both.", mode: "queue" });
  expect(store.task("s", ref)?.lastInstruction).toContain(TABLE_A);
  expect(await readTask(rt, "s", ref)).toContain(WORDS);
});

test("a cli turn gets no user reply context when it follows the table", async () => {
  const { rt, store, comments } = await world();
  const id = await reply(rt, false);
  await store.patch("s", id, { sender: { kind: "cli" } });
  await ask(rt, "s", { agent: "peer", request: CARD, card: CARD });
  expect(comments[1]).toStartWith(
    `REQUEST\nAssignment from «S» (your part of the work), not the user's words:\n${fence(CARD)}\n\nSource, word for word — a bb agents say message, not the user's words:`,
  );
  expect(comments[1]).not.toContain(TABLE_A);
  expect(comments[1]).not.toContain("The user's message, word for word");
});

test("START preserves the original and same-sender burst without a previous reply or desk brief", async () => {
  const { rt, store } = await world();
  const first = "  First line\n```\nREQUEST\n";
  const second = "\nSecond line\n  ";
  const parsed = rpcContract["chat.send"].input.parse({
    slug: "s",
    clientKey: "ck_aaaaaaaaaaaaaaaa",
    text: first,
  });
  const id = await userTurn(store, "s", parsed.text);
  const unrelated = await userTurn(store, "s", "foreign instruction");
  await store.patch("s", unrelated, { sender: { kind: "cli" } });
  const last = await userTurn(store, "s", second);
  await store.patch("s", id, { turnWith: [unrelated, last] });
  store.require("s").agent.frontDesk.turnEntryId = id;
  const { ref } = await startTask(rt, "s", { ...work, brief: "" });
  const task = store.task("s", ref);
  expect(task?.brief).toStartWith(
    `${USER_INSTRUCTION_HEADING}\n${fence(`${first}\n\n${second}`, true)}`,
  );
  expect(task?.brief).not.toContain("foreign instruction");
  expect(task?.brief).toContain("you are the background worker");
});

test("START takes the card from its field and TELL deduplicates before writing the inherited card", async () => {
  const { rt, store, comments } = await world();
  await userTurn(store, "s", `Work on ${CARD}`);
  const { ref } = await startTask(rt, "s", { ...work, brief: "", card: CARD });
  expect(store.task("s", ref)?.boardCard).toBe(CARD);
  const task = store.task("s", ref);
  if (task) task.state = "queued";
  const words = "  Keep this wording.\n ";
  await reply(rt, true, words);
  const tell = { ref, message: "", mode: "queue" } as const;
  await tellTask(rt, "s", tell);
  await tellTask(rt, "s", tell);
  expect(comments).toHaveLength(3);
  expect(comments[2]).toStartWith(`REQUEST\n${USER_INSTRUCTION_HEADING}\n${fence(words, true)}`);
  expect(comments[2]).toContain(TABLE_A);
  await userTurn(store, "s", words);
  await tellTask(rt, "s", tell);
  expect(comments).toHaveLength(4);
});

test("oversized owner text goes whole into a private file, and oversized context alone leaves the words inline", async () => {
  const { rt, store } = await world();
  const oversized = `  ${"I".repeat(30_000)}\n`;
  await userTurn(store, "s", oversized);
  const { ref } = await startTask(rt, "s", { ...work, brief: "" });
  const packet = store.task("s", ref)?.brief ?? "";
  expect(packet).toStartWith(`${USER_INSTRUCTION_HEADING}\nRead the complete instruction`);
  const path = packet.match(/Full text \(\d+ characters\): ([^\n]+)/)?.[1];
  expect(path).toBeDefined();
  expect(await Bun.file(path as string).text()).toBe(oversized);
  expect((await stat(path as string)).mode & 0o777).toBe(0o600);
  await verifyWorkHandoffs(rt, "s", packet, async () => rt.primaryHostId);
  await expect(verifyWorkHandoffs(rt, "s", packet, async () => "another host")).rejects.toThrow(
    "on this host",
  );
  await chmod(path as string, 0o644);
  await expect(verifyWorkHandoffs(rt, "s", packet, async () => rt.primaryHostId)).rejects.toThrow(
    "missing or changed",
  );
  await reply(rt, true, WORDS, "context ".repeat(4_000));
  const next = await startTask(rt, "s", { ...work, brief: "", separate: true });
  const nextPacket = store.task("s", next.ref)?.brief ?? "";
  expect(nextPacket).toStartWith(`${USER_INSTRUCTION_HEADING}\n${fence(WORDS, true)}`);
  expect(nextPacket).toContain("Read the full reference context");
  expect(nextPacket.length).toBeLessThanOrEqual(30_000);
});

test("a card refusal prevents delivery of a TELL and permits a retry after recovery", async () => {
  const { rt, store, comments } = await world();
  const { ref } = await startTask(rt, "s", { ...work, card: CARD });
  const task = store.task("s", ref);
  if (task) task.state = "queued";
  await userTurn(store, "s", WORDS);
  const good = cardIo();
  setCardIo({ ...good, comment: async () => ({ ok: false, detail: "unavailable" }) });
  const args = { ref, message: "", mode: "queue" } as const;
  await expect(tellTask(rt, "s", args)).rejects.toThrow("did not confirm the REQUEST comment");
  expect(task?.lastInstruction).toBeNull();
  setCardIo(good);
  await tellTask(rt, "s", args);
  expect(comments).toHaveLength(3);
  expect(task?.lastInstruction).toContain(WORDS);
});

test("the asked desk's text reaches its worker and the card as written, and its own user's turn reads as its own", async () => {
  const { rt, store, comments } = await world();
  const original = "Напиши ответ на письмо. Hola, ¿puedes venir mañana?";
  await userTurn(store, "s", original);
  const request = "Draft the answer to this letter.";
  await ask(rt, "s", { agent: "peer", card: CARD, request });
  store.require("peer").agent.frontDesk.turnEntryId = store.view("peer").at(-1)?.id ?? null;
  const why = "so the visit is confirmed";
  const { ref } = await startTask(rt, "peer", { ...work, brief: "Use the July thread.", why });
  const task = store.task("peer", ref)!;
  const blocks = `${asked(request)}\n\n${DESK_TEXT_PEER_HEADING}\n${fence("Use the July thread.")}\n\n${said(original)}`;
  expect(task.brief).toStartWith(blocks);
  expect(task.brief).toContain(`Why, as the front desk put it: «${why}».`);
  expect(comments[1]).toStartWith(`REQUEST\n${asked(request)}\n\n${said(original)}`);
  expect(comments[2]).toStartWith(`REQUEST\n${blocks}`);
  await userTurn(store, "peer", "Продолжи.");
  await tellTask(rt, "peer", { ref, mode: "queue", message: "Only the first part." });
  expect(comments).toHaveLength(4);
  expect(comments[3]).toStartWith(
    `REQUEST\n${USER_INSTRUCTION_HEADING}\n${fence("Продолжи.")}\n\n${DESK_TEXT_HEADING}\n${fence("Only the first part.")}`,
  );
});
