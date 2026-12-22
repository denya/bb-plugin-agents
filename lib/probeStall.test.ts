// AGT-568 (D-136): a probe's run that could not start is tried again by itself,
// never twice with a worker, and a jam is told to the user. Synthetic data only.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeRuntime, startTurn, testSettings, userTurn } from "./fakes.ts";
import { fastSql, tgArchive } from "./probe-fixtures.ts";
import { nextStartAt, stallText } from "./probeStall.ts";
import {
  checkProbe,
  loadProbes,
  probeIO,
  probeJams,
  probeLine,
  probeRunKeys,
  probeRunSettled,
  probeView,
  setProbeApproval,
  setProbePause,
  sweepProbes,
} from "./probes.ts";
import { MINUTE } from "./routine-time.ts";
import { changeRoutine, fireRoutine, saveRoutine, settleRun, sweepRoutines } from "./routines.ts";
import type { Task } from "./types.ts";

const T0 = Date.parse("2026-11-30T00:00:00Z");
const NO_ACCOUNT = "W has no confirmed available account. No eligible fallback is available.";
const AT_LIMIT = "W is at its limit until 18:00. No eligible fallback is available.";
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

type Meta = { threadId: string; metadata: Record<string, unknown> };

async function world(words = "следи за семейным чатом про переводы") {
  const w = {
    /** Every spawn request, by the probe's brief. */
    spawns: [] as Array<{ text: string; model: string; ticket: string }>,
    /** Threads BB shows for the plugin. */
    threads: [] as Meta[],
    spawn: "ok" as "ok" | { status?: number },
    search: "ok" as "ok" | "down",
    pushes: [] as string[],
    threadStatus: "active",
    sends: 0,
    skip: /спасибо/i,
    now: T0,
  };
  const f = await fakeRuntime(
    {
      spawn: async (a: {
        input: Array<{ text?: string }>;
        model: string;
        pluginMetadata: { ticket: string };
      }) => {
        const n = w.spawns.length + 1;
        w.spawns.push({
          text: a.input.map((x) => x.text ?? "").join("\n"),
          model: a.model,
          ticket: a.pluginMetadata.ticket,
        });
        if (w.spawn !== "ok") throw Object.assign(new Error("no start"), w.spawn);
        w.threads.push({ threadId: `thr_w${n}`, metadata: a.pluginMetadata });
        return { id: `thr_w${n}` };
      },
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        environmentId: null,
        projectId: "proj_personal",
        status: w.threadStatus,
      }),
      list: async ({ archived, offset }: { archived: boolean; offset: number }) => {
        if (w.search === "down") throw new Error("the list is down");
        return archived || offset ? [] : w.threads.map((t) => ({ id: t.threadId }));
      },
      experimental_listPluginMetadata: async () => ({ threads: w.threads }),
      archive: async () => ({}),
      send: async () => {
        w.sends++;
        return {};
      },
      stop: async () => ({}),
      queuedMessages: { list: async () => [], delete: async () => ({}) },
    },
    {
      providers: {
        list: async () => [],
        models: async ({ providerId }: { providerId: string }) => ({
          models:
            providerId === "codex"
              ? [{ id: "gpt-6-luna", model: "gpt-6-luna", displayName: "Luna" }]
              : [
                  { id: "w", model: "w", displayName: "W", isDefault: true },
                  { id: "w2", model: "w2", displayName: "W2" },
                ],
        }),
      },
    },
  );
  const { rt, store } = f;
  const dir = await mkdtemp(join(tmpdir(), "stall-"));
  const tg = await tgArchive(dir);
  tg.db.run("ALTER TABLE messages ADD COLUMN edit_date TEXT");
  rt.settings = {
    ...testSettings,
    maxWorkers: 4,
    telegramArchives: `${dir}/tg-archive*/imported/latest.db`,
  };
  rt.onRoutineSettled = async (slug, task) => {
    await settleRun(rt, slug, task);
    await probeRunSettled(rt, slug, task);
  };
  rt.classify = async (_rt, prompt) => {
    const lines = [...prompt.matchAll(/^(m\d+) \| .*$/gm)];
    const hit = lines.find((m) => !w.skip.test(m[0]));
    return {
      text: JSON.stringify(
        hit
          ? { decision: "run", evidence: [{ id: hit[1], rule: 1 }], why: "a transfer" }
          : { decision: "skip", evidence: [], why: "small talk" },
      ),
      model: "fake",
      ms: 1,
    };
  };
  rt.alert = async (_slug, text) => {
    w.pushes.push(text);
    return true;
  };
  startTurn(store.require("s").agent.frontDesk, await userTurn(store, "s", words));
  tg.add(100, 1, T0 - 60 * MINUTE);
  await tg.touch(T0);
  const saved = await saveRoutine(
    rt,
    "s",
    {
      title: "Transfers",
      label: "record transfers",
      when: { type: "hook" },
      brief: "Record the transfers asked in the chat.",
      probe: {
        sources: [{ kind: "tg-archive", path: tg.path, chatIds: [100] }],
        trigger: { rules: ["a transfer is asked"], mode: "on" },
      },
    },
    T0,
  );
  if (!("id" in saved)) throw new Error("expected a save");
  await setProbeApproval(rt, "s", "Transfers", true, "all", T0);

  const probe = async () => (await loadProbes(rt, "s")).probes[0]!;
  const runs = () => store.require("s").routines.runs;
  const routine = () => store.require("s").routines.routines[0]!;
  const tasks = () => store.require("s").tasks.tasks.filter((t) => t.routine);
  /** The clock's tick at `now`. */
  const tick = async (now: number) => {
    w.now = now;
    setSystemTime(new Date(now));
    await tg.touch(now);
    await sweepProbes(rt, now, true);
  };
  /** A tick each half minute up to `until`, as the plugin's own loop. */
  const run = async (until: number, step = MINUTE / 2) => {
    while (w.now + step <= until) await tick(w.now + step);
  };
  /** Messages read from the archive now, as its watch does. */
  const read = async () => {
    const p = await probe();
    await store.run("s", () => checkProbe(rt, "s", p, "clock", w.now, true, w.now));
  };
  const say = async (mid: number, text: string) => {
    // One read answers every check of the same moment.
    w.now += 1000;
    setSystemTime(new Date(w.now));
    tg.add(100, mid, w.now, 0, text);
    await tg.touch(w.now);
    await read();
  };
  const edit = async (mid: number, text: string) => {
    tg.db.run("UPDATE messages SET message_text = ?, edit_date = ? WHERE message_id = ?", [
      text,
      new Date(w.now).toISOString(),
      mid,
    ]);
    await tg.touch(w.now);
    await read();
  };
  const finish = async (t: Task, state: "done" | "failed" = "done") => {
    t.state = state;
    t.result = { status: state, text: "Recorded.", turnId: null } as never;
    await store.run("s", async () => rt.onRoutineSettled?.("s", t));
    // The check the plugin queues on a real timer when a run settles.
    await read();
  };
  const jams = () =>
    store
      .view("s")
      .flatMap((e) =>
        e.kind === "notice" && e.eventKey?.startsWith("probe-stall:")
          ? [{ text: e.text, level: e.level, settled: !!e.settled }]
          : [],
      );
  const failedCards = () =>
    store.view("s").filter((e) => e.kind === "task" && e.event === "failed").length;
  const available = rt.avoidBookedModel.bind(rt);
  const model = (why: string | null) => {
    rt.avoidBookedModel = why === null ? available : async () => why;
  };
  await sweepProbes(rt, T0, true, true);
  await tick(T0 + MINUTE / 2);
  return Object.assign(w, {
    ...f,
    id: saved.id,
    probe,
    runs,
    routine,
    tasks,
    tick,
    run,
    say,
    edit,
    finish,
    jams,
    failedCards,
    model,
  });
}

