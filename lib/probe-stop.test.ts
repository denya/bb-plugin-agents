// AGT-360 (D-044): a probe can be paused per routine and stopped all at once.
// While stopped it reads nothing and fires nothing; a resume from a stop the
// user made counts what came meanwhile (the gap) instead of running it.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineCli } from "@get-bb/plugin-sdk";
import { moreCommands } from "./cliMore.ts";
import { fakeRuntime, startTurn, testSettings } from "./fakes.ts";
import { newClientKey } from "./ids.ts";
import {
  BUYER_A as A,
  fastSql,
  fixtureClassifier,
  fixtureTrigger,
  waDb,
} from "./probe-fixtures.ts";
import {
  cliPoke,
  loadProbes,
  noteWaWrite,
  parseProbesFile,
  probeIO,
  probeRunSettled,
  probeView,
  setProbeApproval,
  setProbePause,
  stopAllProbes,
  sweepProbes,
} from "./probes.ts";
import { MINUTE } from "./routine-time.ts";
import { bindProbe, saveRoutine, settleRun } from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import type { Task, UserEntry } from "./types.ts";

const T0 = Date.parse("2026-11-30T00:00:00Z");
const origSql = probeIO.sql;
beforeEach(() => {
  setSystemTime(new Date(T0));
  probeIO.sql = fastSql();
  probeIO.watch = false;
});
afterEach(() => {
  probeIO.sql = origSql;
  probeIO.watch = true;
  setSystemTime();
});

async function setup() {
  const briefs: string[] = [];
  const queued = [
    {
      id: "q-user",
      origin: "app",
      content: [
        { type: "text", text: "A follow-up" },
        { type: "localFile", path: "/tmp/example.pdf" },
      ],
    },
  ];
  const f = await fakeRuntime(
    {
      spawn: async (a: { input: Array<{ text?: string }> }) => {
        briefs.push(a.input[0]?.text ?? "");
        return { id: `thr_w${briefs.length}` };
      },
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        environmentId: null,
        projectId: "proj_personal",
        status: "active",
        parentThreadId: threadId === "thr_child01" ? "thr_worker1" : null,
      }),
      archive: async () => ({}),
      send: async () => ({}),
      stop: async () => ({}),
      queuedMessages: {
        list: async () => queued,
        delete: async ({ queuedMessageId }: { queuedMessageId: string }) => {
          const index = queued.findIndex((q) => q.id === queuedMessageId);
          if (index >= 0) queued.splice(index, 1);
          return {};
        },
      },
    },
    {
      providers: {
        list: async () => [],
        models: async () => ({
          models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
        }),
      },
    },
  );
  const dir = await mkdtemp(join(tmpdir(), "probe-stop-"));
  const wa = await waDb(join(dir, "wa"));
  f.rt.settings = { ...testSettings, maxWorkers: 4, whatsappMessagesDb: wa.path };
  fixtureClassifier(f.rt);
  f.rt.onRoutineSettled = async (slug, task) => {
    await settleRun(f.rt, slug, task);
    await probeRunSettled(f.rt, slug, task);
  };
  const e = (await f.rt.store.append("s", {
    kind: "user",
    text: "следи за чатом покупателя",
    clientKey: newClientKey(),
    sender: { kind: "user" },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: null,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  })) as UserEntry;
  startTurn(f.rt.store.require("s").agent.frontDesk, e.id);
  const out = await saveRoutine(
    f.rt,
    "s",
    {
      title: "Buyers",
      label: "buyer chats",
      when: { type: "hook" as const },
      brief: "Read new buyer messages and draft replies.",
      probe: { trigger: fixtureTrigger, sources: [{ kind: "wa-db", jids: [A] }], everyMinutes: 1 },
    },
    T0,
  );
  if (!("id" in out)) throw new Error("expected a save");
  await setProbeApproval(f.rt, "s", out.id, true, "all", T0);
  startTurn(f.rt.store.require("s").agent.frontDesk, null);
  const p = (await loadProbes(f.rt, "s")).probes[0];
  if (!p) throw new Error("no probe");
  // Messages settle at once; nothing holds a run in these tests.
  p.settleSeconds = 0;
  p.ownerQuietMinutes = 0;
  return { ...f, wa, briefs, p, queued, routineId: out.id };
}

