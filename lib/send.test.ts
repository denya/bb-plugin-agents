// AGT-606: what a routine's own send does at the edges: mixed groups at dispatch, two copies
// of one send, the bounds of the owner's say, and routines without approved sections.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeRuntime, userTurn } from "./fakes.ts";
import { saveRoutine } from "./routines.ts";
import { resolveSend, sendDispatch, sendStatus, submitSend, sweepSends } from "./send.ts";
import { newAgentJson } from "./store.ts";
import type { EventRowLike } from "./turns.ts";
import type { Task } from "./types.ts";

const T = "thr_alpha";
const RUN = "thr_run1";
type Text = { type: string; text?: string };
type Row = {
  id: string;
  originPluginId: string | null;
  senderThreadId: string | null;
  content: Text[];
};

const clean: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  setSystemTime();
  while (clean.length) await clean.pop()?.();
});

/** A running routine run beside one open thread; `answer` is what BB says to a send. */
async function world(sections = true) {
  setSystemTime(new Date("2026-03-10T12:00:00Z"));
  const space = await mkdtemp(join(tmpdir(), "send-"));
  const file = join(space, "text.txt");
  await writeFile(file, "Blue signal");
  const rows: EventRowLike[] = [];
  const queue: Row[] = [];
  const sent: Text[][] = [];
  const on = { answer: async (_input: Text[]): Promise<unknown> => ({}) };
  const push = (type: string, data: unknown, turnId?: string) =>
    rows.push({
      seq: rows.length + 1,
      type,
      createdAt: Date.now(),
      scope: turnId ? { kind: "turn", turnId } : { kind: "thread" },
      data,
    });
  const thread = (id: string) => ({
    id,
    title: "Alpha",
    projectId: "proj_personal",
    sectionId: "sec_blue",
    environmentId: "env_1",
    providerId: "first",
    visibility: "visible",
    status: "idle",
    parentThreadId: null,
    originPluginId: null,
  });
  const { rt, root } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => thread(threadId),
      defaultExecutionOptions: async () => ({ permissionMode: "auto", model: "one" }),
      send: async ({ input }: { input: Text[] }) => {
        sent.push(input);
        await on.answer(input);
        return { delivery: "sent", messageSequence: rows.length };
      },
      events: {
        list: async ({ afterSeq, order }: { afterSeq?: string; order?: string }) => {
          const page = rows.filter((r) => r.seq > Number(afterSeq ?? 0));
          return (order === "desc" ? page.reverse() : page).slice(0, 100);
        },
      },
      queuedMessages: { list: async () => queue },
    },
    {
      threadSections: { list: async () => [{ id: "sec_blue", name: "Blue" }] },
      environments: { get: async () => ({ id: "env_1", hostId: "host_1", path: space }) },
    },
  );
  clean.push(async () => {
    rt.dispose();
    await Promise.all([root, space].map((p) => rm(p, { recursive: true, force: true })));
  });
  rt.timers.set = () => {};
  rt.targetQuota = async () => ({ state: "free" });
  await userTurn(rt.store, "s", "Watch the signals.");
  const saved = await saveRoutine(rt, "s", {
    title: "Signals",
    label: "Daily",
    when: { type: "cron", cron: "0 9 * * *", timezone: "UTC" },
    brief: "Report new signals.",
    confirmed: true,
    ...(sections ? { sendSections: [{ section: "sec_blue" }] } : {}),
  });
  if (!("id" in saved)) throw new Error(JSON.stringify(saved));
  const rec = rt.store.require("s");
  const r = rec.routines.routines[0];
  if (!r) throw new Error("no routine");
  rec.tasks.tasks.push({
    ref: "t_run001",
    threadId: RUN,
    title: "Signals",
    revision: 1,
    state: "running",
    kind: "text",
    createdAt: new Date().toISOString(),
    routine: { id: r.id, title: r.title, rev: r.rev, run: "rr_00000001", report: "always" },
  } as unknown as Task);
  rt.roles.set(RUN, { slug: "s", role: "worker", ref: "t_run001" });
  const request = (input: Text[]) => {
    const requestId = `req_${rows.length + 1}`;
    push("client/turn/requested", { originPluginId: "agents", requestId, input });
  };
  const hook = (messages: Partial<Row>[]) =>
    sendDispatch(rt, {
      thread: thread(T),
      attempt: "start-turn",
      input: { text: "", blocks: [] },
      requestedExecution: { providerId: "first", model: "one", permissionMode: "auto" },
      queuedMessages: messages,
    } as never);
  return {
    rt,
    r,
    rows,
    sent,
    on,
    request,
    hook,
    start: () => push("turn/started", {}, `turn_${rows.length}`),
    sweep: () => sweepSends(rt),
    submit: (key = "one") => submitSend(rt, RUN, { key, file, to: T, events: [] }),
    status: (key = "one") => sendStatus(rt, undefined, "s", { key }),
    resolve: (id: string, how: "arrived" | "resend" | "drop") =>
      resolveSend(rt, undefined, "s", id, how, "Looked"),
  };
}
const later = (minutes: number) => setSystemTime(new Date(Date.now() + minutes * 60_000));

