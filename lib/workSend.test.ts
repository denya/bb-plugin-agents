// AGT-606: a routine's own send that opens a thread, and one that goes into an agent's work:
// what happens when BB refuses, when the owner gives up or tries again, and when the work moves.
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
import { followSends, sendMark } from "./workSend.ts";

const T = "thr_alpha";
const NEXT = "thr_beta";
const RUN = "thr_run1";
type Input = { type: string; text?: string }[];
type Call = { threadId: string; input: Input; senderThreadId?: string };
type How = "start" | "queue" | "lost" | number;

const clean: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  setSystemTime();
  while (clean.length) await clean.pop()?.();
});
const later = (minutes: number) => setSystemTime(new Date(Date.now() + minutes * 60_000));
const refusal = (status: number) => Object.assign(new Error("no"), { status });
const words = (input: Input) => input.map((i) => i.text ?? "").join("\n");

/** A running run of a routine that may open threads in one section; BB asks the real hook. */
async function world(text = "Blue signal") {
  setSystemTime(new Date("2026-03-10T12:00:00Z"));
  const space = await mkdtemp(join(tmpdir(), "work-"));
  const file = join(space, "text.txt");
  await writeFile(file, text);
  const uploads = new Map<string, Uint8Array>();
  const files = { down: false };
  const threads = new Map<string, Record<string, unknown>>();
  const notes = new Map<string, Record<string, unknown>>();
  const rows = new Map<string, EventRowLike[]>();
  const sent: Call[] = [];
  const spawned: string[] = [];
  const queue: Array<{ id: string; threadId: string; content: Input }> = [];
  /** What BB does with a message, once the hook let it through. */
  const on: { send: How; spawn: How } = { send: "start", spawn: "start" };
  const add = (id: string, patch: Record<string, unknown> = {}) =>
    threads.set(id, {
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
      ...patch,
    });
  const push = (id: string, type: string, data: unknown, turnId?: string) => {
    const list = rows.get(id) ?? [];
    rows.set(id, list);
    list.push({
      seq: list.length + 1,
      type,
      createdAt: Date.now(),
      scope: turnId ? { kind: "turn", turnId } : { kind: "thread" },
      data,
    });
  };
  const start = (id: string, input: Input) => {
    push(id, "client/turn/requested", { originPluginId: "agents", requestId: "req", input });
    push(id, "turn/started", {}, `turn_${id}`);
  };
  const hook = async (c: Call) =>
    (
      await sendDispatch(rt, {
        thread: threads.get(c.threadId),
        attempt: "start-turn",
        originPluginId: "agents",
        senderThreadId: c.senderThreadId ?? null,
        initiator: "agent",
        input: { text: words(c.input), blocks: c.input },
        requestedExecution: { providerId: "first", model: "one", permissionMode: "auto" },
        queuedMessages: [],
      } as never)
    )?.action;
  const deliver = async (c: Call, how: How) => {
    if (typeof how === "number") throw refusal(how);
    if (how === "lost") throw new Error("closed");
    if (how === "queue") {
      const row = { id: `q_${queue.length}`, threadId: c.threadId, content: c.input };
      queue.push(row);
      return { delivery: "queued", queuedMessage: row };
    }
    if ((await hook(c)) !== "proceed") throw refusal(403);
    start(c.threadId, c.input);
    return { delivery: "sent" };
  };
  const { rt, root } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => {
        const t = threads.get(threadId);
        if (!t) throw refusal(404);
        return { ...t, queuedMessageCount: 0 };
      },
      defaultExecutionOptions: async () => ({ permissionMode: "auto", model: "one" }),
      send: async (c: Call) => {
        sent.push(c);
        return deliver(c, on.send);
      },
      spawn: async (a: Call & Record<string, unknown>) => {
        const id = `thr_new${spawned.length + 1}`;
        spawned.push(id);
        // BB makes the row of the thread first: it stays, also when the message is refused.
        if (on.spawn !== "lost") {
          add(id, { originPluginId: "agents", sectionId: a.sectionId, title: a.title });
          notes.set(id, a.pluginMetadata as Record<string, unknown>);
        }
        await deliver({ ...a, threadId: id }, on.spawn);
        return { id };
      },
      list: async ({ archived, offset }: { archived?: boolean; offset?: number }) =>
        archived || offset ? [] : [...threads.values()].filter((t) => t.originPluginId),
      getPluginMetadata: async ({ threadId }: { threadId: string }) => notes.get(threadId) ?? {},
      experimental_listPluginMetadata: async () => ({
        threads: [...notes].map(([threadId, metadata]) => ({ threadId, metadata })),
      }),
      events: {
        list: async (a: { threadId: string; afterSeq?: string; order?: string }) => {
          const page = (rows.get(a.threadId) ?? []).filter((r) => r.seq > Number(a.afterSeq ?? 0));
          return (a.order === "desc" ? page.reverse() : page).slice(0, 100);
        },
      },
      queuedMessages: {
        list: async (a: { threadId: string }) => queue.filter((q) => q.threadId === a.threadId),
      },
    },
    {
      projects: {
        list: async () => [
          { id: "proj_personal", name: "Personal", kind: "personal", sources: [] },
        ],
        attachments: {
          upload: async (a: { projectId: string; filename: string; clientFile: Uint8Array }) => {
            if (files.down) throw new Error("down");
            uploads.set(a.filename, new Uint8Array(a.clientFile));
            return {
              type: "localFile",
              name: a.filename,
              path: a.filename,
              sourceProjectId: a.projectId,
              sizeBytes: a.clientFile.length,
            };
          },
          read: async (a: { path: string }) => ({ bytes: uploads.get(a.path) }),
        },
      },
      threadSections: { list: async () => [{ id: "sec_blue", name: "Blue" }] },
      environments: {
        get: async () => ({ id: "env_1", hostId: "host_1", path: space, status: "ready" }),
      },
    },
  );
  clean.push(async () => {
    rt.dispose();
    await Promise.all([root, space].map((p) => rm(p, { recursive: true, force: true })));
  });
  rt.timers.set = () => {};
  rt.targetQuota = async () => ({ state: "free" });
  Object.assign(rt.settings, {
    defaultWorkerProvider: "first",
    defaultWorkerModel: "one",
    workerPermissionMode: "auto",
  });
  add(RUN);
  await userTurn(rt.store, "s", "Watch the signals.");
  const saved = await saveRoutine(rt, "s", {
    title: "Signals",
    label: "Daily",
    when: { type: "cron", cron: "0 9 * * *", timezone: "UTC" },
    brief: "Report new signals.",
    confirmed: true,
    sendSections: [{ section: "sec_blue", mayOpen: true }],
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
    projectId: "proj_personal",
    environmentId: "env_1",
    createdAt: new Date().toISOString(),
    routine: { id: r.id, title: r.title, rev: r.rev, run: "rr_00000001", report: "always" },
  } as unknown as Task);
  rt.roles.set(RUN, { slug: "s", role: "worker", ref: "t_run001" });

  /** Finished work of another agent, in a thread the user sees. */
  const work = async () => {
    await rt.store.create(newAgentJson({ slug: "other", name: "Other" }), "");
    const task = {
      ref: "t_work01",
      threadId: T,
      title: "Alpha",
      state: "review",
      revision: 4,
      provider: "first",
      model: "one",
      kind: "text",
      where: { mode: "scratch" },
      createdAt: new Date().toISOString(),
      brief: "Compare.",
      authorised: ["earlier"],
      needsYou: null,
    } as unknown as Task;
    rt.store.require("other").tasks.tasks.push(task);
    rt.roles.set(T, { slug: "other", role: "worker", ref: task.ref });
    add(T, { originPluginId: "agents" });
    return task;
  };
  const submit = (key: string, where: Record<string, string>) =>
    submitSend(rt, RUN, { key, file, events: [], ...where });
  return {
    rt,
    r,
    on,
    add,
    sent,
    uploads,
    files,
    spawned,
    queue,
    threads,
    start,
    hook,
    work,
    open: (key = "one") => submit(key, { open: "topic", section: "sec_blue", title: "Alpha" }),
    to: (id: string, key = "one") => submit(key, { to: id }),
    sweep: () => sweepSends(rt),
    status: (key = "one") => sendStatus(rt, undefined, "s", { key }),
    settle: async (how: "resend" | "drop", key = "one") =>
      resolveSend(rt, undefined, "s", sendStatus(rt, undefined, "s", { key }).id, how, "Looked"),
  };
}

