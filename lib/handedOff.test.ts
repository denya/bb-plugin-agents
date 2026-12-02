// AGT-207: the asker reports handed-off work from the receiver's live state.

import { expect, test } from "bun:test";
import { ask, setReturnScheduler } from "./exchange.ts";
import { fakeRuntime } from "./fakes.ts";
import { handedOffLines } from "./handedOff.ts";
import { newAgentJson } from "./store.ts";
import type { Task, UserEntry } from "./types.ts";

test("the purge replay: asked, the user approved at the owner directly, work runs; the asker sees «running since»", async () => {
  const { rt } = await fakeRuntime({});
  for (const [slug, name] of [
    ["sandbox-lead", "Lead"],
    ["sandbox-owner", "Owner"],
  ] as const)
    await rt.store.create(newAgentJson({ slug, name }), "Rules.");
  setReturnScheduler(() => undefined);
  rt.chatSend = (async (slug: string, input: { text: string; sender: UserEntry["sender"] }) =>
    rt.store.run(slug, () =>
      rt.store.append(slug, {
        kind: "user",
        text: input.text,
        clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "x")}`,
        sender: input.sender,
        replyTo: null,
        attachments: [],
        delivery: "sent",
        queuedMessageId: null,
        messageSequence: 1,
        intentSeq: 0,
        stateRange: null,
        historyFor: null,
        tasksHash: null,
      }),
    )) as unknown as typeof rt.chatSend;
  // Lead hands off the purge.
  expect(
    await ask(
      rt,
      "sandbox-lead",
      { agent: "Owner", request: "Purge the history of the repository" },
      { direct: true },
    ),
  ).toMatchObject({ state: "sent" });
  expect(handedOffLines(rt, "sandbox-lead").join("\n")).toContain("no answer yet");
  // The user approves directly in the owner's chat; the owner's work starts.
  await rt.store.append("sandbox-owner", {
    kind: "user",
    text: "Одобряю, делай",
    clientKey: "ck_userapproves000",
    sender: { kind: "user" },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 2,
    intentSeq: 0,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  });
  const started = new Date(Date.now() + 1000).toISOString();
  rt.store.require("sandbox-owner").tasks.tasks.push({
    ref: "t_purge1",
    title: "History purge",
    state: "running",
    createdAt: started,
    startedAt: started,
    finishedAt: null,
  } as unknown as Task);
  const text = handedOffLines(rt, "sandbox-lead").join("\n");
  expect(text).toContain("report status from these lines, never from memory");
  expect(text).toMatch(/work «History purge» running since \d\d:\d\d/);
  expect(text).toContain("the user wrote to «Owner» directly at");
  expect(text).not.toContain("no answer yet");
  // Nothing handed off: no lines at all.
  expect(handedOffLines(rt, "sandbox-owner")).toEqual([]);
});
