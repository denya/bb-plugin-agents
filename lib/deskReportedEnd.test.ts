// AGT-576: the provider ended the agent's own chat turn as failed after its whole
// answer: the answer is a message like any other, with no failure line.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import type { EventRowLike } from "./turns.ts";
import type { NoticeEntry, UserEntry } from "./types.ts";

const LONG = `The usage limit is in the plan.\n\n${"- One checked line.\n".repeat(40)}\nThe last line.`;
const NOTICE =
  "There's an issue with the selected model (x-1). Run --model to pick a different model.";

/** One chat turn whose last message is `text`; a message the model wrote has a start. */
async function turn(text: string, error: object, written = true) {
  let rows: EventRowLike[] = [];
  const { rt } = await fakeRuntime({
    queuedMessages: { list: async () => [] },
    get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "idle" }),
    send: async () => ({ ok: true, delivery: "sent", messageSequence: 1 }),
    events: {
      list: async (a: { afterSeq?: string; types?: string[] }) =>
        rows.filter((r) => r.seq > Number(a.afterSeq ?? 0) && a.types?.includes(r.type)),
    },
  });
  await rt.chatSend("s", {
    clientKey: `ck_${"1".padStart(16, "0")}`,
    text: "what is the plan",
    attachments: [],
    replyTo: null,
    sender: { kind: "user" },
  });
  const asked = rt.store.view("s").find((e): e is UserEntry => e.kind === "user") as UserEntry;
  const fd = rt.store.require("s").agent.frontDesk;
  const threadId = fd.threadId as string;
  const item = { type: "agentMessage", id: "i1" };
  rows = [
    {
      type: "client/turn/requested",
      data: {
        originPluginId: rt.bb.pluginId,
        input: [{ type: "text", text: "q", visibility: "agent-only" }],
      },
    },
    { type: "turn/started", data: {} },
    ...(written ? [{ type: "item/started", data: { item: { ...item, text: "" } } }] : []),
    { type: "item/completed", data: { item: { ...item, text } } },
    { type: "provider/error", data: { message: "Provider error", ...error } },
    { type: "turn/completed", data: { status: "failed" } },
  ].map((r, i) => ({ seq: fd.eventCursor + i + 1, scope: { kind: "turn", turnId: "u1" }, ...r }));
  await rt.store.run("s", () => rt.processThread("s", threadId));
  const view = rt.store.view("s");
  return {
    asked,
    said: view.filter((e) => e.kind === "agent").map((e) => (e as { text: string }).text),
    failed: view.filter(
      (e): e is NoticeEntry => e.kind === "notice" && (e as NoticeEntry).level === "error",
    ),
  };
}

test("a whole answer before the provider's late error is the answer, long or short", async () => {
  for (const text of [LONG, "Yes, on Monday."]) {
    const { said, failed } = await turn(text, { detail: text });
    expect(said).toEqual([text]);
    expect(failed).toEqual([]);
  }
});

test("the provider's own notice, and a line cut by another error, stay failures with Retry", async () => {
  for (const own of [NOTICE, `API Error: 400 ${"<p>a proxy page</p>".repeat(30)}`]) {
    const notice = await turn(own, { detail: own }, false);
    expect(notice.said).toEqual([]);
    expect(notice.failed).toMatchObject([
      { text: `The agent's turn failed: ${own.slice(0, 300)}`, action: "retry-front-desk" },
    ]);
    expect(notice.failed[0]?.details).toBeUndefined();
  }

  // Another error: nobody can tell an interim line from the answer. Its words stay.
  const cut = await turn(LONG, { detail: "The connection was lost." });
  expect(cut.said).toEqual([]);
  expect(cut.failed).toMatchObject([
    { text: "The agent's turn failed: The connection was lost.", action: "retry-front-desk" },
  ]);
  expect(cut.failed[0]?.details).toEndWith("The last line.");
});
