// AGT-605: a turn whose events could not be read is «not read», never «no result».
// Synthetic data only. The fake refuses a page over its byte budget, as BB does (8 MiB).
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { DESK_STALL_MS, DESK_START_MS } from "./deskWatch.ts";
import { fakeRuntime, startTurn, tick, userTurn, waitFor } from "./fakes.ts";
import { readMetricsText } from "./metrics.ts";
import { trackRoute } from "./route.ts";
import type { Runtime } from "./runtime.ts";
import { correlationKeysOf } from "./stateblock.ts";
import type { EventRowLike } from "./turns.ts";
import type { Task, UserEntry } from "./types.ts";

const MIN = 60_000;
const BUDGET = 8 * 1024 * 1024;
const T0 = Date.parse("2026-11-30T08:00:00Z");
const live: Runtime[] = [];
afterEach(() => {
  for (const rt of live.splice(0)) rt.dispose();
  setSystemTime();
});

type Row = EventRowLike & { bytes?: number };
type Args = {
  threadId: string;
  afterSeq?: string;
  types?: string[];
  order?: string;
  limit?: string;
};
const fail = (status: number, text: string) =>
  Object.assign(new Error(`HTTP ${status}: ${text}`), { status });

async function world(role: "worker" | "front-desk" = "worker") {
  setSystemTime(new Date(T0));
  const w = {
    now: T0,
    rows: [] as Row[],
    status: "idle",
    /** Every read fails with this status; `types`: only reads asking for this type. */
    down: null as null | { status: number; type?: string },
    budget: BUDGET,
    limits: [] as number[],
    sends: 0,
    stops: 0,
    retries: 0,
    spawns: 0,
    /** The provider the newest front desk was started on. */
    spawnedOn: "claude-code",
    /** Threads BB no longer has. */
    gone: new Set<string>(),
    /** While set, lookups of a thread, or reads of its events, wait for it. */
    slow: {} as { get?: Promise<void>; events?: Promise<void> },
  };
  const thread = (id: string) => ({
    id,
    providerId: id === "thr_new" ? w.spawnedOn : "claude-code",
    environmentId: "env_1",
    projectId: "proj_personal",
    status: w.status,
    archivedAt: null,
    deletedAt: null,
    queuedMessageCount: 0,
  });
  const f = await fakeRuntime({
    get: async ({ threadId }: { threadId: string }) => {
      if (w.slow.get) await w.slow.get;
      if (w.gone.has(threadId)) throw fail(404, "gone");
      return thread(threadId);
    },
    list: async () => [],
    send: async () => {
      w.sends++;
      return { delivery: "sent" };
    },
    stop: async () => {
      w.stops++;
      return {};
    },
    retry: async () => {
      w.retries++;
      return {};
    },
    spawn: async (a: { providerId?: string }) => {
      w.spawns++;
      w.spawnedOn = a.providerId ?? "claude-code";
      return { id: "thr_new" };
    },
    storageLocation: async () => ({ storageRootPath: null }),
    interactions: { list: async () => [] },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
    events: {
      list: async (a: Args) => {
        if (w.slow.events) await w.slow.events;
        if (w.gone.has(a.threadId)) throw fail(404, "gone");
        if (a.threadId === "thr_new") return [];
        if (w.down && (!w.down.type || a.types?.includes(w.down.type)))
          throw fail(w.down.status, "down");
        const limit = Number(a.limit ?? 100);
        const found = w.rows.filter(
          (r) => r.seq > Number(a.afterSeq ?? 0) && (!a.types?.length || a.types.includes(r.type)),
        );
        if (a.order === "desc") found.reverse();
        else w.limits.push(limit);
        const page = found.slice(0, limit);
        if (page.reduce((n, r) => n + (r.bytes ?? 200), 0) > w.budget)
          throw fail(413, "Event response exceeds the 8 MiB limit");
        return page;
      },
    },
  });
  live.push(f.rt);
  const threadId = role === "worker" ? "thr_w" : "thr_fd";
  const task = {
    ref: "t_unread",
    revision: 1,
    title: "Fill the table",
    kind: "text",
    state: "running",
    threadId: "thr_w",
    projectId: "proj_personal",
    environmentId: "env_1",
    provider: "claude-code",
    model: "w",
    modelLabel: "W",
    reasoning: "medium",
    where: { mode: "scratch" },
    sources: [],
    attachments: [],
    authorised: [],
    wake: false,
    wakeDelivery: null,
    brief: "Fill the table.",
    lastInstruction: null,
    eventCursor: 0,
    needsYou: null,
    result: null,
    stoppedByPlugin: false,
    createdAt: new Date(T0).toISOString(),
    startedAt: new Date(T0).toISOString(),
    finishedAt: null,
    closedAt: null,
  } as unknown as Task;
  if (role === "worker") {
    f.store.require("s").tasks.tasks.push(task);
    f.rt.roles.set("thr_w", { slug: "s", role: "worker", ref: task.ref });
  }
  /** A finished turn: `heavy` tool rows of `bytes` each, then the final report. */
  const turn = (
    heavy: number,
    bytes: number,
    text = "All rows are filled.\nSTATUS: done",
    turnId = "u1",
    key?: string,
  ) => {
    const scope = { kind: "turn", turnId };
    const input = key ? [{ type: "text", text: `<agents-key>${key}</agents-key>` }] : [];
    let seq = w.rows.length;
    const add = (type: string, data: unknown, b?: number) =>
      w.rows.push({ seq: ++seq, type, scope, createdAt: w.now, data, ...(b ? { bytes: b } : {}) });
    add("client/turn/requested", { originPluginId: "agents", input });
    add("turn/started", {});
    for (let i = 0; i < heavy; i++)
      add("item/completed", { item: { type: "imageGeneration", id: `i${i}` } }, bytes);
    add("item/completed", { item: { type: "agentMessage", id: "m", text } });
    add("turn/completed", { status: "completed" });
  };
  /** The plugin's own ways in: the thread's idle event, then the 10-minute pass. */
  const idle = async (failure?: { error: string | null }) => {
    f.rt.onThreadSettled({ id: threadId, status: "idle" } as never, failure);
    await f.store.run("s", async () => {});
  };
  const pass = async (minutes: number, step = 10) => {
    for (let m = 0; m < minutes; m += step) {
      w.now += step * MIN;
      setSystemTime(new Date(w.now));
      await f.store.run("s", () => f.rt.reconcile("s", false));
    }
  };
  const cards = (event: string) =>
    f.store.view("s").filter((e) => e.kind === "task" && e.event === event).length;
  const told = () =>
    f.store
      .view("s")
      .flatMap((e) => (e.kind === "notice" && e.eventKey?.startsWith("unread:") ? [e] : []));
  const say = (text: string, provider: string) =>
    f.rt.chatSend("s", {
      clientKey: `ck_${text.replace(/\W/g, "").padEnd(16, "0")}`,
      text,
      attachments: [],
      sender: { kind: "user" },
      replyTo: null,
      pick: { provider, model: "m", reasoning: "high", label: "M" },
    });
  const answers = (text: string) =>
    f.store.view("s").filter((e) => e.kind === "agent" && e.text.includes(text)).length;
  const notices = (key: string) =>
    f.store.view("s").flatMap((e) => (e.kind === "notice" && e.eventKey?.includes(key) ? [e] : []));
  const message = (text: string) =>
    f.store.view("s").find((e): e is UserEntry => e.kind === "user" && e.text === text);
  return Object.assign(w, {
    ...f,
    task,
    turn,
    idle,
    pass,
    cards,
    told,
    say,
    answers,
    notices,
    message,
  });
}

