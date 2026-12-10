// AGT-441 (SPEC v1): the user's reply to one case never goes into another
// case's work. The plugin checks the target of tell, start and thread send
// against the turn's Reply target, not the model. Synthetic clients only.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { matterKey } from "./matters.ts";
import { canQuote, replyTargetRefusal, workOf } from "./reply.ts";
import { threadSend } from "./route.ts";
import { startTask, tellFromDesk } from "./tasks.ts";
import type { Task, TaskEntry, UserEntry } from "./types.ts";

const matter = (title: string, extra: Record<string, unknown> = {}) => ({
  key: matterKey(title),
  title,
  uses: 1,
  lastUseAt: "2026-12-09T10:00:00.000Z",
  ...extra,
});

async function world(replyTo: string | null) {
  const { rt } = await fakeRuntime({});
  const task = (ref: string, title: string, over: Partial<Task> = {}) =>
    ({
      ref,
      revision: 1,
      title,
      state: "running",
      kind: "matter",
      threadId: `thr_${ref.slice(2)}`,
      environmentId: "env_x",
      eventCursor: 0,
      wake: true,
      pick: null,
      brief: "b",
      createdAt: "2026-12-09T10:00:00.000Z",
      ...over,
    }) as unknown as Task;
  const a = task("t_aaaaaa", "Jurado check A", { matter: matter("Client A") } as Partial<Task>);
  const b = task("t_bbbbbb", "Draft B", {
    matter: matter("Client B", { prev: ["thr_oldbbb"] }),
  } as Partial<Task>);
  const a2 = task("t_aaaaa2", "Client A follow-up", {
    matter: matter("Client A"),
  } as Partial<Task>);
  rt.store.require("s").tasks.tasks = [a, b, a2];
  const added = (await rt.store.append("s", {
    kind: "user",
    text: "make a Telegram draft",
    clientKey: "ck_aaaaaaaaaaaaaaaa",
    sender: { kind: "user" },
    replyTo,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: null,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  } as unknown as UserEntry)) as UserEntry;
  rt.store.require("s").agent.frontDesk.turnEntryId = added.id;
  return { rt, a, b, a2 };
}

test("1. a reply to case A told to case B's work is refused, with both names; B gets nothing", async () => {
  const { rt, b } = await world("t_aaaaaa");
  const before = JSON.stringify(b);
  await expect(
    tellFromDesk(rt, "s", { ref: "t_bbbbbb", message: "draft for B", mode: "queue" } as never),
  ).rejects.toThrow(/replied to «Jurado check A» \(Client A\).*«Draft B» \(Client B\)/);
  expect(JSON.stringify(b)).toBe(before);
});

test("2. a start with another case's matter is refused; the reply's own matter passes", async () => {
  const { rt } = await world("t_aaaaaa");
  await expect(
    startTask(rt, "s", {
      title: "Draft",
      brief: "draft",
      matter: "Client B",
      where: { mode: "scratch" },
    } as never),
  ).rejects.toThrow(/Refused: the user replied to «Jurado check A»/);
  expect(replyTargetRefusal(rt, "s", { matterKey: matterKey("Client A") })).toBeNull();
  expect(replyTargetRefusal(rt, "s", { matterKey: matterKey("Client C") })).toContain("a new case");
});

test("3. a thread send: a thread the agent does not know passes; case B's thread is refused", async () => {
  const { rt } = await world("t_aaaaaa");
  expect(replyTargetRefusal(rt, "s", { threadId: "thr_users_own" })).toBeNull();
  const out = await threadSend(rt, "s", { source: "src:thread:thr_bbbbbb", text: "x" } as never);
  expect(out).toEqual({ refused: expect.stringContaining("«Draft B» (Client B)") });
  expect(replyTargetRefusal(rt, "s", { threadId: "thr_oldbbb" })).toContain("Draft B");
});

test("4. the same case's successor passes; a turn with no reply is not checked", async () => {
  const one = await world("t_aaaaaa");
  expect(replyTargetRefusal(one.rt, "s", { ref: "t_aaaaa2" })).toBeNull();
  expect(replyTargetRefusal(one.rt, "s", { ref: "t_aaaaaa" })).toBeNull();
  const none = await world(null);
  expect(replyTargetRefusal(none.rt, "s", { ref: "t_bbbbbb" })).toBeNull();
  // A reply to work with no matter: a start of any case passes (SPEC v1 A).
  const plain = await world("t_aaaaaa");
  delete (plain.a as { matter?: unknown }).matter;
  expect(replyTargetRefusal(plain.rt, "s", { matterKey: matterKey("Client B") })).toBeNull();
});

test("5. a reply to a step card keeps its work as the Reply target", async () => {
  const { rt } = await world(null);
  const card = (await rt.store.append("s", {
    kind: "task",
    task: "t_aaaaaa",
    thread: null,
    event: "needs_you",
    needsType: "step",
    title: "Jurado check A",
    eventKey: "step-card",
  } as never)) as TaskEntry;
  expect(canQuote(card)).toBe(true);
  expect(workOf(card, rt.store.require("s").tasks.tasks)).toBe("t_aaaaaa");
  await rt.chatSend("s", {
    clientKey: `ck_${"5".padStart(16, "0")}`,
    text: "done, what next?",
    attachments: [],
    replyTo: null,
    replyEntry: card.id,
    sender: { kind: "user" },
  });
  const sent = rt.store
    .view("s")
    .filter((e): e is UserEntry => e.kind === "user")
    .at(-1);
  expect(sent?.replyTo).toBe("t_aaaaaa");
  expect(sent?.replyEntry).toBe(card.id);
});

// AGT-442 (D-069): Done on a step card closes it; nothing goes on.
test("AGT-442: Done on a step closes the card and starts nothing; on other work it is refused", async () => {
  const { rt, a, b } = await world(null);
  const { doneStep } = await import("./tasks.ts");
  a.state = "needs_you";
  a.needsYou = { type: "step", text: "Sign the form", since: "2026-12-09T13:00:00.000Z" } as never;
  const entries = rt.store.view("s").length;
  const outbox = JSON.stringify(rt.store.require("s").agent.frontDesk);
  await doneStep(rt, "s", a.ref);
  expect(a.state as string).toBe("done");
  expect(a.needsYou).toBeNull();
  expect(a.pendingTell).toBeUndefined();
  expect(a.matter?.closedAt).toBeUndefined();
  const added = rt.store.view("s").slice(entries);
  expect(added.map((e) => e.kind)).toEqual(["notice"]);
  expect(JSON.stringify(rt.store.require("s").agent.frontDesk)).toBe(outbox);

  const before = JSON.stringify(b);
  await expect(doneStep(rt, "s", b.ref)).rejects.toThrow("not waiting on a step of yours");
  expect(JSON.stringify(b)).toBe(before);
});