type W = Awaited<ReturnType<typeof setup>>;

function counting() {
  const real = probeIO.sql;
  const box = { reads: 0, restore: () => (probeIO.sql = real) };
  probeIO.sql = (path, sql) => {
    box.reads += 1;
    return real(path, sql);
  };
  return box;
}

const stops: Array<[string, (w: W) => void, (w: W) => void]> = [
  [
    "global",
    (w) => (w.rt.settings = { ...w.rt.settings, probesStopped: true }),
    (w) => (w.rt.settings = { ...w.rt.settings, probesStopped: false }),
  ],
  [
    "probe",
    (w) => (w.p.paused = { since: new Date(T0).toISOString(), by: "user" }),
    (w) => (w.p.paused = null),
  ],
  ["routine", (w) => (routineOf(w).paused = "user"), (w) => (routineOf(w).paused = null)],
  [
    "agent",
    (w) => (w.store.require("s").agent.pausedAt = new Date(T0).toISOString()),
    (w) => (w.store.require("s").agent.pausedAt = null),
  ],
];
const routineOf = (w: W) => {
  const r = w.store.require("s").routines.routines.find((x) => x.id === w.routineId);
  if (!r) throw new Error("no routine");
  return r;
};

test("every stop: the grid, a WhatsApp write and a poke read nothing and start nothing; a poke is muted", async () => {
  for (const [name, on] of stops) {
    const w = await setup();
    on(w);
    w.wa.add(`m-${name}`, A, T0 + MINUTE);
    const box = counting();
    try {
      for (let t = T0 + 20_000; t <= T0 + 10 * MINUTE; t += 20_000) {
        if (t === T0 + 2 * MINUTE) noteWaWrite(w.wa.path, t);
        await sweepProbes(w.rt, t);
      }
      const poke = await cliPoke(w.rt, "s", { routine: "Buyers" }, T0 + 11 * MINUTE);
      expect(poke.status, name).toBe("muted");
      expect(box.reads, name).toBe(0);
      expect(w.briefs, name).toHaveLength(0);
      expect(w.p.pokedAt, name).toBeNull();
    } finally {
      box.restore();
    }
  }
});

test("resume without catch-up: the cursor moves to now, the gap is counted and passed once, no run from the backlog", async () => {
  for (const [name, on, off] of stops) {
    const w = await setup();
    on(w);
    await sweepProbes(w.rt, T0 + 20_000);
    w.wa.add(`g1-${name}`, A, T0 + MINUTE);
    w.wa.add(`g2-${name}`, A, T0 + 2 * MINUTE);
    await sweepProbes(w.rt, T0 + 3 * MINUTE);
    off(w);
    await sweepProbes(w.rt, T0 + 5 * MINUTE);
    expect(w.briefs, name).toHaveLength(0);
    expect(w.p.gap?.count, name).toBe(2);
    expect(w.p.gap?.chats, name).toEqual({ "Buyer One": 2 });
    // A new message: one run, and its trigger names the gap once.
    w.wa.add(`n1-${name}`, A, T0 + 6 * MINUTE);
    await sweepProbes(w.rt, T0 + 7 * MINUTE);
    expect(w.briefs, name).toHaveLength(1);
    expect(w.briefs[0], name).toContain("Not read while the probe was stopped");
    expect(w.briefs[0], name).toContain("2 messages");
    expect(w.p.gap?.told, name).toBe(true);
    const v = probeView(w.rt, "s", w.routineId, T0 + 7 * MINUTE);
    expect(v?.gap?.count, name).toBe(2);
  }
});

test("resume with catch-up: the backlog is one batch, one run", async () => {
  const w = await setup();
  await setProbePause(w.rt, "s", "Buyers", true, { by: "user" }, T0);
  await sweepProbes(w.rt, T0 + 20_000);
  w.wa.add("c1", A, T0 + MINUTE);
  w.wa.add("c2", A, T0 + 2 * MINUTE);
  await setProbePause(w.rt, "s", "Buyers", false, { by: "user", catchUp: true }, T0 + 3 * MINUTE);
  await sweepProbes(w.rt, T0 + 4 * MINUTE);
  await sweepProbes(w.rt, T0 + 5 * MINUTE);
  expect(w.briefs).toHaveLength(1);
  expect(w.p.gap ?? null).toBeNull();
});