const spare = (r: Row) => (r.data as { item?: { type?: string } }).item?.type === "imageGeneration";
/** Makes a tool row of the newest turn BB's report of the thread's running total. */
function usage(w: { rows: Row[] }, input: number): Row {
  const row = w.rows.filter(spare).at(-1);
  if (!row) throw new Error("The turn has no tool row to replace");
  const counts = { totalTokens: input, inputTokens: input, cachedInputTokens: 0, outputTokens: 0 };
  return Object.assign(row, {
    type: "thread/tokenUsage/updated",
    data: {
      providerThreadId: "p",
      tokenUsage: { total: counts, last: { ...counts, inputTokens: 1 } },
    },
  });
}
const journal = async (root: string) =>
  (await readMetricsText(root))
    .split("\n")
    .filter((l) => l.includes('"turnId"'))
    .map((l) => JSON.parse(l));

test("1 a page over the limit is read in smaller parts: the result comes at once", async () => {
  const w = await world();
  w.turn(12, 1024 * 1024);
  await w.idle();
  expect(w.task.state).toBe("done");
  expect(w.task.result?.text).toContain("All rows are filled.");
  expect(w.cards("result")).toBe(1);
  expect(w.sends).toBe(0);
  expect(w.told()).toHaveLength(0);
});

test("2 many rows: a shortened page is not taken for the last one, none is lost or doubled", async () => {
  const w = await world();
  w.turn(230, 200 * 1024);
  const rows = await w.rt.listEvents("thr_w", 0, null, 20_000);
  expect(rows.map((r) => r.seq)).toEqual(w.rows.map((r) => r.seq));
  expect(Math.max(...w.limits)).toBe(100);
  expect(w.limits.length).toBeLessThan(30);
});