type World = Awaited<ReturnType<typeof world>>;

/** The minutes after the first try at which the batch was tried, read from the jam's own count. */
async function triesUntil(w: World, until: number, step = MINUTE): Promise<number[]> {
  const at: number[] = [];
  let seen = (await w.probe()).stall?.tries ?? 0;
  while (w.now + step <= until) {
    await w.tick(w.now + step);
    const tries = (await w.probe()).stall?.tries ?? 0;
    if (tries > seen) at.push(w.now);
    seen = tries;
  }
  return at;
}

test("the pauses are 1, 5, then 15 minutes", () => {
  expect([1, 2, 3, 4, 20].map((n) => nextStartAt(n, 0) / MINUTE)).toEqual([1, 5, 15, 15, 15]);
});

describe("a refused start is tried again by itself", () => {
  test("no model: one row, no failed card, charges kept, pauses 1, 5, 15, 15; then it starts", async () => {
    const w = await world();
    const before = w.routine().lastStartAt;
    w.model(NO_ACCOUNT);
    await w.say(2, "Record a fictional transfer.");
    const tries = await triesUntil(w, T0 + 5 * 60 * MINUTE);
    expect(tries.length).toBeGreaterThanOrEqual(20);
    const gaps = tries.slice(1).map((at, i) => (at - (tries[i] ?? 0)) / MINUTE);
    expect(gaps.slice(0, 2)).toEqual([1, 5]);
    expect(new Set(gaps.slice(2))).toEqual(new Set([15]));
    const p = await w.probe();
    expect(w.runs()).toHaveLength(1);
    expect(w.runs()[0]).toMatchObject({ status: "failed", neverStarted: true });
    expect(w.tasks()).toHaveLength(0);
    expect(w.failedCards()).toBe(0);
    expect(p.charges).toEqual([]);
    expect(p.counters.wakes).toBe(0);
    expect(w.routine()).toMatchObject({ failures: 1, paused: null, lastStartAt: before });
    expect(w.spawns).toHaveLength(0);

    const ref = w.runs()[0]?.task;
    w.model(null);
    await w.run(w.now + 15 * MINUTE);
    expect(w.spawns).toHaveLength(1);
    expect(w.runs()).toHaveLength(1);
    expect(w.tasks()[0]?.ref).toBe(ref ?? "");
    await w.finish(w.tasks()[0]!);
    expect(p.queue).toEqual([]);
    expect(p.stall ?? null).toBeNull();
    await w.run(w.now + 30 * MINUTE);
    expect(w.spawns).toHaveLength(1);
  });

  const refusals: Array<[string, (w: World) => () => void, string]> = [
    [
      "a model's limit",
      (w) => {
        w.model(AT_LIMIT);
        return () => w.model(null);
      },
      "limit",
    ],
    [
      "a refused plan",
      (w) => {
        const plan = w.rt.planWorker.bind(w.rt);
        w.rt.planWorker = async () => "The folder is gone.";
        return () => {
          w.rt.planWorker = plan;
        };
      },
      "plan",
    ],
    [
      "a 429 from BB",
      (w) => {
        w.spawn = { status: 429 };
        return () => {
          w.spawn = "ok";
        };
      },
      "refused",
    ],
    [
      "a failed preparation",
      (w) => {
        const ensure = w.rt.ensureContext.bind(w.rt);
        w.rt.ensureContext = async () => {
          throw new Error("no context");
        };
        return () => {
          w.rt.ensureContext = ensure;
        };
      },
      "setup",
    ],
    [
      "an expired ticket",
      (w) => {
        w.spawn = {};
        return () => {
          w.spawn = "ok";
        };
      },
      "lost",
    ],
  ];
  for (const [name, refuse, cause] of refusals)
    test(name, async () => {
      const w = await world();
      const restore = refuse(w);
      await w.say(2, "Record a fictional transfer.");
      await w.run(T0 + 5 * MINUTE);
      const p = await w.probe();
      expect(p.stall?.cause as string).toBe(cause);
      restore();
      const tried = w.spawns.length;
      await w.run(w.now + 20 * MINUTE);
      expect(w.spawns.length).toBe(tried + 1);
      expect(w.runs()).toHaveLength(1);
      expect(w.runs()[0]).toMatchObject({ status: "running", started: true });
      expect(w.failedCards()).toBe(0);
      expect(p.stall ?? null).toBeNull();
    });

  test("a restart keeps the jam: its start, its tries and the next one", async () => {
    const w = await world();
    w.model(NO_ACCOUNT);
    await w.say(2, "Record a fictional transfer.");
    await w.run(T0 + 12 * MINUTE);
    const { stall } = await w.probe();
    expect(stall?.tries).toBe(3);
    const text = w.jams();
    const before = await w.probe();
    const row = structuredClone(w.runs()[0]);
    await w.store.loadAll();
    expect(await w.probe()).not.toBe(before);
    const kept = (p: typeof before) => [p.stall, p.stallLines, p.charges, p.retryAt, p.queueDueAt];
    expect(kept(await w.probe())).toEqual(kept(before));
    expect((await w.probe()).stallLines).toHaveLength(1);
    expect(w.runs()[0]).not.toBe(row);
    expect(w.runs()[0]).toEqual(row as never);
    expect(w.runs()[0]).toMatchObject({ neverStarted: true, startCause: "account", counted: true });
    expect(await triesUntil(w, Date.parse(stall?.nextAt ?? "") + 15 * MINUTE, MINUTE / 2)).toEqual([
      Date.parse(stall?.nextAt ?? ""),
      Date.parse(stall?.nextAt ?? "") + 15 * MINUTE,
    ]);
    expect(w.jams()).toEqual(text);
    expect(w.runs()).toHaveLength(1);
  });

  test("the next try uses the model set meanwhile; a poke does not wait", async () => {
    const w = await world();
    w.model(NO_ACCOUNT);
    await w.say(2, "Record a fictional transfer.");
    await w.run(T0 + 8 * MINUTE);
    w.model(null);
    w.store.require("s").agent.workerModel = {
      provider: "claude-code",
      model: "w2",
      reasoning: "",
    } as never;
    const p = await w.probe();
    await w.store.run("s", () => checkProbe(w.rt, "s", p, "poke", w.now));
    expect(w.spawns.map((x) => x.model)).toEqual(["w2"]);
  });
});