test("dispatch: a person's message beside a send is theirs, a quoted mark is no send", async () => {
  const w = await world();
  await w.submit();
  await w.sweep();
  const content = w.sent[0] ?? [];
  const own: Row = { id: "q1", originPluginId: "agents", senderThreadId: RUN, content };
  const plain = [{ type: "text", text: "Mine" }];
  const person = { originPluginId: null, senderThreadId: null, content: plain };
  expect(await w.hook([own])).toEqual({ action: "proceed" });
  // Not refused, and not waved through either: the other rules still judge the group.
  expect(await w.hook([own, person])).toBeNull();
  expect(await w.hook([{ ...person, senderThreadId: "thr_other", content }])).toBeNull();
  // BB's own line about the sender is not a change of the text; one mark twice is.
  const led = [
    { type: "text", text: `[bb message from thread:${RUN}]\n\n${content[0]?.text ?? ""}` },
  ];
  expect(await w.hook([{ ...own, content: led }])).toEqual({ action: "proceed" });
  expect((await w.hook([own, { ...own, id: "q2" }]))?.action).toBe("reject");
  expect((await w.status()).state).toBe("sending");
});

test("two copies: a late start of the first settles the send and voids the second", async () => {
  const w = await world();
  w.on.answer = async () => {
    throw new Error("connection lost");
  };
  const { id } = await w.submit();
  await w.sweep();
  later(3);
  await w.sweep();
  expect((await w.status()).state).toBe("uncertain");
  await w.resolve(id, "resend");
  await w.sweep();
  expect(w.sent).toHaveLength(2);
  w.request(w.sent[0] ?? []);
  w.start();
  await w.sweep();
  expect(await w.status()).toMatchObject({ state: "delivered", attempts: 2 });
  const second = { originPluginId: "agents", senderThreadId: RUN, content: w.sent[1] ?? [] };
  expect((await w.hook([second]))?.action).toBe("reject");
});

test("the owner drops nothing on its way and gets no sixth copy", async () => {
  const w = await world();
  w.on.answer = async () => {
    throw new Error("connection lost");
  };
  const { id } = await w.submit();
  for (let n = 1; n <= 5; n++) {
    await w.sweep();
    expect(w.sent).toHaveLength(n);
    await expect(w.resolve(id, "drop")).rejects.toMatchObject({ code: "refused" });
    later(3);
    await w.sweep();
    expect((await w.status()).state).toBe("uncertain");
    if (n < 5) await w.resolve(id, "resend");
  }
  await expect(w.resolve(id, "resend")).rejects.toMatchObject({ code: "refused" });
  await w.sweep();
  expect(w.sent).toHaveLength(5);
});

test("no right without approved sections, nor into another agent's thread", async () => {
  const plain = await world(false);
  await expect(plain.submit()).rejects.toMatchObject({ code: "forbidden" });
  const row = {
    originPluginId: null,
    senderThreadId: RUN,
    content: [{ type: "text", text: "As before" }],
  };
  expect(await plain.hook([row])).toBeNull();
  const w = await world();
  await w.rt.store.create(newAgentJson({ slug: "peer", name: "Peer" }), "");
  w.rt.store.bindings.threads[T] = { agent: "peer" } as never;
  await expect(w.submit()).rejects.toMatchObject({ code: "forbidden" });
});