test("3 only «too large» is split; another error is one request", async () => {
  const w = await world();
  w.turn(1, 10);
  w.down = { status: 503 };
  await expect(w.rt.listEvents("thr_w", 0, null, 20_000)).rejects.toThrow("503");
  w.down = null;
  w.budget = 1;
  await expect(w.rt.listEvents("thr_w", 0, null, 20_000)).rejects.toThrow("413");
  expect(w.limits).toEqual([100, 50, 25, 12, 6, 3, 1]);
});

for (const status of [413, 503])
  test(`4 not readable (${status}): no nudge, no restart, no failure; one line with the thread`, async () => {
    const w = await world();
    w.turn(1, 10);
    w.down = { status };
    await w.idle();
    expect(w.told()).toHaveLength(0);
    await w.pass(24 * 60);
    expect(w.task.state).toBe("running");
    expect([w.sends, w.stops, w.retries, w.spawns]).toEqual([0, 0, 0, 0]);
    expect(w.cards("failed")).toBe(0);
    expect(w.told()).toHaveLength(1);
    expect(w.told()[0]?.text).toContain("Fill the table");
    expect(w.told()[0]?.link?.threadId).toBe("thr_w");
  });

test("5 readable again after the line: one result, no second line", async () => {
  const w = await world();
  w.turn(1, 10);
  w.down = { status: 503 };
  await w.idle();
  await w.pass(60);
  w.down = null;
  await w.pass(30);
  expect(w.task.state).toBe("done");
  expect(w.cards("result")).toBe(1);
  expect(w.told()).toHaveLength(1);
  expect(w.task.unread).toBeUndefined();
});

test("6 a short outage says nothing", async () => {
  const w = await world();
  w.turn(1, 10);
  w.down = { status: 503 };
  await w.idle();
  w.down = null;
  await w.pass(10);
  expect(w.task.state).toBe("done");
  expect(w.told()).toHaveLength(0);
});

test("7 thread in error or silent, events unreadable: also no retry, restart or stop", async () => {
  for (const status of ["error", "active"]) {
    const w = await world();
    w.turn(1, 10);
    w.status = status;
    w.down = { status: 413, type: "turn/completed" };
    await w.pass(120);
    expect(w.task.state).toBe("running");
    expect([w.sends, w.stops, w.retries, w.spawns]).toEqual([0, 0, 0, 0]);
  }
});

test("8 the watchdog still works when the events are read and hold no result (control)", async () => {
  const w = await world();
  w.rows.push({
    seq: 1,
    type: "turn/started",
    createdAt: T0,
    scope: { kind: "turn", turnId: "u" },
  });
  await w.pass(30);
  expect(w.sends).toBe(1);
  expect(w.task.state).toBe("failed");
  expect(w.task.result?.text).toContain("stopped without a result");
});

test("9 background tasks not readable: interim text is not published as the result", async () => {
  const w = await world();
  w.turn(0, 0, "Still checking, one minute.");
  w.down = { status: 503, type: "item/backgroundTask/completed" };
  await w.idle();
  expect(w.task.state).toBe("running");
  expect(w.cards("result")).toBe(0);
  w.down = null;
  await w.pass(10);
  expect(w.task.state).toBe("review");
  expect(w.task.result?.text).toContain("Still checking");
});

test("10 the start of the wait and the line survive a reload", async () => {
  const w = await world();
  w.turn(1, 10);
  w.down = { status: 503 };
  await w.idle();
  const saved = JSON.parse(JSON.stringify(w.task)) as Task;
  expect(Date.parse(saved.unread?.since ?? "")).toBe(T0);
  await w.pass(20);
  w.store.require("s").tasks.tasks[0] = JSON.parse(JSON.stringify(w.task));
  await w.pass(60);
  expect(w.told()).toHaveLength(1);
});

test("11 finished work with unreadable later events says nothing", async () => {
  const w = await world();
  w.turn(1, 10);
  await w.idle();
  w.down = { status: 413 };
  await w.pass(60);
  expect(w.task.state).toBe("done");
  expect(w.told()).toHaveLength(0);
});

test("12 the front desk: heavy turn is read; unreadable gives one line, the answer comes later once", async () => {
  const w = await world("front-desk");
  await userTurn(w.store, "s", "Hello");
  w.turn(12, 1024 * 1024, "Here is the answer.");
  w.down = { status: 503 };
  await w.idle();
  await w.pass(40);
  expect(w.told()).toHaveLength(1);
  w.down = null;
  await w.pass(20);
  const answers = w.store
    .view("s")
    .filter((e) => e.kind === "agent" && e.text.includes("Here is the answer."));
  expect(answers).toHaveLength(1);
  expect(w.told()).toHaveLength(1);
});