test("an automatic pause (3 failures) keeps today's rule: no gap, the backlog is taken up", async () => {
  const w = await setup();
  routineOf(w).paused = "failures";
  await sweepProbes(w.rt, T0 + 20_000);
  w.wa.add("a1", A, T0 + MINUTE);
  await sweepProbes(w.rt, T0 + 2 * MINUTE);
  routineOf(w).paused = null;
  await sweepProbes(w.rt, T0 + 3 * MINUTE);
  expect(w.p.gap ?? null).toBeNull();
  expect(w.briefs).toHaveLength(1);
});

test("a stop during a source read prevents the next query, the next source and the run", async () => {
  const w = await setup();
  let gmailReads = 0;
  let sqlReads = 0;
  const real = { ...probeIO };
  probeIO.gws = async () => {
    gmailReads += 1;
    return { exit: 0, json: { historyId: "100", emailAddress: "fixture-mail@example.invalid" } };
  };
  try {
    await bindProbe(
      w.rt,
      "s",
      {
        routine: "Buyers",
        probe: {
          trigger: fixtureTrigger,
          everyMinutes: 1,
          sources: [{ kind: "wa-db", jids: [A] }, { kind: "gmail" }],
        },
      },
      T0,
    );
    gmailReads = 0;
    w.wa.add("r1", A, T0 + MINUTE);
    probeIO.sql = (path, sql) => {
      sqlReads += 1;
      w.rt.settings = { ...w.rt.settings, probesStopped: true };
      return real.sql(path, sql);
    };
    await sweepProbes(w.rt, T0 + 2 * MINUTE);
  } finally {
    Object.assign(probeIO, real);
  }
  expect(sqlReads).toBe(1);
  expect(gmailReads).toBe(0);
  expect(w.briefs).toHaveLength(0);
});

test("the global stop stops a running probe run; its cursor does not move", async () => {
  const w = await setup();
  w.wa.add("s1", A, T0 + MINUTE);
  await sweepProbes(w.rt, T0 + 2 * MINUTE);
  expect(w.briefs).toHaveLength(1);
  const run = w.store.require("s").tasks.tasks.find((t) => t.routine?.probe) as Task;
  run.state = "running";
  const before = JSON.stringify(w.p.cursor);
  w.rt.settings = { ...w.rt.settings, probesStopped: true };
  expect(await stopAllProbes(w.rt)).toBe(1);
  expect(["stopped", "closed"]).toContain(run.state);
  expect(JSON.stringify(w.p.cursor)).toBe(before);
  expect(w.queued).toEqual([
    {
      id: "q-user",
      origin: "app",
      content: [
        { type: "text", text: "A follow-up" },
        { type: "localFile", path: "/tmp/example.pdf" },
      ],
    },
  ]);
});

test("global stop blocks queued probe runs at drain, including after reload", async () => {
  const w = await setup();
  w.wa.add("s1", A, T0 + MINUTE);
  await sweepProbes(w.rt, T0 + 2 * MINUTE);
  const record = w.store.require("s");
  const live = record.tasks.tasks.find((t) => t.routine?.probe);
  if (!live?.routine) throw new Error("expected a live probe");
  const probe: Task = { ...live, ref: "t_probe2", threadId: null, state: "queued" };
  const { probe: _probe, ...scheduled } = live.routine;
  const cron: Task = {
    ...probe,
    ref: "t_cron22",
    routine: scheduled,
  };
  record.tasks.tasks.push(probe, cron);
  w.rt.settings = { ...w.rt.settings, probesStopped: true };
  await w.rt.drain("s");
  expect(w.briefs).toHaveLength(2);
  expect(probe.state).toBe("queued");
  expect(cron.state).toBe("running");
  expect(await stopAllProbes(w.rt)).toBe(2);
  expect(probe.state).toBe("stopped");
  expect(cron.state).toBe("running");
  expect(w.briefs).toHaveLength(2);
});

