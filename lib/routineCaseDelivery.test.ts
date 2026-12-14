import { afterEach, expect, setSystemTime, test } from "bun:test";
import { driveCase, saveCaseFact } from "./caseDelivery.ts";
import {
  acquire,
  caseFile,
  type Flight,
  keyFor,
  settle,
  transaction,
  update,
} from "./caseJournal.ts";
import { denial, measurement, resetDate } from "./caseQuota.ts";
import { fakeRuntime } from "./fakes.ts";
import { Roles } from "./roles.ts";
import { scopeHashOf } from "./routines.ts";
import { Runtime } from "./runtime.ts";
import { Store } from "./store.ts";
import type { EventRowLike } from "./turns.ts";
import type { Routine, Task } from "./types.ts";

afterEach(() => setSystemTime());
const times = [
  "11T17:03",
  "13T19:46",
  "13T20:05",
  "13T21:10",
  "14T09:06",
  "14T09:39",
  "14T09:44",
  "14T10:25",
  "14T10:41",
  "14T10:57",
].map((x) => Date.parse(`2026-12-${x}:00+01:00`));
const warning = "You've hit your weekly limit · resets Dec 16 at 3am (Europe/Madrid)";
const reset = Date.parse("2026-12-16T02:00:00Z");
const key = keyFor("project", "case-0001");
test("quota observation time, complete windows, denial and Madrid reset", () => {
  const now = times[0]!;
  const window = { id: "week", usedPercent: 4, resetsAt: new Date(reset).toISOString() };
  const usage = { status: "ok", windows: [window] };
  for (const observedAt of [null, now + 1, now - 60000])
    expect(measurement({ observedAt, usage }, "a", "source", "m", now)).toBeNull();
  expect(measurement({ observedAt: now, usage }, "a", "source", "m", now, ["hour"])).toBeNull();
  expect(
    measurement(
      {
        observedAt: now,
        usage: {
          ...usage,
          windows: [window, { ...window, id: "m", model: "m", usedPercent: 100 }],
        },
      },
      "a",
      "source",
      "m",
      now,
    )?.blocked,
  ).toBe(true);
  expect(measurement({ observedAt: now, usage }, "a", "source", "m", now)?.until).toBe(now + 60000);
  for (const at of times) expect(resetDate(warning, at)).toBe(reset);
  const scope = { kind: "turn", turnId: "t" };
  expect(
    denial(
      [
        { type: "turn/started", seq: 1, scope },
        {
          type: "turn/completed",
          seq: 2,
          scope,
          createdAt: now,
          data: { status: "failed", error: "Your AI credits balance is too low to continue." },
        },
      ],
      now,
    )?.until,
  ).toBe(now + 300000);
});