test("a turn of more rows than the old cap is read whole; a page that repeats is an error, no end", async () => {
  const w = await world();
  w.turn(20_100, 10);
  await w.idle();
  expect(w.task.state).toBe("done");
  expect(w.cards("result")).toBe(1);
  const events = (w.rt.sdk.threads as unknown as { events: { list: unknown } }).events;
  const page = w.rows.slice(0, 100);
  events.list = async () => page;
  await expect(w.rt.listEvents("thr_w", 0, null, 20_000)).rejects.toThrow("same page");
});

test("not read: no move to another model and no denial stop, but a thread that is gone ends the work", async () => {
  const w = await world();
  w.turn(1, 10);
  w.down = { status: 503, type: "turn/completed" };
  await w.idle();
  const recovery = {
    phase: "deciding",
    cause: "limit",
    step: "switch",
    since: "2026-11-30T07:00:00Z",
  };
  w.task.recovery = recovery as never;
  await w.pass(60);
  expect(w.task.recovery).toEqual(recovery as never);
  w.task.recovery = null;
  for (let i = 0; i < 6; i++)
    w.rows.push({
      seq: w.rows.length + 1,
      type: "provider/warning",
      scope: { kind: "turn", turnId: "u2" },
      createdAt: w.now,
      data: { summary: "Denied automatically" },
    });
  w.status = "active";
  await w.pass(10);
  expect([w.sends, w.stops, w.retries, w.spawns]).toEqual([0, 0, 0, 0]);
  expect(w.task.state).toBe("running");
  w.rt.sdk.threads.get = (async () => {
    throw fail(404, "gone");
  }) as never;
  await w.pass(10);
  expect(w.task.state).toBe("stopped");
  expect(w.task.unread).toBeUndefined();
});

test("a failed turn whose started items cannot be read is not judged until they can", async () => {
  const w = await world();
  w.turn(0, 0);
  const end = w.rows.at(-1);
  if (end) end.data = { status: "failed", error: { message: "The provider closed the stream" } };
  w.down = { status: 503, type: "item/started" };
  await w.idle();
  expect([w.task.state, w.task.eventCursor, !!w.task.unread]).toEqual(["running", 0, true]);
  w.down = null;
  await w.pass(10);
  expect(w.task.state).not.toBe("running");
  expect(w.task.unread).toBeUndefined();
});

/** A user's turn on the front desk whose history cannot be read; its newest event can. */
async function unreadDesk(status: string, delivery: "sent" | "pending" = "sent") {
  const w = await world("front-desk");
  const entry = await userTurn(w.store, "s", "First message");
  await w.store.patch("s", entry, { delivery });
  startTurn(w.store.require("s").agent.frontDesk, entry);
  w.turn(1, 10);
  w.status = status;
  w.down = { status: 503, type: "turn/completed" };
  const retries = () =>
    w.store
      .view("s")
      .flatMap((e) => (e.kind === "notice" && e.action === "retry-front-desk" ? [e] : []));
  return Object.assign(w, { entry, retryLines: retries });
}

test("the front desk: while its turn is not read, no Retry line and no stop without a stale event", async () => {
  // A failed session; a session that still writes; one whose newest event cannot be read either.
  // For a message not confirmed as sent also a finished session: its answer may wait there.
  for (const [status, newest, delivery] of [
    ["error", "old", "sent"],
    ["active", "fresh", "sent"],
    ["active", "unreadable", "sent"],
    ["idle", "old", "pending"],
    ["active", "fresh", "pending"],
    ["active", "unreadable", "pending"],
  ] as const) {
    const w = await unreadDesk(status, delivery);
    if (newest === "unreadable") w.down = { status: 503 };
    for (let i = 0; i < 18; i++) {
      const last = w.rows.at(-1);
      if (newest === "fresh" && last) last.createdAt = w.now + 9 * MIN;
      await w.pass(10);
    }
    expect(w.told()).toHaveLength(1);
    expect(w.told()[0]?.link?.threadId).toBe("thr_fd");
    expect(w.retryLines()).toHaveLength(0);
    expect(w.stops).toBe(0);
  }
});

for (const [delivery, delay] of [
  ["sent", DESK_STALL_MS / MIN],
  ["pending", DESK_START_MS / MIN],
] as const)
  test(`a stale active desk that is not read (${delivery}): Retry after ${delay} min stops it and the next message goes through`, async () => {
    const w = await unreadDesk("active", delivery);
    const stopped: string[] = [];
    w.rt.sdk.threads.stop = (async ({ threadId }: { threadId: string }) => {
      stopped.push(threadId);
      w.status = "idle";
    }) as never;
    const next = await w.rt.chatSend("s", {
      clientKey: "ck_next_message_0001",
      text: "Next message",
      attachments: [],
      replyTo: null,
      sender: { kind: "user" },
    });
    expect(next.held).toBe(true);
    await w.pass(delay - 1, 1);
    expect(w.retryLines()).toHaveLength(0);
    await w.pass(1, 1);
    expect(w.retryLines()).toHaveLength(1);
    expect(w.retryLines()[0]?.retryEntry).toBe(w.entry);
    expect([stopped.length, w.spawns]).toEqual([0, 0]);

    await w.rt.retryFrontDesk("s", w.retryLines()[0]?.id);
    expect(stopped).toEqual(["thr_fd"]);
    expect(w.spawns).toBe(1);
    expect(w.store.require("s").agent.frontDesk.threadId).toBe("thr_new");
    await w.pass(10);
    expect(w.store.entry("s", next.id)).toMatchObject({ held: false, delivery: "sent" });
  });