describe("one worker for one batch", () => {
  for (const [name, spawn] of [
    ["no answer", {}],
    ["a timeout", { status: 408 }],
    ["a 5xx", { status: 503 }],
  ] as const)
    test(`${name}: waits, and the thread found later joins the same run`, async () => {
      const w = await world();
      w.spawn = spawn;
      await w.say(2, "Record a fictional transfer.");
      await w.run(T0 + 90_000);
      expect(w.spawns).toHaveLength(1);
      expect(w.tasks()[0]).toMatchObject({ state: "starting", threadId: null });
      w.threads.push({ threadId: "thr_late", metadata: { ticket: w.spawns[0]?.ticket } });
      w.spawn = "ok";
      await w.run(T0 + 6 * MINUTE);
      expect(w.spawns).toHaveLength(1);
      expect(w.runs()).toHaveLength(1);
      expect(w.tasks()[0]?.threadId).toBe("thr_late");
    });

  test("a failed search proves nothing: no second worker, and it is a jam", async () => {
    const w = await world();
    w.spawn = { status: 429 };
    w.search = "down";
    await w.say(2, "Record a fictional transfer.");
    await w.run(T0 + 40 * MINUTE);
    await w.rt.store.run("s", () => w.rt.settleLostStart("s", w.tasks()[0]!, w.now));
    expect(w.spawns).toHaveLength(1);
    expect(w.tasks()[0]?.state).toBe("starting");
    expect(w.jams()).toHaveLength(1);
    expect(w.pushes).toHaveLength(1);
    w.search = "ok";
    w.spawn = "ok";
    await w.run(w.now + 5 * MINUTE);
    expect(w.spawns).toHaveLength(2);
    expect(w.jams().map((x) => x.settled)).toEqual([true]);
  });

  for (const edited of [false, true])
    test(`a thread that comes up after its ticket was given up is joined${edited ? "; an edit made meanwhile gets its own run" : ""}`, async () => {
      const w = await world();
      w.spawn = {};
      await w.say(2, "Record a fictional transfer.");
      while (!(await w.probe()).lost?.length) await w.tick(w.now + MINUTE / 2);
      expect(w.tasks()).toHaveLength(0);
      expect((await w.probe()).charges).toEqual([]);
      // What proves the batch had a start in doubt survives a restart.
      const kept = structuredClone([(await w.probe()).lost, w.runs()[0]?.tickets]);
      await w.store.loadAll();
      expect([(await w.probe()).lost, w.runs()[0]?.tickets]).toEqual(kept);
      expect(kept[0]).toHaveLength(1);
      expect(kept[1]).toEqual([w.spawns[0]?.ticket ?? ""]);
      w.spawn = "ok";
      w.threads.push({ threadId: "thr_late", metadata: { ticket: w.spawns[0]?.ticket } });
      if (edited) await w.edit(2, "Record a corrected transfer.");
      await w.run(w.now + 6 * MINUTE);
      expect(w.spawns).toHaveLength(1);
      expect(w.tasks().map((t) => t.threadId)).toEqual(["thr_late"]);
      expect((await w.probe()).charges).toHaveLength(1);
      await w.finish(w.tasks()[0]!);
      await w.run(w.now + 5 * MINUTE);
      expect(w.spawns).toHaveLength(edited ? 2 : 1);
      if (edited) expect(w.tasks()).toHaveLength(2);
      else expect((await w.probe()).queue).toEqual([]);
    });

  test("a run that had a worker is never started again; a duplicate of it moves the queue", async () => {
    for (const end of ["done", "failed"] as const) {
      const w = await world();
      await w.say(2, "Record a fictional transfer.");
      await w.run(T0 + 2 * MINUTE);
      const p = await w.probe();
      const queue = structuredClone(p.queue);
      await w.finish(w.tasks()[0]!, end);
      expect(p.queue).toEqual([]);
      // The same batch is back in the queue, its work long pruned.
      p.queue = queue ?? [];
      p.queueDueAt = new Date(w.now).toISOString();
      w.store.require("s").tasks.tasks = [];
      await w.run(w.now + 5 * MINUTE);
      expect(w.spawns).toHaveLength(1);
      expect(w.runs()).toHaveLength(1);
      expect(p.queue).toEqual([]);
      expect(p.stall ?? null).toBeNull();
    }
  });

  test("an old failed row: with a started run on its key it moves on, alone it is a jam without a worker", async () => {
    for (const withRun of [true, false]) {
      const w = await world();
      await w.say(2, "Record a fictional transfer.");
      await w.run(T0 + 2 * MINUTE);
      const p = await w.probe();
      const queue = structuredClone(p.queue);
      await w.finish(w.tasks()[0]!);
      const row = w.runs()[0]!;
      const { started: _s, counted: _c, ...old } = row;
      const before = { ...old, id: "rr_old", task: "t_old", status: "failed" as const };
      w.store.require("s").routines.runs = withRun ? [before, row] : [before];
      p.queue = queue ?? [];
      p.queueDueAt = new Date(w.now).toISOString();
      await w.run(w.now + 5 * MINUTE);
      expect(w.spawns).toHaveLength(1);
      if (withRun) expect(p.queue).toEqual([]);
      else expect(p.stall?.cause).toBe("unconfirmed");
    }
  });
});