async function world(mode: "known" | "false-positive" | "empty" | "unknown") {
  const rows: Record<string, EventRowLike[]> = {
    thr_root: [
      {
        type: "client/turn/requested",
        seq: 1,
        data: {
          input: [
            { type: "text", text: "Original objective and clarification" },
            { type: "localFile", path: "attachment.pdf" },
          ],
        },
      },
    ],
  };
  const metadata: { threadId: string; metadata: Record<string, unknown> }[] = [];
  let refusals = 0,
    creates = 0,
    sends = 0,
    ackLost = true,
    offline = mode === "empty",
    clock = Date.now();
  const completed = new Set<string>();
  const writes = new Set<string>();
  const dispatch = (id: string, input: { text: string }[]) => {
    sends++;
    const log = rows[id]!;
    const scope = { kind: "turn", turnId: `t${sends}` };
    const add = (type: string, data: unknown) =>
      log.push({ type, seq: log.length + 1, createdAt: clock, scope, data });
    add("client/turn/requested", {
      originPluginId: "agents",
      input,
      requestId: `request-${sends}`,
    });
    add("turn/started", {});
    const fact = input[0]!.text.match(/fact-\d+/)?.[0] ?? "";
    if (id === "thr_root" && mode === "false-positive") {
      refusals++;
      writes.add(fact);
      add("item/started", { item: { id: "save", type: "toolCall", tool: "saveRow" } });
      add("provider/error", { errorInfo: { category: "rate-limit" }, detail: warning });
      add("turn/completed", { status: "failed" });
    } else {
      if (!writes.has(fact)) writes.add(fact);
      else expect(input[0]?.text).toContain("saveRow");
      expect(completed.has(fact)).toBe(false);
      completed.add(fact);
      add("item/completed", { item: { type: "agentMessage", text: "Checked." } });
      add("turn/completed", { status: "completed" });
    }
  };
  const { rt, root } = await fakeRuntime(
    {
      get: async ({ threadId: id }: { threadId: string }) => ({
        id,
        providerId: id === "thr_root" ? "first" : "second",
        originPluginId: id === "thr_root" ? null : "agents",
        projectId: "project",
        sectionId: "sec",
        visibility: "visible",
        status: "idle",
        environmentId: "env",
        queuedMessageCount: 0,
      }),
      defaultExecutionOptions: async ({ threadId }: { threadId: string }) => ({
        model: threadId === "thr_root" ? "one" : "two",
        permissionMode: "auto",
        reasoningLevel: "medium",
      }),
      events: {
        list: async ({
          threadId,
          afterSeq,
          order,
        }: {
          threadId: string;
          afterSeq?: string;
          order?: string;
        }) =>
          order === "desc"
            ? rows[threadId]?.slice(-1)
            : rows[threadId]?.filter((x) => x.seq > Number(afterSeq ?? 0)),
      },
      queuedMessages: { list: async () => [] },
      spawn: async (a: {
        input: { text: string }[];
        pluginMetadata: Record<string, unknown>;
        environment: unknown;
        permissionMode: string;
      }) => {
        creates++;
        expect(a.environment).toEqual({ type: "reuse", environmentId: "env" });
        expect(a.permissionMode).toBe("auto");
        expect(a.input[0]?.text).toContain("attachment.pdf");
        expect(a.input[0]?.text).toContain("Original objective");
        const id = "thr_reserve";
        rows[id] = [];
        metadata.push({ threadId: id, metadata: a.pluginMetadata });
        dispatch(id, a.input);
        if (ackLost) {
          ackLost = false;
          throw new Error("creation ack lost");
        }
        return { id };
      },
      send: async ({ threadId, input }: { threadId: string; input: { text: string }[] }) => {
        dispatch(threadId, input);
        return { delivery: "queued", queuedMessage: { id: "q" } };
      },
    },
    {
      threadSections: { list: async () => [{ id: "sec", name: "Cases" }] },
      environments: { get: async () => ({ hostId: "host", status: "ready" }) },
      providers: {
        list: async () =>
          ["first", "second"].map((id) => ({
            id,
            available: true,
            capabilities: { permissionModes: ["auto"] },
          })),
        models: async () => ({ models: [{ model: "one" }, { model: "two" }] }),
      },
      plugins: {
        experimental_discoverRpc: async () => ["first", "second"].map((pluginId) => ({ pluginId })),
        callRpc: async ({ pluginId, method }: { pluginId: string; method: string }) =>
          method.endsWith("listResources")
            ? {
                resources: [
                  {
                    id: "r",
                    providerId: pluginId,
                    scope: { kind: "host", hostId: "host" },
                    accountKey: "acct",
                  },
                ],
              }
            : {
                observedAt: mode === "unknown" ? null : clock,
                usage: {
                  status: "ok",
                  windows: [
                    {
                      id: "week",
                      usedPercent: offline || (pluginId === "first" && mode === "known") ? 100 : 12,
                      resetsAt: new Date(clock + 3600000).toISOString(),
                    },
                  ],
                },
              },
      },
    },
  );
  rt.settings.fallbackChain = "first/one,second/two";
  const configure = (r: Runtime) => {
    r.ownThreadMetadata = async () => metadata;
    r.primaryHostId = "host";
  };
  configure(rt);
  const tasks = times.map((_, i) => {
    const routine = {
      id: `r${i % 2}`,
      action: { brief: "[Case update · …] «Cases»" },
      trigger: {},
      authorised: [],
      rev: 1,
      paused: null,
    } as unknown as Routine;
    routine.scopeHash = scopeHashOf(routine);
    if (i < 2) rt.store.require("s").routines.routines.push(routine);
    const task = {
      threadId: `sender${i}`,
      state: "running",
      routine: { id: routine.id, rev: 1 },
    } as Task;
    rt.store.require("s").tasks.tasks.push(task);
    return task;
  });
  const data = (i: number) => ({
    thread: "thr_root",
    project: "project",
    caseKey: "case-0001",
    section: "sec",
    source: "archive",
    event: String(i),
    version: "1",
    text: `[Case update] fact-${i} at ${times[i]}`,
  });
  for (const [i, t] of tasks.entries()) await saveCaseFact(rt, "s", t, data(i));
  await saveCaseFact(rt, "s", tasks[1]!, data(0));
  await rt.store.saveRoutines("s");
  let current = rt;
  const restart = async () => {
    const store = new Store(root);
    await store.loadAll();
    current = new Runtime(rt.bb, store, new Roles(), rt.settings);
    configure(current);
    store.require("s").routines = structuredClone(rt.store.require("s").routines);
  };
  const run = async () => {
    await Promise.all([driveCase(current, key), driveCase(current, key)]).catch((e) => {
      if (e.message !== "creation ack lost") throw e;
    });
  };
  const state = () => transaction(root, (j) => j.cases[key]!);
  return {
    root,
    rt,
    metadata,
    rows,
    run,
    state,
    restart,
    completed,
    writes,
    stats: () => ({ refusals, creates, sends }),
    reset: () => {
      offline = false;
      setSystemTime(new Date(state().due + 1));
      clock = Date.now();
    },
  };
}
for (const mode of ["known", "false-positive", "unknown", "empty"] as const)
  test(`ten distinct case events, concurrent senders and restart: ${mode}`, async () => {
    setSystemTime(new Date(times[0]!));
    const w = await world(mode);
    expect(w.state().pending).toHaveLength(10);
    await w.run();
    if (mode === "unknown" || mode === "empty") {
      expect(w.stats().sends).toBe(0);
      expect(w.state().due).toBeGreaterThan(Date.now());
      await w.restart();
      await w.run();
      expect(w.stats().sends).toBe(0);
      if (mode === "unknown") return;
      w.reset();
    }
    for (let n = 0; n < 28; n++) {
      if ([0, 2, 7].includes(n)) await w.restart();
      await w.run();
    }
    expect(w.stats().refusals).toBe(mode === "false-positive" ? 1 : 0);
    expect(w.stats().creates).toBe(mode === "empty" ? 0 : 1);
    expect(w.state().done).toHaveLength(10);
    expect(w.state().pending).toHaveLength(0);
    expect(w.completed.size).toBe(10);
    expect(w.writes.size).toBe(10);
  });
