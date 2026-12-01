// A front-desk turn that answers the user's message with [[silent]] and changes
// nothing leaves a notice; silence after started work or a note does not.

import { expect, test } from "bun:test";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";

interface Row {
  seq: number;
  type: string;
  scope: { kind: string; turnId?: string };
  data: Record<string, unknown>;
}

async function setup() {
  const rows: Row[] = [];
  const { rt, store } = await fakeRuntime({
    events: {
      list: async (a: Record<string, unknown>) =>
        rows.filter((r) => r.seq > Number(a.afterSeq ?? 0)),
    },
  });
  const turn = (id: string, text: string) => {
    const s = rows.length;
    rows.push(
      {
        seq: s + 1,
        type: "client/turn/requested",
        scope: { kind: "thread" },
        data: { originPluginId: "agents", target: { kind: "new-turn" }, input: [] },
      },
      { seq: s + 2, type: "turn/started", scope: { kind: "turn", turnId: id }, data: {} },
      {
        seq: s + 3,
        type: "item/completed",
        scope: { kind: "turn", turnId: id },
        data: { item: { type: "agentMessage", text } },
      },
      {
        seq: s + 4,
        type: "turn/completed",
        scope: { kind: "turn", turnId: id },
        data: { status: "completed" },
      },
    );
  };
  const notices = () =>
    rt.store.view("s").filter((e) => e.kind === "notice" && e.text.includes("did not answer"));
  return { rt, store, turn, notices };
}

test("[[silent]] on the user's message with no action leaves one notice", async () => {
  const { rt, store, turn, notices } = await setup();
  const id = await userTurn(store, "s", "Что с категорией Taxi?");
  rt.turnActs.set("s", { entryId: id, acted: false });
  turn("t1", "[[silent]]");
  await rt.processThread("s", "thr_fd");
  expect(notices()).toHaveLength(1);
  expect(notices()[0]).toMatchObject({ action: "retry-front-desk" });
  // The same events read again add nothing.
  await rt.processThread("s", "thr_fd");
  expect(notices()).toHaveLength(1);
});

test("[[silent]] after started work or a saved note is fine", async () => {
  const { rt, store, turn, notices } = await setup();
  const id = await userTurn(store, "s", "Внеси три скриншота");
  rt.turnActs.set("s", { entryId: id, acted: false });
  rt.noteAction("s");
  turn("t1", "[[silent]]");
  await rt.processThread("s", "thr_fd");
  expect(notices()).toHaveLength(0);
});

test("a spoken answer, a wake, or a turn unknown after a restart leaves no notice", async () => {
  const { rt, store, turn, notices } = await setup();
  const id = await userTurn(store, "s", "Сколько на счету?");
  rt.turnActs.set("s", { entryId: id, acted: false });
  turn("t1", "1 200 €.");
  await rt.processThread("s", "thr_fd");
  expect(notices()).toHaveLength(0);
  // A wake is not the user's message.
  startTurn(rt.store.require("s").agent.frontDesk, "wake:t_aaaaaa:1");
  rt.turnActs.set("s", { entryId: "wake:t_aaaaaa:1", acted: false });
  turn("t2", "[[silent]]");
  await rt.processThread("s", "thr_fd");
  expect(notices()).toHaveLength(0);
  // After a restart the plugin does not know what the turn did.
  await userTurn(store, "s", "Ещё вопрос");
  rt.turnActs.clear();
  turn("t3", "[[silent]]");
  await rt.processThread("s", "thr_fd");
  expect(notices()).toHaveLength(0);
});

// A turn that ends with no message at all, or is cut short, on the user's own
// message: the same notice. Without it the message says "sent" and nothing
// follows (the chat hides "The agent was stopped.").
async function ended(status: "completed" | "interrupted", text: string | null) {
  const rows: Row[] = [];
  const { rt, store } = await fakeRuntime({
    events: {
      list: async (a: Record<string, unknown>) =>
        rows.filter((r) => r.seq > Number(a.afterSeq ?? 0)),
    },
  });
  rows.push(
    {
      seq: 1,
      type: "client/turn/requested",
      scope: { kind: "thread" },
      data: { originPluginId: "agents", target: { kind: "new-turn" }, input: [] },
    },
    { seq: 2, type: "turn/started", scope: { kind: "turn", turnId: "t1" }, data: {} },
    ...(text === null
      ? []
      : [
          {
            seq: 3,
            type: "item/completed",
            scope: { kind: "turn", turnId: "t1" },
            data: { item: { type: "agentMessage", text } },
          },
        ]),
    { seq: 4, type: "turn/completed", scope: { kind: "turn", turnId: "t1" }, data: { status } },
  );
  const unanswered = () =>
    rt.store.view("s").filter((e) => e.kind === "notice" && e.text.includes("did not answer"));
  return { rt, store, unanswered };
}

test("a turn that ends with no message on the user's message leaves the notice with Retry", async () => {
  const { rt, store, unanswered } = await ended("completed", null);
  const id = await userTurn(store, "s", "Что с визой Иванова?");
  rt.turnActs.set("s", { entryId: id, acted: false });
  await rt.processThread("s", "thr_fd");
  expect(unanswered()).toHaveLength(1);
  expect(unanswered()[0]).toMatchObject({ action: "retry-front-desk" });
  await rt.processThread("s", "thr_fd");
  expect(unanswered()).toHaveLength(1);
});

test("a turn cut short on the user's message leaves the notice too; after an action it does not", async () => {
  const a = await ended("interrupted", null);
  const id = await userTurn(a.store, "s", "Что с визой Иванова?");
  a.rt.turnActs.set("s", { entryId: id, acted: false });
  await a.rt.processThread("s", "thr_fd");
  expect(a.unanswered()).toHaveLength(1);

  const b = await ended("interrupted", null);
  const id2 = await userTurn(b.store, "s", "Внеси три скриншота");
  b.rt.turnActs.set("s", { entryId: id2, acted: false });
  b.rt.noteAction("s");
  await b.rt.processThread("s", "thr_fd");
  expect(b.unanswered()).toHaveLength(0);
});

test("a turn cut short leaves no notice on a wake or when the turn is unknown after a restart", async () => {
  // After a restart nothing is known about the turn: no notice.
  const a = await ended("interrupted", null);
  await userTurn(a.store, "s", "Что с визой Иванова?");
  await a.rt.processThread("s", "thr_fd");
  expect(a.unanswered()).toHaveLength(0);
  // A wake's turn is not a message of the user's.
  const b = await ended("completed", null);
  startTurn(b.store.require("s").agent.frontDesk, "wake:t_aaaaaa:1");
  b.rt.turnActs.set("s", { entryId: "wake:t_aaaaaa:1", acted: false });
  await b.rt.processThread("s", "thr_fd");
  expect(b.unanswered()).toHaveLength(0);
});