for (const [kind, limit] of [
  ["sent", 30],
  ["pending", 30],
  ["wake", 10],
  ["another agent", 10],
] as const)
  test(`a stale active desk that is not read (${kind}) is stopped after ${limit} min: the next message goes out, a late answer shows once`, async () => {
    const w = await unreadDesk("active", kind === "pending" ? "pending" : "sent");
    const first = w.store.entry("s", w.entry) as UserEntry;
    const background = limit === 10;
    if (kind === "wake") startTurn(w.store.require("s").agent.frontDesk, "wake:t_x:1");
    if (kind === "another agent")
      await w.store.patch("s", w.entry, {
        sender: { kind: "agent", slug: "other", name: "Other" } as unknown as UserEntry["sender"],
      });
    const sent: string[] = [];
    w.rt.sdk.threads.send = (async (a: { mode: string; input: unknown[] }) => {
      if (a.mode === "queue-if-active") {
        sent.push(...correlationKeysOf(a.input));
        w.turn(0, 0, "Not readable yet.", "u2");
      }
      return { delivery: "sent" };
    }) as never;
    w.rt.sdk.threads.stop = (async () => {
      w.stops++;
      w.status = "idle";
    }) as never;
    const next = await w.rt.chatSend("s", {
      clientKey: "ck_next_message_0001",
      text: "Next message",
      attachments: [],
      replyTo: null,
      sender: { kind: "user" },
    });
    await w.pass(limit - 5, 5);
    expect([w.stops, sent.length]).toEqual([0, 0]);
    await w.pass(5, 5);
    // The stopped message is not sent again; for the user's own there is a Retry line.
    expect(w.stops).toBe(1);
    expect(sent).toEqual([next.clientKey]);
    await w.pass(60);
    expect(w.stops).toBe(1);
    expect(sent).toEqual([next.clientKey]);
    expect(w.spawns).toBe(0);
    expect(w.retryLines().map((e) => e.retryEntry)).toEqual(background ? [] : [w.entry]);

    // The history can be read: the stopped turn had an answer after all.
    w.rows.length = 0;
    w.turn(0, 0, "The late answer.", "u1", kind === "wake" ? "wake:t_x:1" : first.clientKey);
    w.turn(0, 0, "The next answer.", "u2", next.clientKey);
    w.down = null;
    await w.pass(30);
    const shown = w.store.view("s").flatMap((e) => (e.kind === "agent" ? [e.text] : []));
    expect(shown).toEqual(["The late answer.", "The next answer."]);
    expect(sent).toEqual([next.clientKey]);
  });

// ----- the next message, and how an unread turn ends (review of the first fix) -----

for (const provider of ["codex", "claude-code"])
  test(`an answer not read yet survives the next message (${provider}): it waits, then goes`, async () => {
    const w = await world("front-desk");
    w.rt.unreadRetryMs = 5;
    await userTurn(w.store, "s", "First question");
    w.turn(1, 10, "First answer.");
    w.down = { status: 503 };
    await w.idle();
    await w.say("Second question", provider);
    expect(w.message("Second question")).toMatchObject({ delivery: "queued", held: true });
    expect(w.store.require("s").agent.frontDesk).toMatchObject({ threadId: "thr_fd" });
    expect(w.notices("unread-wait:")).toHaveLength(1);
    // The wait and its reason survive a reload.
    const fd = w.store.require("s").agent.frontDesk;
    fd.unread = JSON.parse(JSON.stringify(fd.unread));
    await tick(20);
    expect([w.sends, w.spawns]).toEqual([0, 0]);
    w.down = null;
    // Not the 10-minute pass: the reread itself lets the message go.
    await waitFor(() => w.sends + w.spawns === 1);
    await w.pass(120);
    expect(w.answers("First answer.")).toBe(1);
    expect(w.notices("unread-wait:")).toHaveLength(1);
    expect(w.message("Second question")?.held).toBe(false);
    expect([w.sends, w.spawns]).toEqual(provider === "codex" ? [0, 1] : [1, 0]);
  });