test("the Money case: every message ends in exactly one started run or is skipped", async () => {
  const w = await world();
  w.model(NO_ACCOUNT);
  for (const mid of [2, 3, 4, 5]) await w.say(mid, `Record fictional transfer ${mid}.`);
  await w.run(T0 + 20 * MINUTE);
  for (const mid of [6, 7, 8, 9, 10, 11])
    await w.say(mid, mid % 2 ? "спасибо" : `Record fictional transfer ${mid}.`);
  await w.edit(3, "Record fictional transfer 3, corrected.");
  await w.run(T0 + 6 * 60 * MINUTE, 5 * MINUTE);
  expect(w.spawns).toHaveLength(0);
  expect((await w.probe()).stall?.since.slice(0, 13)).toBe("2026-11-30T00");
  w.model(null);
  for (let i = 0; i < 60; i++) {
    await w.tick(w.now + MINUTE);
    for (const t of w.tasks()) if (t.state === "running") await w.finish(t);
  }
  expect((await w.probe()).queue).toEqual([]);
  const seen = w.spawns.map((x) => x.text);
  for (const mid of [2, 3, 4, 5, 6, 8, 10])
    expect([mid, seen.filter((t) => new RegExp(`100\\|${mid}\\b`).test(t)).length]).toEqual([
      mid,
      1,
    ]);
});