test("pause survives a reload; the view renders from the file with every reader failing", async () => {
  const w = await setup();
  await setProbePause(w.rt, "s", "Buyers", true, { by: "agent" }, T0);
  const file = parseProbesFile(JSON.stringify(await loadProbes(w.rt, "s")));
  expect(file?.probes[0]?.paused?.by).toBe("agent");
  const real = probeIO.sql;
  probeIO.sql = () => {
    throw new Error("no reads in the view");
  };
  try {
    const v = probeView(w.rt, "s", w.routineId, T0);
    expect(v?.state).toBe("paused");
    expect(v?.sources[0]?.chats).toEqual(["Buyer One"]);
  } finally {
    probeIO.sql = real;
  }
  // An old file (no AGT-360 keys) still reads.
  const old = JSON.parse(JSON.stringify(await loadProbes(w.rt, "s")));
  delete old.probes[0].paused;
  delete old.probes[0].last;
  expect(parseProbesFile(JSON.stringify(old))).not.toBeNull();
});

test("who: pause from a plugin thread is allowed; resume from one needs the user's proven word", async () => {
  const w = await setup();
  w.rt.roles.set("thr_worker1", { slug: "s", role: "worker", ref: "t_aaaaaa" });
  const cli = defineCli({ name: "agents", summary: "t", commands: moreCommands(w.rt, (s) => s) });
  const run = (args: string[], threadId?: string) =>
    cli.run(args, {
      signal: new AbortController().signal,
      ...(threadId ? { threadId } : {}),
    } as never);
  expect((await run(["probe", "pause", "Buyers", "--agent", "s"], "thr_worker1")).exitCode).toBe(0);
  expect(w.p.paused?.by).toBe("agent");
  const refused = await run(["probe", "resume", "Buyers", "--agent", "s"], "thr_worker1");
  expect(refused.exitCode).not.toBe(0);
  expect(w.p.paused).not.toBeNull();
  const child = await run(["probe", "resume", "Buyers", "--agent", "s"], "thr_child01");
  expect(child.exitCode).not.toBe(0);
  expect(w.p.paused).not.toBeNull();
  // The owner's own terminal (no thread).
  expect((await run(["probe", "resume", "Buyers", "--agent", "s"])).exitCode).toBe(0);
  expect(w.p.paused ?? null).toBeNull();
  // The global start from a plugin thread without proof is refused.
  w.rt.setProbesStopped = async (on) => {
    w.rt.settings = { ...w.rt.settings, probesStopped: on };
  };
  expect((await run(["probes", "stop"], "thr_worker1")).exitCode).toBe(0);
  expect(w.rt.settings.probesStopped).toBe(true);
  expect((await run(["probes", "start"], "thr_worker1")).exitCode).not.toBe(0);
  expect(w.rt.settings.probesStopped).toBe(true);
  expect((await run(["probes", "start"], "thr_child01")).exitCode).not.toBe(0);
  expect(w.rt.settings.probesStopped).toBe(true);
  expect((await run(["probes", "start"])).exitCode).toBe(0);
  expect(w.rt.settings.probesStopped).toBe(false);
});

test("a detached probe retains its routine's pause when a worker binds it again", async () => {
  const w = await setup();
  await setProbePause(w.rt, "s", "Buyers", true, { by: "user" }, T0);
  await bindProbe(w.rt, "s", { routine: "Buyers", probe: null }, T0);
  const detached = parseProbesFile(JSON.stringify(await loadProbes(w.rt, "s")));
  expect(detached?.detachedPauses?.[w.routineId]).toEqual(w.p.paused ?? undefined);
  w.wa.add("paused1", A, T0 + MINUTE);
  const box = counting();
  try {
    await bindProbe(
      w.rt,
      "s",
      {
        routine: "Buyers",
        probe: { trigger: fixtureTrigger, sources: [{ kind: "wa-db", jids: [A] }] },
      },
      T0 + MINUTE,
    );
    await sweepProbes(w.rt, T0 + 2 * MINUTE);
    expect(probeView(w.rt, "s", w.routineId)?.state).toBe("paused");
    expect(box.reads).toBe(0);
    expect(w.briefs).toHaveLength(0);
  } finally {
    box.restore();
  }
});

void ({} as Runtime);