test("opening: a refused first message leaves its thread, and the next one goes into it", async () => {
  const w = await world();
  w.on.spawn = 403;
  await w.open();
  later(1);
  await w.open("two");
  await w.sweep();
  await w.sweep();
  expect(w.status()).toMatchObject({ state: "failed", attempts: 1 });
  // The key names one thread: BB made it, so nothing opens a second one.
  expect(w.spawned).toEqual(["thr_new1"]);
  expect(w.status("two")).toMatchObject({ state: "delivered", thread: "thr_new1" });
  // The thread is an ordinary target by its id too, though a plugin made it.
  await w.to("thr_new1", "three");
  await w.sweep();
  await w.sweep();
  expect(w.status("three").state).toBe("delivered");
});

test("opening: one in doubt holds the place until the owner drops it; then the next one opens", async () => {
  const w = await world();
  w.on.spawn = "lost";
  await w.open();
  later(1);
  await w.open("two");
  await w.sweep();
  later(3);
  await w.sweep();
  expect(w.status().state).toBe("uncertain");
  expect(w.status("two")).toMatchObject({ state: "queued", attempts: 0 });
  w.on.spawn = "start";
  await w.settle("drop");
  await w.sweep();
  await w.sweep();
  expect(w.spawned).toHaveLength(2);
  expect(w.status("two")).toMatchObject({ state: "delivered", thread: "thr_new2" });
  expect(w.status()).toMatchObject({ state: "dropped", attempts: 1 });
});