test("an edit during a jam starts only the latest version and does not restart the jam's clock", async () => {
  const w = await world();
  w.model(NO_ACCOUNT);
  await w.say(2, "Record a fictional transfer.");
  await w.run(T0 + 8 * MINUTE);
  const before = (await w.probe()).stall;
  await w.edit(2, "Record a corrected transfer.");
  await w.run(T0 + 40 * MINUTE);
  const p = await w.probe();
  expect(p.stall?.since).toBe(before?.since ?? "");
  expect(p.stall?.tries).toBeGreaterThan(before?.tries ?? 0);
  expect(w.routine().failures).toBe(1);
  expect(w.jams()).toHaveLength(1);
  w.model(null);
  await w.run(w.now + 16 * MINUTE);
  expect(w.spawns).toHaveLength(1);
  expect(w.spawns[0]?.text).toContain("(edited");
  await w.finish(w.tasks()[0]!);
  expect(p.queue).toEqual([]);
  await w.run(w.now + 16 * MINUTE);
  expect(w.spawns).toHaveLength(1);
});

describe("what the user is told", () => {
  test("silence to 10 minutes, one line, one push at 30, a reminder a day, settled at the start", async () => {
    const w = await world();
    w.model(NO_ACCOUNT);
    await w.say(2, "Record a fictional transfer.");
    while (!(await w.probe()).stall) await w.tick(w.now + MINUTE / 2);
    const since = Date.parse((await w.probe()).stall?.since ?? "");
    await w.run(since + 9.5 * MINUTE);
    expect(w.jams()).toEqual([]);
    expect(probeJams(w.rt, w.now)).toBe(0);
    await w.run(since + 10 * MINUTE);
    expect(w.jams()).toHaveLength(1);
    expect(w.jams()[0]).toMatchObject({ level: "error", settled: false });
    expect(w.jams()[0]?.text).toContain("The routine «Transfers» cannot start since 30.11");
    expect(w.jams()[0]?.text).toContain("Messages waiting: 1.");
    expect(w.jams()[0]?.text).not.toContain("fictional");
    expect(probeJams(w.rt, w.now)).toBe(1);
    expect(probeView(w.rt, "s", w.id, w.now)?.stall?.why).toContain("no model account");
    expect(probeLine(w.rt, "s", w.id, w.now)).toContain("cannot start since");
    await w.run(since + 29.5 * MINUTE);
    expect(w.pushes).toEqual([]);
    await w.run(since + 3 * 60 * MINUTE, 15 * MINUTE);
    expect(w.pushes).toHaveLength(1);
    expect(w.jams()).toHaveLength(1);
    await w.run(since + 24 * 60 * MINUTE + 30 * MINUTE, 15 * MINUTE);
    expect(w.pushes).toHaveLength(1);
    expect(w.jams().map((x) => x.settled)).toEqual([true, false]);
    expect(w.jams()[1]?.text).toContain("still cannot start");
    w.model(null);
    await w.run(w.now + 16 * MINUTE);
    expect(w.spawns).toHaveLength(1);
    expect(w.jams().map((x) => x.settled)).toEqual([true, true]);

    // A new jam is told again.
    await w.finish(w.tasks()[0]!);
    w.model(NO_ACCOUNT);
    await w.say(3, "Record another fictional transfer.");
    await w.run(w.now + 33 * MINUTE);
    expect(w.jams()).toHaveLength(3);
    expect(w.pushes).toHaveLength(2);
  }, 30_000);

  test("a jam under 30 minutes does not push; a skipped batch and a stopped probe end it", async () => {
    for (const end of ["start", "skip", "stop"] as const) {
      const w = await world();
      w.model(NO_ACCOUNT);
      await w.say(2, "Record a fictional transfer.");
      await w.run(T0 + 20 * MINUTE);
      expect(w.jams()).toHaveLength(1);
      if (end === "start") w.model(null);
      if (end === "skip") await w.edit(2, "спасибо");
      if (end === "stop")
        await w.store.run("s", () =>
          setProbePause(w.rt, "s", "Transfers", true, { by: "user" }, w.now),
        );
      await w.run(T0 + 70 * MINUTE);
      expect([end, w.jams()[0]?.settled]).toEqual([end, true]);
      expect(w.pushes).toEqual([]);
      expect(w.spawns).toHaveLength(end === "start" ? 1 : 0);
      expect((await w.probe()).stall ?? null).toBeNull();
      const runs = structuredClone(w.runs());
      if (end === "stop") {
        await w.run(w.now + 30 * MINUTE);
        expect(w.runs()).toEqual(runs);
      }
    }
  });

  test("one push for one cause shared by two routines", async () => {
    const w = await world();
    w.model(NO_ACCOUNT);
    await w.say(2, "Record a fictional transfer.");
    while (!(await w.probe()).stall) await w.tick(w.now + MINUTE / 2);
    const p = await w.probe();
    const other = structuredClone(p);
    other.id = "pb_other";
    (await loadProbes(w.rt, "s")).probes.push(other);
    await w.run(T0 + 45 * MINUTE, 5 * MINUTE);
    expect(w.pushes).toHaveLength(1);
  });

  test("the line names the cause and no message text", () => {
    const x = { title: "T", since: "16.12 13:49", cause: "limit", waiting: 10 } as const;
    expect(stallText({ ...x, reminder: false })).toBe(
      "The routine «T» cannot start since 16.12 13:49: the model is at its usage limit. Messages waiting: 10. It is retried automatically; nothing is lost.",
    );
    expect(stallText({ ...x, reminder: true })).toContain("still cannot start since");
  });
});