test("the wait has an end: after an hour one line with the thread, and the next message goes", async () => {
  const w = await world("front-desk");
  await userTurn(w.store, "s", "First question");
  w.turn(1, 10, "First answer.");
  w.down = { status: 503 };
  await w.idle();
  await w.say("Second question", "codex");
  await w.pass(50);
  expect([w.spawns, w.notices("unread-end:").length]).toEqual([0, 0]);
  await w.pass(70);
  expect(w.spawns).toBe(1);
  expect(w.notices("unread-end:")).toHaveLength(1);
  expect(w.notices("unread-end:")[0]?.text).toContain("bb thread output thr_fd");
});

test("after the end of the wait an answer that can be read still comes, once", async () => {
  const w = await world("front-desk");
  await userTurn(w.store, "s", "First question");
  w.turn(1, 10, "First answer.");
  w.down = { status: 503 };
  await w.idle();
  await w.pass(180);
  expect(w.notices("unread-end:")).toHaveLength(1);
  w.down = null;
  await w.pass(30);
  expect(w.answers("First answer.")).toBe(1);
  expect(w.notices("unread-end:")).toHaveLength(1);
});

for (const how of ["the event", "the pass", "the next message"])
  test(`a desk gone with its answer unread (${how}): one line with Retry, and the next message goes`, async () => {
    const w = await world("front-desk");
    const first = await userTurn(w.store, "s", "First question");
    w.turn(1, 10, "First answer.");
    w.down = { status: 503 };
    await w.idle();
    w.gone.add("thr_fd");
    if (how === "the event") {
      w.rt.onThreadGone({ id: "thr_fd", deletedAt: 1 } as never);
      await w.store.run("s", async () => {});
    }
    if (how !== "the next message") await w.pass(10);
    await w.say("Second question", "codex");
    await w.pass(30);
    expect(w.notices("unread-gone:")).toMatchObject([
      { action: "retry-front-desk", retryEntry: first },
    ]);
    expect(w.notices("unread-wait:")).toHaveLength(0);
    // No «will show here by itself» for a reply that cannot come.
    expect(w.told()).toHaveLength(0);
    expect(w.spawns).toBe(1);
  });

test("a desk gone in the middle of its unread turn gets one Retry, not two", async () => {
  const w = await unreadDesk("active");
  await w.idle();
  startTurn(w.store.require("s").agent.frontDesk, w.entry);
  w.gone.add("thr_fd");
  await w.pass(30);
  expect(w.retryLines().map((e) => e.retryEntry)).toEqual([w.entry]);
  expect(w.notices("unread-gone:")).toHaveLength(1);
  expect(w.told()).toHaveLength(0);
});

test("a desk that died while it could not be read says so once it can, with Retry", async () => {
  const w = await world("front-desk");
  const first = await userTurn(w.store, "s", "First question");
  w.turn(1, 10);
  w.rows.pop();
  w.down = { status: 503 };
  await w.idle({ error: "The provider process exited" });
  w.down = null;
  await w.pass(30);
  const failed = w.notices(":failed:");
  expect(failed).toMatchObject([{ action: "retry-front-desk", retryEntry: first }]);
  expect(failed[0]?.text).toContain("The provider process exited");
  expect(w.store.require("s").agent.frontDesk.unread).toBeUndefined();
});

test("work that died while it could not be read goes on as after any provider error; a turn begun since is left alone", async () => {
  for (const again of [false, true]) {
    const w = await world();
    w.turn(1, 10);
    w.rows.pop();
    w.down = { status: 503 };
    await w.idle({ error: "Tool crashed for good" });
    expect(w.task.unread?.failure?.error).toBe("Tool crashed for good");
    if (again)
      w.rows.push({
        seq: w.rows.length + 1,
        type: "turn/started",
        scope: { kind: "turn", turnId: "u2" },
        createdAt: w.now + 5 * MIN,
        data: {},
      });
    w.status = again ? "active" : "error";
    w.down = null;
    await w.pass(10);
    expect(w.task.unread).toBeUndefined();
    // The same as a failure that was read at once: the ladder of a provider error.
    expect([w.task.recovery?.cause, w.task.eventCursor]).toEqual(
      again ? [undefined, 0] : ["transient", w.rows.length],
    );
    expect(w.task.state).toBe("running");
  }
});

for (const step of ["prepared", "sending"] as const)
  test(`work whose thread is gone ends, though a send to another model waits (${step})`, async () => {
    const w = await world();
    w.task.recovery = {
      phase: "continuing",
      cause: "limit",
      step,
      sendKey: "k_send",
      since: new Date(T0).toISOString(),
    } as never;
    w.gone.add("thr_w");
    await w.pass(10);
    expect(w.task.state).toBe("stopped");
    expect(w.cards("stopped")).toBe(1);
  });

