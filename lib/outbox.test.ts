// Regression test for "two messages back to back get one answer": each
// message must reach the front desk on its own turn, in order.
import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import type { UserEntry } from "./types.ts";

test("messages sent while the front desk works each get their own turn, in order", async () => {
  let status = "idle";
  const sent: string[] = [];
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status, queuedMessageCount: 0 }),
    send: async (args: { input: Array<{ text: string; visibility?: string }> }) => {
      sent.push(
        args.input
          .filter((i) => !i.visibility)
          .map((i) => i.text)
          .join(""),
      );
      status = "active";
      return { ok: true, delivery: "sent", messageSequence: sent.length };
    },
  });
  const say = (n: number) =>
    rt.chatSend("s", {
      clientKey: `ck_${String(n).padStart(16, "0")}`,
      text: `m${n}`,
      attachments: [],
      replyTo: null,
      sender: { kind: "user" },
    });

  await say(1);
  await say(2);
  await say(3);
  expect(sent).toEqual(["m1"]);
  const held = store.view("s").filter((e): e is UserEntry => e.kind === "user" && e.held === true);
  expect(held.map((e) => [e.text, e.delivery])).toEqual([
    ["m2", "queued"],
    ["m3", "queued"],
  ]);

  const settle = async () => {
    status = "idle";
    rt.onThreadSettled({ id: "thr_fd" } as never);
    await store.run("s", async () => undefined);
  };
  await settle();
  expect(sent).toEqual(["m1", "m2"]);
  await settle();
  expect(sent).toEqual(["m1", "m2", "m3"]);
  await settle();
  expect(sent).toEqual(["m1", "m2", "m3"]);
  const users = store.view("s").filter((e): e is UserEntry => e.kind === "user");
  expect(users.map((e) => [e.text, e.delivery, e.held ?? false])).toEqual([
    ["m1", "sent", false],
    ["m2", "sent", false],
    ["m3", "sent", false],
  ]);
});