describe("the count of failures", () => {
  test("the batch that jammed and then failed with a worker is one failure", async () => {
    const w = await world();
    w.model(NO_ACCOUNT);
    await w.say(2, "Record a fictional transfer.");
    await w.run(T0 + 8 * MINUTE);
    w.model(null);
    await w.run(T0 + 40 * MINUTE);
    await w.finish(w.tasks()[0]!, "failed");
    expect(w.routine().failures).toBe(1);
  });

  test("a jam after two failed runs pauses nothing; a run that then fails with a worker does", async () => {
    for (const end of ["done", "failed"] as const) {
      const w = await world();
      w.routine().failures = 2;
      w.model(NO_ACCOUNT);
      await w.say(2, "Record a fictional transfer.");
      await w.run(T0 + 60 * MINUTE, MINUTE);
      expect((await w.probe()).stall?.tries).toBeGreaterThanOrEqual(5);
      expect(w.routine()).toMatchObject({ failures: 3, paused: null });
      expect(w.pushes).toHaveLength(1);
      w.model(null);
      await w.run(w.now + 16 * MINUTE, MINUTE);
      expect(w.spawns).toHaveLength(1);
      await w.finish(w.tasks()[0]!, end);
      expect(w.routine()).toMatchObject(
        end === "done" ? { failures: 0, paused: null } : { failures: 3, paused: "failures" },
      );
    }
  });

  test("a permanent error pauses at once; after a resume the same batch starts", async () => {
    const w = await world();
    w.spawn = { status: 404 };
    await w.say(2, "Record a fictional transfer.");
    await w.run(T0 + 2 * MINUTE);
    expect(w.routine().paused).toBe("failures");
    expect(w.runs()[0]?.neverStarted).toBe(true);
    await w.run(T0 + 40 * MINUTE);
    expect(w.jams()).toEqual([]);
    expect(w.spawns).toHaveLength(1);
    w.spawn = "ok";
    await w.store.run("s", () => changeRoutine(w.rt, "s", { id: w.id, action: "resume" }, w.now));
    await w.run(w.now + 2 * MINUTE);
    expect(w.spawns).toHaveLength(2);
    expect(w.runs()).toHaveLength(1);
    expect(w.runs()[0]?.started).toBe(true);
  });
});