test("a message sent to a thread: not readable is one line, then the result once", async () => {
  const w = await world();
  w.rt.roles.delete("thr_w");
  Object.assign(w.task, {
    threadId: null,
    route: {
      threadId: "thr_w",
      title: "Another thread",
      rule: "named",
      deliverySeq: 1,
      queuedMessageId: null,
      intentSeq: 0,
      requestSeq: 1,
      requestId: null,
      turnId: "u1",
    },
  });
  w.turn(1, 10, "Routed answer.");
  w.down = { status: 503 };
  await w.store.run("s", () => trackRoute(w.rt, "s", w.task));
  expect(w.task.unread?.threadId).toBe("thr_w");
  // BB refuses the thread itself too.
  const get = w.rt.sdk.threads.get;
  w.rt.sdk.threads.get = (async () => {
    throw fail(503, "down");
  }) as never;
  await w.pass(24 * 60);
  expect(w.task.state).toBe("running");
  expect(w.told()).toHaveLength(1);
  expect(w.told()[0]?.link?.threadId).toBe("thr_w");
  w.rt.sdk.threads.get = get;
  w.down = null;
  await w.pass(20);
  expect(w.cards("result")).toBe(1);
  expect(w.told()).toHaveLength(1);
  expect(w.task.unread).toBeUndefined();
});

test("a desk at its limit whose steps cannot be read moves on only after they are read", async () => {
  const w = await world("front-desk");
  const first = await userTurn(w.store, "s", "First question");
  w.rt.settings.fallbackChain = "claude-code/m, claude-code/m2";
  Object.assign(w.rt.sdk, {
    providers: {
      list: async () => [{ id: "claude-code", available: true }],
      models: async () => ({
        models: ["m", "m2"].map((model) => ({ model, id: model, displayName: model })),
      }),
    },
  });
  w.turn(1, 10);
  const end = w.rows.at(-1);
  if (end)
    end.data = { status: "failed", error: { message: "You've hit your m limit · resets 3pm" } };
  usage(w, 40);
  w.down = { status: 503, type: "item/started" };
  // The turn's own rows are read; only the later read of its steps fails.
  const mark = w.rt.listEvents.bind(w.rt);
  w.rt.listEvents = ((id: string, after: number, types: string[] | null, max: number) =>
    types?.length === 1 && types[0] === "item/started"
      ? Promise.resolve([])
      : mark(id, after, types, max)) as never;
  await w.idle();
  const fd = w.store.require("s").agent.frontDesk;
  expect([fd.eventCursor, !!fd.unread, fd.route?.pending ?? false]).toEqual([0, true, false]);
  await w.pass(20);
  expect(fd.eventCursor).toBe(0);
  w.down = null;
  await w.pass(10);
  expect(fd.route).toMatchObject({ key: first, current: { model: "m2" } });
  await waitFor(() => w.sends === 1);
  expect(w.notices(":failover")).toHaveLength(1);
  // AGT-631: read again and again, the turn has one line.
  expect(await journal(w.root)).toMatchObject([{ threadId: "thr_fd", turnId: "u1", input: 40 }]);
});

test("AGT-631: a held worker's turn, read again after BB dropped its report, is counted once", async () => {
  const w = await world();
  w.turn(2, 10, "Still going.");
  const report = usage(w, 40);
  // A background task runs on: the turn is held and the cursor stays before it.
  Object.assign(w.rows.filter(spare).at(-1) ?? {}, {
    type: "item/started",
    data: { item: { type: "backgroundTask", id: "bg" } },
  });
  await w.idle();
  expect([w.task.eventCursor, w.task.state]).toEqual([0, "running"]);
  expect(await journal(w.root)).toMatchObject([{ turnId: "u1", input: 40 }]);
  report.type = "turn/plan/updated";
  w.turn(1, 10, "All done.\nSTATUS: done", "u2");
  usage(w, 70);
  await w.idle();
  expect(await journal(w.root)).toMatchObject([
    { turnId: "u1", input: 40 },
    { turnId: "u2", input: 30 },
  ]);
  expect(w.cards("result")).toBe(1);
});

for (const held of ["get", "events"] as const)
  test(`the minute reread holds nothing up while BB does not answer (${held}); then the wait goes on`, async () => {
    const w = await world("front-desk");
    w.rt.unreadRetryMs = 5;
    await userTurn(w.store, "s", "First question");
    w.turn(1, 10, "First answer.");
    w.down = { status: 503 };
    await w.idle();
    await w.say("Second question", "codex");
    let answer = () => {};
    w.slow[held] = new Promise<void>((r) => {
      answer = r;
    });
    await tick(30);
    let ran = false;
    void w.store.run("s", async () => {
      ran = true;
    });
    await waitFor(() => ran, 300);
    expect([w.sends, w.spawns]).toEqual([0, 0]);
    // The check that got no answer is not the last one.
    w.down = null;
    w.slow = {};
    await waitFor(() => w.spawns === 1);
    answer();
    expect(w.answers("First answer.")).toBe(1);
  });