test("opening: rights taken away before the thread is opened stop it", async () => {
  const w = await world();
  w.add(T);
  await w.open();
  w.r.sendSections = [{ section: "sec_blue" }];
  // The edit changes the approved scope: what waited is not sent under the new rules.
  await w.sweep();
  expect(w.status().state).toBe("failed");
  expect(w.spawned).toHaveLength(0);
});

test("work: a message stopped in BB's queue frees the slot and gives no permission back", async () => {
  const w = await world();
  const task = await w.work();
  w.on.send = "queue";
  await w.to(T);
  await w.sweep();
  expect(task).toMatchObject({ state: "running", revision: 5, authorised: [] });
  w.r.paused = "user" as never;
  expect(await w.hook(w.sent[0] as Call)).toBe("reject");
  w.queue.length = 0;
  await w.sweep();
  expect(w.status().state).toBe("failed");
  expect(task).toMatchObject({ state: "review", revision: 5, authorised: [] });
  expect(w.rt.liveCount("other")).toBe(0);
});

test("work: BB was busy, so the work is as it was, and the next try opens the same revision", async () => {
  const w = await world();
  const task = await w.work();
  const before = structuredClone(task);
  w.on.send = 429;
  await w.to(T);
  await w.sweep();
  expect(task).toEqual(before);
  expect(w.status()).toMatchObject({ state: "queued", attempts: 1 });
  w.on.send = "start";
  later(2);
  await w.sweep();
  await w.sweep();
  expect(w.status()).toMatchObject({ state: "delivered", attempts: 2 });
  expect(task).toMatchObject({ state: "running", revision: 5 });
});

test("work: sent again by the owner, a message in doubt does not wait for its own dead revision", async () => {
  const w = await world();
  const task = await w.work();
  w.on.send = "lost";
  await w.to(T);
  await w.sweep();
  later(3);
  await w.sweep();
  expect(w.status().state).toBe("uncertain");
  expect(task.state).toBe("running");
  w.on.send = "start";
  await w.settle("resend");
  expect(task.state).toBe("review");
  await w.sweep();
  await w.sweep();
  expect(w.status()).toMatchObject({ state: "delivered", attempts: 2 });
  expect(task).toMatchObject({ state: "running", revision: 6 });
});