test("a run by hand that cannot start stays an ordinary failed run", async () => {
  const w = await world();
  w.model(NO_ACCOUNT);
  const out = await w.store.run("s", () =>
    fireRoutine(w.rt, "s", w.id, { cause: "manual", scheduledFor: null, now: T0 + MINUTE }),
  );
  expect(out.status).toBe("failed");
  expect(w.runs()[0]?.neverStarted).toBeUndefined();
  expect(w.tasks()).toHaveLength(1);
  expect(w.failedCards()).toBe(1);
  expect(w.routine().failures).toBe(1);
});

// AGT-605 with AGT-569: «not read» is not «not finished».
test("a run whose finished turn cannot be read is not unfinished: its messages wait, nothing repeats", async () => {
  const w = await world();
  await w.say(2, "Record a fictional transfer.");
  await w.run(w.now + 3 * MINUTE);
  expect(w.spawns).toHaveLength(1);
  const t = w.tasks()[0]!;
  const run = () => w.runs().find((r) => r.task === t.ref);
  const report = { type: "agentMessage", id: "m", text: "Recorded.\nSTATUS: done" };
  const rows = [
    { seq: 1, type: "turn/started", data: {} },
    { seq: 2, type: "item/completed", data: { item: report } },
    { seq: 3, type: "turn/completed", data: { status: "completed" } },
  ].map((r) => ({ ...r, scope: { kind: "turn", turnId: "u1" }, createdAt: w.now }));
  let down = true;
  (w.rt.sdk.threads as unknown as Record<string, unknown>).events = {
    list: async (a: { afterSeq?: string; types?: string[]; order?: string }) => {
      if (down && a.order !== "desc") throw Object.assign(new Error("HTTP 413"), { status: 413 });
      const out = rows.filter(
        (r) => r.seq > Number(a.afterSeq ?? 0) && (!a.types || a.types.includes(r.type)),
      );
      return a.order === "desc" ? out.reverse() : out;
    },
  };
  w.threadStatus = "idle";
  const pass = async () => {
    for (let i = 0; i < 10; i++) {
      await sweepRoutines(w.rt, w.now + MINUTE);
      await w.tick(w.now + MINUTE);
    }
    await w.store.run("s", () => w.rt.reconcile("s", false));
  };
  for (let i = 0; i < 6; i++) await pass();
  expect(t.state).toBe("running");
  expect(run()?.status).toBe("running");
  expect(probeRunKeys(w.rt, "s", t)).toHaveLength(1);
  expect([w.spawns.length, w.sends, w.failedCards()]).toEqual([1, 0, 0]);
  down = false;
  await pass();
  expect(run()?.status).toBe("reported");
  // The one send later is the usual wake of the front desk with the run's report.
  expect([w.spawns.length, w.routine().failures]).toEqual([1, 0]);
});
