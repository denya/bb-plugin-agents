// B-013 L1 (AGT-29): Retry resends the message its notice is about, not the last one.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { newAgentJson } from "./store.ts";
import type { UserEntry } from "./types.ts";

async function say(rt: Awaited<ReturnType<typeof fakeRuntime>>["rt"], text: string) {
  return (await rt.store.append("s", {
    kind: "user",
    text,
    clientKey: `ck_${text.padEnd(16, "x").slice(0, 16)}`,
    sender: { kind: "user" },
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
}

test("Retry on a failed turn's notice resends that turn's message", async () => {
  const { rt } = await fakeRuntime({});
  await rt.store.create(newAgentJson({ slug: "s", name: "S" }), "Rules.");
  rt.store.require("s").agent.frontDesk.threadId = "thr_fd";
  const first = await say(rt, "first message");
  const notice = await rt.store.append("s", {
    kind: "notice",
    level: "error",
    text: "The agent's turn failed.",
    action: "retry-front-desk",
    retryEntry: first.id,
  });
  await say(rt, "second message");
  const sent: string[] = [];
  const r = rt as unknown as Record<string, unknown>;
  r.listEvents = async () => [];
  r.dispatchEntry = async (_s: string, e: UserEntry) => void sent.push(e.text);
  (rt.sdk.threads as unknown as { retry: () => Promise<never> }).retry = async () => {
    throw Object.assign(new Error("no failed turn"), { status: 409 });
  };
  await rt.retryFrontDesk("s", notice?.id);
  expect(sent).toEqual(["first message"]);
  // No notice named (an older client): the last message, as before.
  await rt.retryFrontDesk("s");
  expect(sent).toEqual(["first message", "second message"]);
});