test("work: dropping a send leaves a later revision, and one whose thread works, alone", async () => {
  for (const how of ["later", "active"]) {
    const w = await world();
    const task = await w.work();
    w.on.send = "lost";
    await w.to(T);
    await w.sweep();
    later(3);
    await w.sweep();
    if (how === "later") task.revision++;
    else Object.assign(w.threads.get(T) ?? {}, { status: "active" });
    const { revision } = task;
    await w.settle("drop");
    expect(w.status().state).toBe("dropped");
    expect(task).toMatchObject({ state: "running", revision });
  }
});

test("work in a new thread: a waiting send follows, and the key still names the same message", async () => {
  const w = await world();
  const task = await w.work();
  task.state = "running";
  await w.to(T);
  await w.sweep();
  expect(w.status()).toMatchObject({ state: "queued", reason: "The work is running." });
  w.add(NEXT, { originPluginId: "agents" });
  task.threadId = NEXT;
  w.rt.roles.set(NEXT, { slug: "other", role: "worker", ref: task.ref });
  followSends(w.rt, "other", task);
  expect((await w.to(T)).id).toBe(w.status().id);
  task.state = "done";
  later(2);
  await w.sweep();
  await w.sweep();
  expect(w.sent.map((c) => c.threadId)).toEqual([NEXT]);
  expect(w.status()).toMatchObject({ state: "delivered", thread: NEXT });
});

test("work restarted in a new thread: its first message carries the mark and passes the hook", async () => {
  const w = await world();
  const task = await w.work();
  expect(sendMark(w.rt, task)).toBe("");
  w.on.send = "lost";
  await w.to(T);
  await w.sweep();
  const mark = sendMark(w.rt, task);
  expect(words((w.sent[0] as Call).input)).toContain(mark.trim());
  Object.assign(task, { threadId: null, state: "starting" });
  // Its old thread shows nothing: that is no proof while the work is on its way.
  later(3);
  await w.sweep();
  expect(w.status().state).toBe("sending");
  w.add(NEXT, { originPluginId: "agents" });
  const input = [{ type: "text", text: `Compare.\nBlue signal${mark}` }];
  // Not a copy of the send: the rules for any message to a worker judge it.
  expect(await w.hook({ threadId: NEXT, input })).toBeUndefined();
  w.start(NEXT, input);
  Object.assign(task, { threadId: NEXT, state: "running" });
  w.rt.roles.set(NEXT, { slug: "other", role: "worker", ref: task.ref });
  followSends(w.rt, "other", task);
  await w.sweep();
  expect(w.status()).toMatchObject({ state: "delivered", thread: NEXT, attempts: 1 });
  expect(sendMark(w.rt, task)).toBe("");
});

test("work: a run, a stopped one and an older thread of it take no message", async () => {
  const w = await world();
  const task = await w.work();
  await expect(w.to(RUN)).rejects.toMatchObject({ code: "forbidden" });
  task.state = "stopped";
  await expect(w.to(T)).rejects.toMatchObject({ code: "forbidden" });
  Object.assign(task, { state: "done", threadId: NEXT });
  await expect(w.to(T)).rejects.toMatchObject({ code: "forbidden" });
  expect(w.sent).toHaveLength(0);
});

test("P11: work with no send and no revision number has no mark, also once the store exists", async () => {
  const w = await world();
  const task = await w.work();
  w.on.send = "lost";
  await w.to(T);
  await w.sweep();
  const bare = { ...task, revision: undefined, sentUpdate: undefined } as unknown as Task;
  expect(sendMark(w.rt, bare)).toBe("");
});

test("work: a text over the budget goes whole with an attachment; refused storage leaves the work as it was", async () => {
  const text = `Blue signal ${"x".repeat(120_000)}`;
  const w = await world(text);
  const task = await w.work();
  const before = structuredClone(task);
  w.files.down = true;
  await w.to(T);
  await w.sweep();
  expect(w.sent).toHaveLength(0);
  expect(task).toEqual(before);
  expect(w.status()).toMatchObject({ state: "queued", attempts: 0 });
  expect(w.status().reason).toContain("could not save");
  w.files.down = false;
  later(2);
  await w.sweep();
  await w.sweep();
  expect(w.status()).toMatchObject({ state: "delivered", attempts: 1 });
  expect(words((w.sent[0] as Call).input).length).toBeLessThan(98_304);
  expect([...w.uploads.values()].map((b) => new TextDecoder().decode(b))).toEqual([text]);
});