test("stale leases and old generations cannot acknowledge a new flight", async () => {
  const w = await world("known");
  const now = Date.now();
  const first = acquire(w.root, key, now)!;
  const next = acquire(w.root, key, now + 61000)!;
  expect(() => update(w.root, key, first, () => true, now + 61001)).toThrow();
  expect(
    update(
      w.root,
      key,
      next,
      (c, j) => settle(c, j, { key: "old", generation: -1 } as Flight, now, "done"),
      now + 61002,
    ),
  ).toBe(false);
  expect(await Bun.file(caseFile(w.root)).exists()).toBe(true);
  expect(w.state().pending).toHaveLength(10);
});

test("reuse only a reserve tied to the same case, project, rights and account", async () => {
  const w = await world("known");
  const account = keyFor("host", "second", "acct");
  const m = {
    role: "case-reserve",
    caseKey: key,
    account,
    pair: keyFor("second", "two"),
    anchor: "thr_root",
  };
  w.metadata.push(
    { threadId: "thr_wrong", metadata: { ...m, caseKey: "other" } },
    { threadId: "thr_old", metadata: { ...m, account: "expired" } },
    { threadId: "thr_reserved", metadata: m },
  );
  w.rows.thr_reserved = [];
  await w.run();
  expect(w.stats().creates).toBe(0);
  expect(w.state().flight?.dest.thread).toBe("thr_reserved");
  expect(w.state().done).toEqual([]);
  await w.restart();
  await w.run();
  expect(w.state().done).toHaveLength(1);
  transaction(w.root, (j) => {
    j.cases[key]!.hold = "manual stop";
  });
  await w.run();
  expect(w.stats().sends).toBe(1);
});
