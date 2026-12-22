// AGT-600 (SPEC v1): a reply stays with the work it answers; no foreign text in a brief.
// Topics are invented. Replaces the reproduction of 22.12: the tie is `task.topic`, not a copied matter.
import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { findMatter, matterKey } from "./matters.ts";
import { replyTargetRefusal } from "./reply.ts";
import { startTask } from "./tasks.ts";
import type { Task, UserEntry } from "./types.ts";

const at = "2026-12-09T10:00:00.000Z";
const m = (t: string, extra = {}) => ({
  key: matterKey(t),
  title: t,
  uses: 1,
  lastUseAt: at,
  ...extra,
});
const A = "t_aaaaaa";
const B = "t_bbbbbb";

async function world(
  o: { a?: object; b?: object; replyTo?: string | null; text?: string; before?: object } = {},
) {
  const { rt } = await fakeRuntime({});
  const base = {
    revision: 1,
    state: "done",
    kind: "other",
    environmentId: "env_x",
    eventCursor: 0,
    wake: true,
    pick: null,
    brief: "b",
    createdAt: at,
  };
  rt.store.require("s").tasks.tasks = [
    { ...base, ref: A, title: "Topic A plan", threadId: "thr_a", matter: m("Topic A"), ...o.a },
    { ...base, ref: B, title: "Topic B letter", threadId: "thr_b", matter: m("Topic B"), ...o.b },
  ] as unknown as Task[];
  if (o.before) await rt.store.append("s", o.before as never);
  await say(rt, o.text ?? "how late was that one?", o.replyTo === undefined ? A : o.replyTo);
  return rt;
}
type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
let n = 0;
async function say(rt: Rt, text: string, replyTo: string | null) {
  const e = (await rt.store.append("s", {
    kind: "user",
    text,
    clientKey: `ck_${String(++n).padStart(16, "0")}`,
    sender: { kind: "user" },
    replyTo,
    attachments: [],
    delivery: "sent",
  } as never)) as UserEntry;
  rt.store.require("s").agent.frontDesk.turnEntryId = e.id;
}
const start = (rt: Rt, over: object = {}) =>
  startTask(rt, "s", {
    title: "Dates",
    brief: "Check the dates",
    kind: "other",
    separate: true,
    confirmedResult: null,
    where: { mode: "scratch" },
    ...over,
  } as never);
const refusal = (rt: Rt, t: Parameters<typeof replyTargetRefusal>[2]) =>
  replyTargetRefusal(rt, "s", t);
const result = {
  kind: "task",
  task: A,
  thread: null,
  event: "result",
  title: "Topic A papers",
  text: "both files are complete",
  eventKey: "r1",
};

