// A front-desk turn that answers the user's message with [[silent]] and changes
// nothing leaves a notice; silence after started work or a note does not.

import { expect, test } from "bun:test";
import { fakeRuntime, userTurn } from "./fakes.ts";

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
  rt.store.require("s").agent.frontDesk.turnEntryId = "wake:t_aaaaaa:1";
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
