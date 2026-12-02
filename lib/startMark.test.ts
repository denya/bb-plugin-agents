// Security 0.4.2 (high): each later use of work adds its start mark; a
// say/thread/routine origin and a taint are never cleared by a clean use.

import { expect, test } from "bun:test";
import { markTainted } from "./ask.ts";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { addStartMark } from "./tasks.ts";
import type { Task, UserEntry } from "./types.ts";

async function turn(
  rt: Awaited<ReturnType<typeof fakeRuntime>>["rt"],
  sender: UserEntry["sender"],
) {
  const e = (await rt.store.append("s", {
    kind: "user",
    text: "go on",
    clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "x")}`,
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
  })) as UserEntry;
  startTurn(rt.store.require("s").agent.frontDesk, e.id);
}

test("a tell from a say turn marks the work; a later clean or tainted use never clears it", async () => {
  const { rt } = await fakeRuntime({});
  const task = { ref: "t_mark01", title: "W", state: "done" } as unknown as Task;
  rt.store.require("s").tasks.tasks.push(task);
  await turn(rt, { kind: "cli" });
  addStartMark(rt, "s", task);
  expect(task.startOrigin).toBe("say");
  await turn(rt, { kind: "user" });
  markTainted(rt, "s");
  addStartMark(rt, "s", task);
  expect(task).toMatchObject({ startOrigin: "say", startTainted: true });
  await turn(rt, { kind: "user" });
  addStartMark(rt, "s", task);
  expect(task).toMatchObject({ startOrigin: "say", startTainted: true });
});
