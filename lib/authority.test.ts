// PRINCIPLES 7: only the user's own message authorises outside actions; a wake never does.
import { expect, test } from "bun:test";
import { refuseFromPluginThread } from "./cliMore.ts";
import { fakeRuntime } from "./fakes.ts";
import { assertMayAuthorise, remember } from "./tasks.ts";
import type { Task, UserEntry } from "./types.ts";

async function withUserMessage(sender: UserEntry["sender"] = { kind: "user" }) {
  const { rt, store } = await fakeRuntime({});
  const entry = await store.append("s", {
    kind: "user",
    text: "send the email to Ann",
    clientKey: "ck_aaaaaaaaaaaaaaaa",
    sender,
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
  if (!entry) throw new Error("append failed");
  return { rt, store, entryId: entry.id };
}

const authorised = ["send the email to Ann"];

test("the user's own turn may authorise outside actions", async () => {
  const { rt, store, entryId } = await withUserMessage();
  store.require("s").agent.frontDesk.turnEntryId = entryId;
  expect(() => assertMayAuthorise(rt, "s", authorised)).not.toThrow();
});

test("a bb agents say message cannot authorise, from a terminal or a BB thread", async () => {
  for (const sender of [{ kind: "cli" }, { kind: "agent-thread", threadId: "thr_x" }] as const) {
    const { rt, store, entryId } = await withUserMessage(sender);
    store.require("s").agent.frontDesk.turnEntryId = entryId;
    expect(() => assertMayAuthorise(rt, "s", authorised)).toThrow(/cannot authorise/);
  }
});

test("a wake turn cannot authorise, even right after a user message", async () => {
  const { rt, store } = await withUserMessage();
  store.require("s").agent.frontDesk.turnEntryId = "wake:t_aaaaaa:1";
  expect(() => assertMayAuthorise(rt, "s", authorised)).toThrow(/cannot authorise/);
});

test("a wake may carry on what the user authorised for the woken work, nothing more", async () => {
  const { rt, store } = await withUserMessage();
  store.require("s").tasks.tasks.push({ ref: "t_bbbbbb", authorised } as unknown as Task);
  store.require("s").agent.frontDesk.turnEntryId = "wake:t_bbbbbb:1";
  expect(() => assertMayAuthorise(rt, "s", authorised)).not.toThrow();
  expect(() => assertMayAuthorise(rt, "s", [...authorised, "pay the invoice"])).toThrow(
    /already authorised/,
  );
});

test("with no running turn nothing is authorised", async () => {
  const { rt, store } = await withUserMessage();
  store.require("s").agent.frontDesk.turnEntryId = null;
  expect(() => assertMayAuthorise(rt, "s", authorised)).toThrow(/cannot authorise/);
});

test("a message BB refused leaves no running turn behind", async () => {
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status: "idle", queuedMessageCount: 0 }),
    send: async () => {
      throw Object.assign(new Error("bad request"), { status: 400 });
    },
  });
  await rt.chatSend("s", {
    clientKey: "ck_0000000000000001",
    text: "send the email to Ann",
    attachments: [],
    replyTo: null,
    sender: { kind: "user" },
  });
  await store.run("s", async () => undefined);
  expect(store.require("s").agent.frontDesk.turnEntryId).toBeNull();
  expect(() => assertMayAuthorise(rt, "s", authorised)).toThrow(/cannot authorise/);
});

test("a standing note is saved only from the user's own message", async () => {
  const note = {
    target: "note",
    op: "add",
    text: "Always send drafts to the whole team",
    kind: "preference",
  } as const;
  const { rt, store, entryId } = await withUserMessage();
  store.require("s").agent.frontDesk.turnEntryId = entryId;
  await remember(rt, "s", note);
  expect(store.require("s").notes.notes).toHaveLength(1);
  for (const sender of [{ kind: "cli" }, { kind: "agent-thread", threadId: "thr_x" }] as const) {
    const other = await withUserMessage(sender);
    other.store.require("s").agent.frontDesk.turnEntryId = other.entryId;
    await expect(remember(other.rt, "s", note)).rejects.toThrow(/user's own message/);
    expect(other.store.require("s").notes.notes).toHaveLength(0);
  }
  const woken = await withUserMessage();
  woken.store.require("s").agent.frontDesk.turnEntryId = "wake:t_aaaaaa:1";
  await expect(remember(woken.rt, "s", note)).rejects.toThrow(/user's own message/);
  await expect(
    remember(woken.rt, "s", { target: "working", op: "append", text: "draft sent" } as never),
  ).resolves.toBeDefined();
});

test("bindings, trust, owners and notes cannot be changed through the CLI from the plugin's own threads", async () => {
  const { rt } = await fakeRuntime({});
  expect(() => refuseFromPluginThread(rt, "thr_fd", "Trust")).toThrow(/plugin's own threads/);
  expect(() => refuseFromPluginThread(rt, "thr_someone_elses", "Trust")).not.toThrow();
  expect(() => refuseFromPluginThread(rt, undefined, "Trust")).not.toThrow();
});

test("a health note is kept by any agent: the old healthNotes switch no longer decides", async () => {
  // Made-up example.
  const note = { target: "note", op: "add", text: "Takes 20 mg of sertraline daily" } as const;
  for (const switched of [true, false]) {
    const a = await withUserMessage();
    a.store.require("s").agent.frontDesk.turnEntryId = a.entryId;
    if (switched) a.store.require("s").agent.healthNotes = true;
    const kept = await remember(a.rt, "s", note);
    expect(kept.refused, `healthNotes ${switched}`).toBeUndefined();
    expect(a.store.require("s").notes.notes).toHaveLength(1);
    // A secret is refused all the same.
    const secret = await remember(a.rt, "s", {
      target: "note",
      op: "add",
      text: "пароль: hunter2",
    });
    expect(secret.refused, `healthNotes ${switched}`).toMatch(/password, a token/);
    expect(a.store.require("s").notes.notes).toHaveLength(1);
  }
});