for (const later of ["hang", "fail"] as const)
  test(`the minute reread shows the answer it read, though later reads ${later}`, async () => {
    const w = await world("front-desk");
    w.rt.unreadRetryMs = 5;
    await userTurn(w.store, "s", "First question");
    w.turn(1, 10, "First answer.");
    w.down = { status: 503 };
    await w.idle();
    await w.say("Second question", "codex");
    const events = w.rt.sdk.threads.events;
    const list = events.list;
    let reads = 0;
    events.list = (async (a: Args) => {
      if (a.threadId !== "thr_fd" || ++reads === 1) return list(a as never);
      if (later === "hang") return new Promise(() => {});
      throw fail(503, "down");
    }) as never;
    w.down = null;
    await waitFor(() => reads > 0);
    await tick(20);
    let ran = false;
    void w.store.run("s", async () => {
      ran = true;
    });
    await waitFor(() => ran, 300);
    expect(w.answers("First answer.")).toBe(1);
    await waitFor(() => w.spawns === 1);
    if (later === "fail") await w.pass(120);
    expect(w.answers("First answer.")).toBe(1);
    expect(w.notices("unread-end:")).toHaveLength(0);
  });

test("rows of the minute reread without the turn's end are dropped when a newer read failed", async () => {
  const w = await world("front-desk");
  w.rt.unreadRetryMs = 40;
  await userTurn(w.store, "s", "First question");
  w.turn(1, 10, "First answer.");
  w.down = { status: 503 };
  await w.idle();
  const events = w.rt.sdk.threads.events;
  const list = events.list;
  let answer: ((rows: unknown) => void) | undefined;
  events.list = ((a: Args) => {
    if (answer) return list(a as never);
    return new Promise((r) => {
      answer = r;
    });
  }) as never;
  await waitFor(() => !!answer);
  // The turn ends while the rows before its end are on their way; that end is not read.
  await w.idle({ error: "The provider process exited" });
  answer?.(w.rows.slice(0, -1));
  await tick(5);
  await w.store.run("s", async () => {});
  const fd = w.store.require("s").agent.frontDesk;
  expect(fd.unread?.failure?.error).toBe("The provider process exited");
  expect(w.notices(":failed:")).toHaveLength(0);
  w.down = null;
  await waitFor(() => w.answers("First answer.") === 1);
  await w.store.run("s", async () => {});
  expect(fd.unread).toBeUndefined();
});

test("after a stopped stale turn the next one's answer holds the message after it again", async () => {
  const w = await unreadDesk("active");
  w.rt.sdk.threads.stop = (async () => {
    w.stops++;
    w.status = "idle";
  }) as never;
  await w.say("Second question", "claude-code");
  await w.pass(30);
  expect([w.stops, w.sends]).toEqual([1, 1]);
  await w.idle();
  await w.say("Third question", "codex");
  await w.pass(30);
  expect(w.message("Third question")).toMatchObject({ held: true, delivery: "queued" });
  expect([w.spawns, w.notices("unread-wait:").length]).toEqual([0, 1]);
});

test("a late answer about the thread changes nothing once the reply was read", async () => {
  const w = await world("front-desk");
  await userTurn(w.store, "s", "First question");
  w.turn(1, 10, "First answer.");
  w.down = { status: 503 };
  let answer = () => {};
  w.slow.get = new Promise<void>((r) => {
    answer = r;
  });
  await w.idle();
  // Only that first lookup is held; later ones are answered at once.
  w.slow = {};
  w.down = null;
  await w.idle();
  expect(w.answers("First answer.")).toBe(1);
  w.gone.add("thr_fd");
  answer();
  await tick(20);
  await w.store.run("s", async () => {});
  expect(w.store.require("s").agent.frontDesk.threadId).toBe("thr_fd");
  expect(w.notices("unread-gone:")).toHaveLength(0);
});

test("a missed idle event does not hold the next message past the end of the wait", async () => {
  const w = await world("front-desk");
  await userTurn(w.store, "s", "First question");
  w.turn(1, 10, "First answer.");
  w.rt.onThreadActive({ id: "thr_fd" } as never);
  await w.store.run("s", async () => {});
  // The history is refused; the newest event can be read, as a send needs it.
  w.down = { status: 413, type: "turn/completed" };
  await w.say("Second question", "claude-code");
  await w.pass(50);
  expect([w.sends, w.notices("unread-wait:").length]).toEqual([0, 1]);
  expect(w.rt.working.has("s")).toBe(false);
  await w.pass(30);
  expect(w.notices("unread-end:")).toHaveLength(1);
  expect(w.message("Second question")).toMatchObject({ held: false, delivery: "sent" });
  expect(w.sends).toBe(1);
});