test("R1 a start titled B in a reply to A is tied to A; A's own record and thread get nothing", async () => {
  const rt = await world();
  const own = JSON.stringify(rt.store.task("s", A));
  const t = rt.store.task("s", (await start(rt, { title: "Topic B: dates" })).ref);
  expect(t?.topic).toEqual({ ref: A, title: "Topic A plan", key: matterKey("Topic A") });
  expect(JSON.stringify(rt.store.task("s", A))).toBe(own);
});
test("R1b the tie takes no matter: the topic's next use still goes to A's own thread", async () => {
  const rt = await world();
  const t = rt.store.task("s", (await start(rt)).ref);
  expect(t?.matter).toBeUndefined();
  expect(findMatter(rt.store.require("s").tasks.tasks, matterKey("Topic A"))?.ref).toBe(A);
});
test("R1c a reply to the tied work keeps the first work as the root", async () => {
  const rt = await world({ a: { matter: undefined } });
  const one = (await start(rt)).ref;
  await say(rt, "and the next one", one);
  const two = (await start(rt, { title: "More" })).ref;
  expect(rt.store.task("s", two)?.topic?.ref).toBe(A);
  expect(refusal(rt, { ref: A })).toBeNull();
  expect(refusal(rt, { ref: one })).toBeNull();
});
test("R2 the answered work was routed (no matter): B's matter and B's thread are refused, A's pass", async () => {
  const rt = await world({
    a: {
      matter: undefined,
      threadId: null,
      route: { threadId: "thr_a", key: "topic a", matterKey: matterKey("Topic A") },
    },
  });
  expect(refusal(rt, { matterKey: matterKey("Topic B") })).toContain("Refused");
  expect(refusal(rt, { threadId: "thr_b" })).toContain("Refused");
  expect(refusal(rt, { ref: B })).toContain("Refused");
  expect(refusal(rt, { matterKey: matterKey("Topic A") })).toBeNull();
  expect(refusal(rt, { threadId: "thr_a" })).toBeNull();
});
test("R2b the answered work is a one-off: a known matter is refused, closed too; a new one passes, tied to A", async () => {
  const rt = await world({
    a: { matter: undefined },
    b: { matter: m("Topic B", { closedAt: at }) },
  });
  expect(refusal(rt, { matterKey: matterKey("Topic B") })).toContain("Refused");
  const t = rt.store.task("s", (await start(rt, { matter: "Topic C" })).ref);
  expect(t?.matter?.key).toBe(matterKey("Topic C"));
  expect(t?.topic?.ref).toBe(A);
});
test("R2c a thread nobody knows passes; B's thread passes when the user's own text names its id", async () => {
  expect(refusal(await world(), { threadId: "thr_users_own" })).toBeNull();
  const rt = await world({ text: "send this to @thread:thr_b" });
  expect(refusal(rt, { threadId: "thr_b" })).toBeNull();
  expect(rt.store.task("s", (await start(rt)).ref)?.topic?.ref).toBe(A);
});
test("R3 no reply mark: A's result stays out of B's brief, which says so in one line", async () => {
  const rt = await world({ replyTo: null, before: result });
  const task = rt.store.task("s", (await start(rt, { matter: "Topic B" })).ref);
  expect(JSON.stringify(task)).not.toContain("both files are complete");
  const t = task?.pendingTell?.text ?? "";
  expect(t.match(/Left out: /g)?.length).toBe(1);
});
test("R3b the same for new work with no matter", async () => {
  const rt = await world({ replyTo: null, before: result });
  const t = JSON.stringify(rt.store.task("s", (await start(rt)).ref));
  expect(t).not.toContain("both files are complete");
  expect(t).toContain("Topic A plan");
});
test("R3 controls: A's result reaches A; a plain message of the desk reaches any work", async () => {
  const a = await world({ replyTo: null, before: result });
  expect(JSON.stringify(a.store.task("s", (await start(a, { matter: "Topic A" })).ref))).toContain(
    "both files are complete",
  );
  const b = await world({
    replyTo: null,
    text: "yes",
    before: { kind: "agent", text: "Shall I compare three options?" },
  });
  expect(JSON.stringify(b.store.task("s", (await start(b)).ref))).toContain(
    "compare three options",
  );
});
test("R4 no reply mark: nothing is tied and nothing is refused", async () => {
  const rt = await world({ replyTo: null });
  expect(rt.store.task("s", (await start(rt)).ref)?.topic).toBeUndefined();
  expect(refusal(rt, { ref: B })).toBeNull();
});
test("R3c a desk message about A (its wake reply) counts as A's text", async () => {
  const rt = await world({
    replyTo: null,
    text: "yes",
    before: { kind: "agent", text: "Both files are complete. Shall I file them?", about: A },
  });
  const t = JSON.stringify(rt.store.task("s", (await start(rt)).ref));
  expect(t).not.toContain("Shall I file them");
  expect(t).toContain("Left out: ");
});
test("R3d another agent's request keeps the previous message it came with", async () => {
  const { rt } = await fakeRuntime({});
  const shown = {
    label: "the last message shown",
    text: "both files are complete",
    ts: at,
    entryId: "c_000001",
    work: { ref: "t_theirs", title: "Topic A papers" },
  };
  const e = (await rt.store.append("s", {
    kind: "user",
    text: "check it",
    clientKey: "ck_agentagentagent1",
    replyTo: null,
    attachments: [],
    delivery: "sent",
    sender: {
      kind: "agent",
      slug: "other",
      exchange: { id: "x_aaaaaa", asker: "other", depth: 1, chain: ["other"], origin: "user" },
      userSource: { text: "check it", ts: at, entryId: "c_000002" },
      shown,
    },
  } as never)) as UserEntry;
  rt.store.require("s").agent.frontDesk.turnEntryId = e.id;
  expect(JSON.stringify(rt.store.task("s", (await start(rt)).ref))).toContain(
    "both files are complete",
  );
});
