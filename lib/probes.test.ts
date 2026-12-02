// Probe-gated routines (B-139) on synthetic databases: guard, cursor, clock, poke.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeRuntime, startTurn, testSettings } from "./fakes.ts";
import { newClientKey } from "./ids.ts";
import { tgArchive, waDb } from "./probe-fixtures.ts";
import { markNotRelevant, routable } from "./probeScout.ts";
import {
  cliPoke,
  currentGapMinutes,
  gridDue,
  loadProbes,
  noteWaWrite,
  type ProbeArgs,
  probeIO,
  probeRunCovered,
  probeRunSettled,
  recordTold,
  settleGate,
  sweepProbes,
  wakeGate,
} from "./probes.ts";
import { MINUTE } from "./routine-time.ts";
import {
  addRoutine,
  fireRoutine,
  listRoutines,
  saveRoutine,
  settleRun,
  sweepRoutines,
} from "./routines.ts";
import { parseRoutinesFile } from "./routines-file.ts";
import type { Runtime } from "./runtime.ts";
import type { Task, UserEntry } from "./types.ts";

const HOUR = 60 * MINUTE;
const T0 = Date.parse("2026-11-30T00:00:00Z");
const A = "34600000001@s.whatsapp.net";
const B = "34600000002@s.whatsapp.net";

const caps = (agent = 0, all = 0) => ({
  agent: { used: agent, limit: 96 },
  all: { used: all, limit: 1500 },
});
const at = (ms: number) => new Date(ms).toISOString();

// Runs and tasks stamp the real clock; pin it to the simulated day, so the
// tests do not depend on today's date.
beforeEach(() => {
  setSystemTime(new Date(T0));
});
afterEach(() => {
  setSystemTime();
});

describe("guard", () => {
  const p = (charges: number[], extra = {}) => ({
    charges: charges.map(at),
    wakeGapMinutes: 5,
    wakesPerDay: 48,
    ...extra,
  });
  test("gap of 5 min between probe runs", () => {
    expect(wakeGate(p([T0 - 4 * MINUTE]), T0, caps())).toMatchObject({ ok: false, code: "gap" });
    expect(wakeGate(p([T0 - 5 * MINUTE]), T0, caps())).toEqual({ ok: true });
  });
  test("slow-down from 4 runs in an hour: 10, 20, 40, then 60 min at most", () => {
    const runs = (n: number) => p(Array.from({ length: n }, (_, i) => T0 - (50 - i * 5) * MINUTE));
    expect(currentGapMinutes(runs(3), T0)).toBe(5);
    expect(currentGapMinutes(runs(4), T0)).toBe(10);
    expect(currentGapMinutes(runs(5), T0)).toBe(20);
    expect(currentGapMinutes(runs(6), T0)).toBe(40);
    expect(currentGapMinutes(runs(8), T0)).toBe(60);
    // An hour with no run: back to the base.
    expect(currentGapMinutes(runs(8), T0 + 61 * MINUTE)).toBe(5);
  });
  test("48 a day per routine, 96 per agent, the all-agents ceiling; no quiet hours", () => {
    const day = Array.from({ length: 48 }, (_, i) => T0 - (i + 1) * 25 * MINUTE);
    expect(wakeGate(p(day), T0, caps())).toMatchObject({ ok: false, code: "routine-cap" });
    expect(wakeGate(p(day.slice(1)), T0, caps())).toEqual({ ok: true });
    expect(wakeGate(p([]), T0, caps(96))).toMatchObject({ ok: false, code: "agent-cap" });
    expect(wakeGate(p([]), T0, caps(10, 1500))).toMatchObject({ ok: false, code: "all-cap" });
    // 03:00 at night is like any other hour.
    expect(wakeGate(p([]), Date.parse("2026-11-30T02:00:00Z"), caps())).toEqual({ ok: true });
  });
  test("a fixed grid: 20 s ticks over 24 h at 15 min give 96 checks", () => {
    let last: number | null = T0;
    let n = 0;
    for (let t = T0 + 20_000; t <= T0 + 24 * HOUR; t += 20_000)
      if (gridDue(15, last, t)) {
        n += 1;
        last = t;
      }
    expect(n).toBe(96);
  });
});

// ----- with a runtime --------------------------------------------------------------

async function setup() {
  const spawned: string[] = [];
  const f = await fakeRuntime(
    {
      spawn: async (a: { title: string }) => {
        spawned.push(a.title);
        return { id: `thr_w${spawned.length}` };
      },
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        environmentId: null,
        projectId: "proj_personal",
        status: "active",
      }),
      archive: async () => ({}),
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
  const dir = await mkdtemp(join(tmpdir(), "probe-data-"));
  const wa = await waDb(join(dir, "wa"));
  const tg = await tgArchive(dir);
  f.rt.settings = {
    ...testSettings,
    maxWorkers: 4,
    whatsappMessagesDb: wa.path,
    telegramArchives: `${dir}/tg-archive*/imported/latest.db`,
  };
  f.rt.onRoutineSettled = async (slug, task) => {
    await settleRun(f.rt, slug, task);
    await probeRunSettled(f.rt, slug, task);
  };
  return { ...f, spawned, wa, tg, dir };
}

async function userTurn(rt: Runtime, text = "проверяй чаты покупателей каждые 15 минут") {
  const e = (await rt.store.append("s", {
    kind: "user",
    text,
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
  startTurn(rt.store.require("s").agent.frontDesk, e.id);
}

const routine = (probe: ProbeArgs) => ({
  title: "Покупатели",
  label: "проверка чатов покупателей каждые 15 минут",
  when: { type: "hook" as const },
  brief: "Read new buyer messages and draft replies.",
  probe,
});

async function saveWatcher(rt: Runtime, probe: ProbeArgs, now: number) {
  await userTurn(rt);
  const out = await saveRoutine(rt, "s", routine(probe), now);
  if (!("id" in out)) throw new Error(`expected a save: ${JSON.stringify(out)}`);
  return out;
}

const probeOf = async (rt: Runtime) => {
  const p = (await loadProbes(rt, "s")).probes[0];
  if (!p) throw new Error("no probe");
  return p;
};
const routineTasks = (rt: Runtime) => rt.store.require("s").tasks.tasks.filter((t) => t.routine);
const finish = async (rt: Runtime, t: Task, state: Task["state"] = "done") => {
  t.state = state;
  t.result = {
    text: state === "failed" ? "boom" : "drafted",
    files: [],
  } as unknown as Task["result"];
  await rt.onRoutineSettled?.("s", t);
};

describe("save", () => {
  test("a probe routine saves at once: no confirmation, an echo with the chat names", async () => {
    const { rt, wa } = await setup();
    wa.add("m1", A, T0 - HOUR);
    const out = await saveWatcher(
      rt,
      { sources: [{ kind: "wa-db", jids: [A, B] }], everyMinutes: 15 },
      T0,
    );
    expect(out.state).toBe("on");
    expect(out.probe).toContain("Buyer One");
    expect(out.probe).toContain("every 15 min without a model");
    const p = await probeOf(rt);
    // Existing history is behind the cursor: saving wakes nothing.
    expect(p.cursor[`wa:${A}`]).toBe("1");
    expect(listRoutines(rt, "s", T0)).toContain("Probe: WhatsApp 2 chats every 15 min");
  });
  test("a buyers' watch: a 3-hour heartbeat cron plus a probe saves on, no confirmation", async () => {
    const { rt } = await setup();
    await userTurn(rt);
    const out = await saveRoutine(
      rt,
      "s",
      {
        ...routine({ sources: [{ kind: "wa-db", jids: [A] }], everyMinutes: 5 }),
        when: { type: "cron", cron: "0 9-21/3 * * *", timezone: "Europe/Madrid" },
      },
      T0,
    );
    expect(out).toMatchObject({ state: "on" });
    expect("needsConfirmation" in out).toBe(false);
  });
  test("a probe from the command line is refused, not dropped", async () => {
    const { rt } = await setup();
    await expect(
      addRoutine(rt, "s", routine({ sources: [{ kind: "wa-db", jids: [A] }] })),
    ).rejects.toThrow(/command line/);
    expect(rt.store.require("s").routines.routines).toHaveLength(0);
  });
  test("refused: the key store, a path outside the settings, a bad id", async () => {
    const { rt, wa, dir } = await setup();
    await userTurn(rt);
    const bad = [
      { kind: "wa-db", path: wa.path.replace("messages.db", "whatsapp.db"), jids: [A] },
      { kind: "tg-archive", path: join(dir, "elsewhere/imported/latest.db"), chatIds: [1] },
      { kind: "wa-db", jids: ["1' OR '1'='1"] },
    ];
    for (const s of bad)
      await expect(saveRoutine(rt, "s", routine({ sources: [s] }), T0)).rejects.toThrow();
    expect(rt.store.require("s").routines.routines).toHaveLength(0);
  });
});

describe("clock", () => {
  test("24 h at 15 min: 96 checks, no run without a new message, one run per burst", async () => {
    const { rt, wa, spawned } = await setup();
    await saveWatcher(rt, { sources: [{ kind: "wa-db", jids: [A] }], everyMinutes: 15 }, T0);
    let reads = 0;
    const real = probeIO.sql;
    probeIO.sql = (path, sql) => {
      reads += 1;
      return real(path, sql);
    };
    try {
      for (let t = T0 + 20_000; t <= T0 + 24 * HOUR; t += 20_000) {
        if (t === T0 + 10 * HOUR) {
          wa.add("b1", A, t - 30_000);
          wa.add("b2", A, t - 20_000);
        }
        await sweepRoutines(rt, t);
        await sweepProbes(rt, t);
        // The run finishes 6 min after it started.
        for (const task of routineTasks(rt))
          if (
            (task.state === "running" || task.state === "starting") &&
            t - Date.parse(task.createdAt) >= 0
          )
            if (t >= T0 + 10 * HOUR + 6 * MINUTE) await finish(rt, task);
      }
    } finally {
      probeIO.sql = real;
    }
    expect(reads).toBeGreaterThanOrEqual(96);
    expect(spawned).toHaveLength(1);
    const p = await probeOf(rt);
    expect(p.cursor[`wa:${A}`]).toBe("2");
    expect(p.pending).toBeNull();
    expect(p.charges).toHaveLength(1);
    // Probe runs stay outside the clock budget of routines.json.
    expect(rt.store.require("s").routines.charges).toHaveLength(0);
    expect(rt.store.require("s").routines.runs.at(-1)?.cause).toBe("probe");
  });
});

describe("cursor", () => {
  async function fired() {
    const f = await setup();
    await saveWatcher(f.rt, { sources: [{ kind: "wa-db", jids: [A] }], everyMinutes: 5 }, T0);
    f.wa.add("n1", A, T0 + MINUTE);
    await sweepProbes(f.rt, T0 + 5 * MINUTE);
    expect(f.spawned).toHaveLength(1);
    const task = routineTasks(f.rt)[0] as Task;
    return { ...f, task };
  }
  test("a failed run leaves the cursor; the next run after the gap covers the same messages", async () => {
    const { rt, task, spawned } = await fired();
    await finish(rt, task, "failed");
    const p = await probeOf(rt);
    expect(p.cursor[`wa:${A}`]).toBe("0");
    expect(p.pending).toBeNull();
    expect(p.dirty).toBe(true);
    await sweepProbes(rt, T0 + 7 * MINUTE); // inside the 5-min gap
    expect(spawned).toHaveLength(1);
    await sweepProbes(rt, T0 + 10 * MINUTE);
    expect(spawned).toHaveLength(2);
    expect((await probeOf(rt)).pending?.cursorAfter[`wa:${A}`]).toBe("1");
  });
  test("a run ending with a question advances the cursor and does not hold the next probe run", async () => {
    const { rt, task, wa, spawned } = await fired();
    task.state = "needs_you";
    task.needsYou = {
      type: "question",
      text: "Reply to the buyer?",
      interactionId: null,
      since: at(T0 + 6 * MINUTE),
    };
    await sweepRoutines(rt, T0 + 7 * MINUTE);
    await sweepProbes(rt, T0 + 7 * MINUTE);
    const p = await probeOf(rt);
    expect(p.cursor[`wa:${A}`]).toBe("1");
    expect(p.pending).toBeNull();
    wa.add("n2", A, T0 + 8 * MINUTE);
    await sweepProbes(rt, T0 + 10 * MINUTE);
    expect(spawned).toHaveLength(2);
  });
  test("a busy routine holds the wake; the next run starts after the live one settles", async () => {
    const f = await setup();
    const saved = await saveWatcher(
      f.rt,
      { sources: [{ kind: "wa-db", jids: [A] }], everyMinutes: 5 },
      T0,
    );
    // A run of the same routine from elsewhere is live.
    await fireRoutine(f.rt, "s", saved.id, {
      cause: "manual",
      scheduledFor: null,
      now: T0 + MINUTE,
    });
    f.wa.add("n1", A, T0 + 2 * MINUTE);
    await sweepProbes(f.rt, T0 + 5 * MINUTE);
    expect(f.spawned).toHaveLength(1);
    expect((await probeOf(f.rt)).dirty).toBe(true);
    await finish(f.rt, routineTasks(f.rt)[0] as Task);
    await sweepProbes(f.rt, T0 + 6 * MINUTE + 10_000);
    expect(f.spawned).toHaveLength(2);
  });
  test("a probe skip writes no skipped run row", async () => {
    const { rt, wa } = await fired();
    wa.add("n2", A, T0 + 6 * MINUTE);
    for (let t = T0 + 6 * MINUTE; t < T0 + 30 * MINUTE; t += 20_000) await sweepProbes(rt, t);
    expect(rt.store.require("s").routines.runs.filter((r) => r.status === "skipped")).toHaveLength(
      0,
    );
  });
  test("Telegram: a message the run read ahead through MCP does not wake a second run", async () => {
    const f = await setup();
    f.tg.add(100, 1, T0 - HOUR);
    await f.tg.touch(T0);
    await saveWatcher(
      f.rt,
      { sources: [{ kind: "tg-archive", path: f.tg.path, chatIds: [100] }] },
      T0,
    );
    f.tg.add(100, 2, T0 + MINUTE);
    await f.tg.touch(T0 + 4 * MINUTE);
    await sweepProbes(f.rt, T0 + 5 * MINUTE);
    expect(f.spawned).toHaveLength(1);
    await finish(f.rt, routineTasks(f.rt)[0] as Task);
    // The next snapshot brings a message from 2 min before the run: the run read it via MCP.
    f.tg.add(100, 3, T0 + 3 * MINUTE);
    await f.tg.touch(T0 + 14 * MINUTE);
    await sweepProbes(f.rt, T0 + 15 * MINUTE);
    expect(f.spawned).toHaveLength(1);
    expect((await probeOf(f.rt)).cursor[`tg:${f.tg.path}:100`]).toBe("3");
    // A message after the run wakes the next one.
    f.tg.add(100, 4, T0 + 16 * MINUTE);
    await sweepProbes(f.rt, T0 + 20 * MINUTE);
    expect(f.spawned).toHaveLength(2);
  });
});

describe("files", () => {
  test("charges are counted from disk after a reload", async () => {
    const { rt, store } = await setupFired();
    await store.loadAll(); // new records: the probes cache is read again from probes.json
    const p = await probeOf(rt);
    expect(p.charges).toHaveLength(1);
    expect(wakeGate(p, T0 + 6 * MINUTE, caps(1))).toMatchObject({ ok: false, code: "gap" });
  });
  test("routines.json is schema 2 only while it holds a probe run, and reads back", async () => {
    const { rt, root } = await setupFired();
    const text = await readFile(join(root, "s", "routines.json"), "utf8");
    expect(JSON.parse(text).schema).toBe(2);
    expect(parseRoutinesFile(text)?.runs.at(-1)?.cause).toBe("probe");
    expect(rt.store.require("s").routines.schema).toBe(2);
  });
  test("a broken probes.json is put aside; routines keep working", async () => {
    const { rt, root, store } = await setupFired();
    await writeFile(join(root, "s", "probes.json"), "{ not json");
    await store.loadAll();
    expect((await loadProbes(rt, "s")).probes).toHaveLength(0);
    expect((await readdir(join(root, "s"))).some((n) => n.startsWith("probes.json.broken-"))).toBe(
      true,
    );
    expect(rt.store.require("s").routines.routines).toHaveLength(1);
    await sweepProbes(rt, T0 + HOUR);
  });
});

async function setupFired() {
  const f = await setup();
  await saveWatcher(f.rt, { sources: [{ kind: "wa-db", jids: [A] }] }, T0);
  f.wa.add("n1", A, T0 + MINUTE);
  await sweepProbes(f.rt, T0 + 5 * MINUTE);
  expect(f.spawned).toHaveLength(1);
  return f;
}

describe("poke", () => {
  test("a poke starts the run through the guard; refused from plugin threads; muted over 30 an hour", async () => {
    const f = await setup();
    await saveWatcher(f.rt, { sources: [{ kind: "wa-db", jids: [A] }] }, T0);
    await expect(
      cliPoke(f.rt, "s", { routine: "Покупатели", callerThreadId: "thr_fd" }, T0 + MINUTE),
    ).rejects.toThrow(/own threads/);
    const out = await cliPoke(f.rt, "s", { routine: "Покупатели", key: "gmail:new" }, T0 + MINUTE);
    expect(out.status).toBe("fired");
    expect(f.spawned).toHaveLength(1);
    expect(routineTasks(f.rt)[0]?.brief).toContain("gmail:new");
    let last = out.status as string;
    for (let i = 0; i < 31; i++)
      last = (await cliPoke(f.rt, "s", { routine: "Покупатели" }, T0 + 2 * MINUTE)).status;
    expect(last).toBe("muted");
  });
});

// ----- Gmail, the batch, the WhatsApp write wake (Architect's additions) -----------------

describe("additions", () => {
  type Reply = { exit?: number; json: unknown };
  function gws(by: Record<string, Reply[]>) {
    return async (args: string[]) => {
      const method = args.slice(0, args.indexOf("--params")).join(" ");
      const one = by[method]?.shift();
      if (!one) throw new Error(`unexpected ${method}`);
      return { exit: one.exit ?? 0, json: one.json };
    };
  }
  const PROFILE = "gmail users getProfile";
  const HIST = "gmail users history list";
  const LIST = "gmail users messages list";
  const gmail = { kind: "gmail", from: ["buyer@example.org"], terms: ["Acme"] };

  test("Gmail not logged in: one notice naming gws auth login; WhatsApp still wakes the run with its batch", async () => {
    const { rt, wa, spawned } = await setup();
    const real = probeIO.gws;
    probeIO.gws = gws({
      [PROFILE]: [{ json: { historyId: "100" } }],
      [HIST]: [{ exit: 1, json: { error: { code: 401, reason: "authError" } } }],
    });
    try {
      await saveWatcher(
        rt,
        { sources: [{ kind: "wa-db", jids: [A] }, gmail], everyMinutes: 5 },
        T0,
      );
      wa.add("n1", A, T0 + MINUTE);
      await sweepProbes(rt, T0 + 5 * MINUTE);
    } finally {
      probeIO.gws = real;
    }
    expect(spawned).toHaveLength(1);
    const p = await probeOf(rt);
    expect(p.state).toBe("failing");
    expect(p.note).toContain("Gmail");
    const notices = rt.store.require("s").chat.filter((e) => e.kind === "notice");
    expect(notices.some((e) => "text" in e && String(e.text).includes("gws auth login"))).toBe(
      true,
    );
    const brief = String(routineTasks(rt)[0]?.brief ?? "");
    expect(brief).toContain("row after 0 up to 1");
    expect(brief).toContain("anything newer comes in the next run");
  });

  test("new mail from a watched sender: the run gets the message ids; the seen ring takes them at settle", async () => {
    const { rt, spawned } = await setup();
    const real = probeIO.gws;
    probeIO.gws = gws({
      [PROFILE]: [{ json: { historyId: "100" } }],
      [HIST]: [
        {
          json: {
            history: [
              { id: "101", messagesAdded: [{ message: { id: "abcdef01", labelIds: ["INBOX"] } }] },
            ],
            historyId: "105",
          },
        },
      ],
      [LIST]: [{ json: { messages: [{ id: "abcdef01" }] } }],
    });
    try {
      await saveWatcher(rt, { sources: [gmail], everyMinutes: 2 }, T0);
      await sweepProbes(rt, T0 + 2 * MINUTE);
    } finally {
      probeIO.gws = real;
    }
    expect(spawned).toHaveLength(1);
    const brief = String(routineTasks(rt)[0]?.brief ?? "");
    expect(brief).toContain("ids: abcdef01");
    expect(brief).toContain("history 100 up to 105");
    await finish(rt, routineTasks(rt)[0] as Task);
    const p = await probeOf(rt);
    expect(p.cursor["gmail:me"]).toBe("105");
    expect(p.seen).toContain("gmail|abcdef01");
  });

  test("a write to the WhatsApp store makes the probe due before its grid; at most one read a minute", async () => {
    const { rt, wa } = await setup();
    await saveWatcher(rt, { sources: [{ kind: "wa-db", jids: [A] }], everyMinutes: 15 }, T0);
    let reads = 0;
    const real = probeIO.sql;
    probeIO.sql = (path, sql) => {
      reads += 1;
      return real(path, sql);
    };
    try {
      await sweepProbes(rt, T0 + 2 * MINUTE); // inside the grid step: not due
      expect(reads).toBe(0);
      noteWaWrite(wa.path, T0 + 2 * MINUTE);
      await sweepProbes(rt, T0 + 2 * MINUTE + 20_000);
      expect(reads).toBeGreaterThan(0);
      const after = reads;
      noteWaWrite(wa.path, T0 + 2 * MINUTE + 30_000);
      await sweepProbes(rt, T0 + 2 * MINUTE + 40_000); // under a minute since the last read
      expect(reads).toBe(after);
    } finally {
      probeIO.sql = real;
    }
  });
});

// B-191 (AGT-168, Architect's variant D): one incoming message, one card.
describe("told ledger", () => {
  test("a message other work already told starts no run, lands in seen, and the cursor moves on", async () => {
    const { rt, wa, spawned } = await setup();
    await saveWatcher(rt, { sources: [{ kind: "wa-db", jids: [A] }], everyMinutes: 5 }, T0);
    wa.add("m1", A, T0 + MINUTE);
    await recordTold(rt, "s", [`${A}|m1`, "999@s.whatsapp.net|x"], "t_task01", T0 + 2 * MINUTE);
    const told = (await probeOf(rt)).told ?? [];
    expect(told.map((t) => t.k)).toEqual([`${A}|m1`]); // a chat the probe does not watch is dropped
    await sweepProbes(rt, T0 + 5 * MINUTE);
    expect(spawned).toHaveLength(0);
    const p = await probeOf(rt);
    expect(p.seen).toContain(`${A}|m1`);
    expect(p.cursor[`wa:${A}`]).toBe("1");
  });

  test("a partial batch fires only the untold ids; a live run whose ids were then told goes quiet", async () => {
    const { rt, wa, spawned } = await setup();
    await saveWatcher(rt, { sources: [{ kind: "wa-db", jids: [A, B] }], everyMinutes: 5 }, T0);
    wa.add("a1", A, T0 + MINUTE);
    wa.add("b1", B, T0 + MINUTE);
    await recordTold(rt, "s", [`${A}|a1`], "t_task01", T0 + 2 * MINUTE);
    await sweepProbes(rt, T0 + 5 * MINUTE);
    expect(spawned).toHaveLength(1);
    const p = await probeOf(rt);
    expect(p.pending?.keys).toEqual([`${B}|b1`]);
    const run = routineTasks(rt)[0] as Task;
    expect(probeRunCovered(rt, "s", run)).toBe(false);
    await recordTold(rt, "s", [`${B}|b1`], "t_task02", T0 + 6 * MINUTE);
    expect(probeRunCovered(rt, "s", run)).toBe(true);
    // Kept on the task: a replay after the run settled stays quiet.
    expect(run.routine?.covered).toBe(true);
  });

  test("the run's own keys do not cover it; the ledger keeps 600 and parses old files", async () => {
    const { rt, wa } = await setup();
    await saveWatcher(rt, { sources: [{ kind: "wa-db", jids: [A] }], everyMinutes: 5 }, T0);
    wa.add("c1", A, T0 + MINUTE);
    await sweepProbes(rt, T0 + 5 * MINUTE);
    const run = routineTasks(rt)[0] as Task;
    await recordTold(rt, "s", [`${A}|c1`], `run:${run.routine?.run}`, T0 + 6 * MINUTE);
    expect(probeRunCovered(rt, "s", run)).toBe(false);
    const many = Array.from({ length: 700 }, (_, i) => `${A}|z${i}`);
    await recordTold(rt, "s", many, "t_big", T0 + 7 * MINUTE);
    expect((await probeOf(rt)).told?.length).toBe(600);
    const { parseProbesFile } = await import("./probes.ts");
    const old = JSON.parse(JSON.stringify({ schema: 1, probes: [await probeOf(rt)] }));
    delete old.probes[0].told;
    expect(parseProbesFile(JSON.stringify(old))?.probes[0]?.told).toBeUndefined();
  });
});

// ----- B-182: settle window, owner-active defer, task hint, quiet acknowledgements -----

describe("B-182 settle", () => {
  const P = {};
  const k = `wa:${A}`;
  test("fires only after 120 s of quiet, or 30 min after the oldest waiting message", () => {
    const fresh = [
      { key: k, at: T0 },
      { key: k, at: T0 + 60_000 },
    ];
    expect(settleGate(P, fresh, {}, T0 + 100_000)).toMatchObject({
      ok: false,
      code: "settle",
      until: T0 + 180_000,
    });
    expect(settleGate(P, fresh, {}, T0 + 180_000)).toEqual({ ok: true });
    // Messages that keep coming: the 30-minute bound still fires.
    const steady = Array.from({ length: 16 }, (_, i) => ({ key: k, at: T0 + i * 2 * MINUTE }));
    expect(settleGate(P, steady, {}, T0 + 29 * MINUTE)).toMatchObject({
      ok: false,
      code: "settle",
      until: T0 + 30 * MINUTE,
    });
    expect(settleGate(P, steady, {}, T0 + 30 * MINUTE)).toEqual({ ok: true });
  });
  test("a newer outgoing row defers; 30 min still fires; undated (Gmail) never holds", () => {
    const fresh = [{ key: k, at: T0 }];
    const out = { [k]: T0 + 5 * MINUTE };
    expect(settleGate(P, fresh, out, T0 + 6 * MINUTE)).toMatchObject({
      ok: false,
      code: "owner",
      until: T0 + 15 * MINUTE,
    });
    expect(settleGate(P, fresh, out, T0 + 15 * MINUTE)).toEqual({ ok: true });
    // The user kept writing: the bound wins.
    expect(settleGate(P, fresh, { [k]: T0 + 29 * MINUTE }, T0 + 30 * MINUTE)).toEqual({ ok: true });
    // An outgoing row older than the incoming one is not a defer.
    expect(
      settleGate(P, [{ key: k, at: T0 + 2 * MINUTE }], { [k]: T0 + MINUTE }, T0 + 5 * MINUTE),
    ).toEqual({ ok: true });
    expect(settleGate(P, [{ key: "gmail:me" }], {}, T0)).toEqual({ ok: true });
    // A row dated ahead of now (clock skew) never holds a run.
    expect(settleGate(P, [{ key: k, at: T0 + 2 * HOUR }], {}, T0)).toEqual({ ok: true });
  });
});

describe("B-182 runs", () => {
  async function burst(outEvery: number | null) {
    const f = await setup();
    await saveWatcher(f.rt, { sources: [{ kind: "wa-db", jids: [A] }], everyMinutes: 1 }, T0);
    let n = 0;
    for (let t = T0 + 20_000; t <= T0 + 62 * MINUTE; t += 20_000) {
      // 30 incoming rows, 2 min apart, over 60 min.
      if ((t - T0) % (2 * MINUTE) === 0 && n < 30) {
        n += 1;
        f.wa.add(`in${n}`, A, t - 1000);
        if (outEvery && n % outEvery === 0) f.wa.add(`out${n}`, A, t - 500, 1);
      }
      await sweepRoutines(f.rt, t);
      await sweepProbes(f.rt, t);
      for (const task of routineTasks(f.rt))
        if (
          (task.state === "running" || task.state === "starting") &&
          t - Date.parse(task.createdAt) >= 3 * MINUTE
        )
          await finish(f.rt, task);
    }
    return f;
  }
  test("30 incoming rows 2 min apart over 60 min, no outgoing: at most 3 runs", async () => {
    const { spawned, rt } = await burst(null);
    expect(spawned.length).toBeGreaterThan(0);
    expect(spawned.length).toBeLessThanOrEqual(3);
    // No message text in probes.json.
    const p = await probeOf(rt);
    expect(p.counters.defers ?? 0).toBeGreaterThan(0);
    const files = (await readdir(rt.store.dir("s"))).filter((x) => x.startsWith("probes"));
    expect(files).toContain("probes.json");
    for (const name of files)
      expect(await readFile(join(rt.store.dir("s"), name), "utf8")).not.toContain("synthetic");
  });
  test("the same with an outgoing row after every 3 incoming: at most 2 runs", async () => {
    const { spawned } = await burst(3);
    expect(spawned.length).toBeLessThanOrEqual(2);
  });
  test("a defer keeps the cursor and loses no row; the run covers them all", async () => {
    const f = await setup();
    await saveWatcher(f.rt, { sources: [{ kind: "wa-db", jids: [A] }], everyMinutes: 1 }, T0);
    f.wa.add("x1", A, T0 + MINUTE);
    f.wa.add("x2", A, T0 + MINUTE + 30_000);
    await sweepProbes(f.rt, T0 + 2 * MINUTE);
    expect(f.spawned).toHaveLength(0);
    const held = await probeOf(f.rt);
    expect(held.cursor[`wa:${A}`]).toBe("0");
    expect(held.dirty).toBe(true);
    // Read back from disk, as after a restart: the same rows wait.
    const disk = JSON.parse(await readFile(join(f.rt.store.dir("s"), "probes.json"), "utf8"));
    expect(disk.probes[0].cursor[`wa:${A}`]).toBe("0");
    await sweepProbes(f.rt, T0 + 4 * MINUTE);
    expect(f.spawned).toHaveLength(1);
    expect((await probeOf(f.rt)).pending?.keys).toHaveLength(2);
  });
  test("the payload lists the user's own work of the last 15 min and the quiet rule; no text", async () => {
    const f = await setup();
    await saveWatcher(f.rt, { sources: [{ kind: "wa-db", jids: [A] }], everyMinutes: 1 }, T0);
    f.rt.store.require("s").tasks.tasks.push({
      ref: "t_user01",
      title: "Reply to the buyer about the sofa",
      state: "running",
      turn: "c_000001",
      createdAt: at(T0 + 3 * MINUTE),
      finishedAt: null,
    } as unknown as Task);
    f.wa.add("y1", A, T0 + MINUTE);
    await sweepProbes(f.rt, T0 + 5 * MINUTE);
    const run = routineTasks(f.rt)[0] as Task;
    expect(run.brief).toContain("«Reply to the buyer about the sofa»");
    expect(run.brief).toContain("end with `STATUS: nothing`");
    expect(run.brief).toContain("acknowledgement, thanks, a greeting or an emoji");
    expect(run.brief).not.toContain("synthetic");
  });
});

test("B-183: a probe check and a probe run land in metrics.jsonl with codes only", async () => {
  const f = await setup();
  await saveWatcher(f.rt, { sources: [{ kind: "wa-db", jids: [A] }], everyMinutes: 1 }, T0);
  f.wa.add("z1", A, T0 + MINUTE);
  await sweepProbes(f.rt, T0 + 2 * MINUTE); // held: settle
  await sweepProbes(f.rt, T0 + 4 * MINUTE); // fired
  const run = routineTasks(f.rt)[0] as Task;
  await finish(f.rt, run);
  // rt.metric appends without awaiting: let the writes land.
  for (let i = 0; i < 50; i++) {
    const t = await readFile(join(f.rt.store.root, "metrics.jsonl"), "utf8").catch(() => "");
    if (t.includes('"probe-run"')) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const lines = (await readFile(join(f.rt.store.root, "metrics.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((l) => String(l.kind).startsWith("probe-"));
  expect(lines.map((l) => [l.kind, l.outcome, l.wait ?? null])).toEqual(
    expect.arrayContaining([
      ["probe-check", "held", "settle"],
      ["probe-check", "fired", null],
      ["probe-run", "reported", null],
    ]),
  );
  const runLine = lines.find((l) => l.kind === "probe-run");
  expect(runLine).toMatchObject({ cause: "clock", desk: run.wake });
  expect(JSON.stringify(lines)).not.toContain("synthetic");
});

// AGT-27: the scout between a probe's find and its run. Synthetic texts only.
describe("AGT-27 scout", () => {
  const LINE = /^- id (\S+) · chat «[^»]*» · from .*? · \S+: (.*)$/;
  /** A fake scout: «спасибо» is noise, the rest matters; a repeat («ещё») continues the newest listed work. */
  function fakeScout(rt: Runtime, calls: string[], outage = false) {
    rt.scout = async (_rt, prompt) => {
      calls.push(prompt);
      if (outage) return { outage: "timeout", model: "fake", ms: 1 };
      const works = [...prompt.matchAll(/^- (t_\w+) \(agent s,/gm)].map((m) => m[1]);
      const out = prompt
        .split("\n")
        .map((l) => LINE.exec(l))
        .filter((m): m is RegExpExecArray => !!m)
        .map((m) => ({
          id: m[1],
          relevant: !/спасибо/i.test(m[2] ?? ""),
          agent: null,
          work: /ещё/i.test(m[2] ?? "") ? (works[0] ?? null) : null,
        }));
      return { text: JSON.stringify(out), model: "fake", ms: 1 };
    };
  }
  async function scoutSetup(mode: "on" | "shadow", route = false) {
    const f = await setup();
    f.rt.settings = { ...f.rt.settings, scoutMode: mode, scoutRoute: route };
    const sent: string[] = [];
    (
      f.rt.sdk.threads as unknown as {
        send: (a: { input: Array<{ text: string }> }) => Promise<unknown>;
      }
    ).send = async (a) => {
      sent.push(a.input[0]?.text ?? "");
      return { queuedMessageId: null };
    };
    f.tg.add(100, 1, T0 - HOUR);
    await f.tg.touch(T0);
    await saveWatcher(
      f.rt,
      { sources: [{ kind: "tg-archive", path: f.tg.path, chatIds: [100] }] },
      T0,
    );
    return { ...f, sent };
  }

  test("on: an irrelevant message starts no run; a relevant one does; no text is stored", async () => {
    const f = await scoutSetup("on");
    const calls: string[] = [];
    fakeScout(f.rt, calls);
    f.tg.add(100, 2, T0 + MINUTE, 0, "Спасибо!");
    await f.tg.touch(T0 + 4 * MINUTE);
    await sweepProbes(f.rt, T0 + 5 * MINUTE);
    expect(calls).toHaveLength(1);
    expect(f.spawned).toHaveLength(0);
    expect((await probeOf(f.rt)).cursor[`tg:${f.tg.path}:100`]).toBe("2");
    f.tg.add(100, 3, T0 + 10 * MINUTE, 0, "Пришлите счёт на оплату визы, пожалуйста");
    await f.tg.touch(T0 + 14 * MINUTE);
    await sweepProbes(f.rt, T0 + 15 * MINUTE);
    expect(f.spawned).toHaveLength(1);
    const p = await probeOf(f.rt);
    expect(p.scouted?.map((m) => [m.k, m.v])).toEqual([
      ["100|2", "no"],
      ["100|3", "yes"],
    ]);
    const disk = await readFile(join(f.rt.store.dir("s"), "probes.json"), "utf8");
    expect(disk).not.toContain("Спасибо");
    expect(disk).not.toContain("оплату");
  });

  test("on with routing: a repeat about the same work goes to that work, no second run", async () => {
    const f = await scoutSetup("on", true);
    fakeScout(f.rt, []);
    f.tg.add(100, 2, T0 + MINUTE, 0, "Пришлите счёт на оплату визы");
    await f.tg.touch(T0 + 4 * MINUTE);
    await sweepProbes(f.rt, T0 + 5 * MINUTE);
    expect(f.spawned).toHaveLength(1);
    const run = routineTasks(f.rt)[0] as Task;
    await finish(f.rt, run);
    run.finishedAt = at(T0 + 8 * MINUTE);
    f.tg.add(100, 3, T0 + 12 * MINUTE, 0, "И ещё про оплату визы: сумма та же?");
    await f.tg.touch(T0 + 16 * MINUTE);
    await sweepProbes(f.rt, T0 + 20 * MINUTE);
    expect(f.spawned).toHaveLength(1);
    expect(routineTasks(f.rt)).toHaveLength(1);
    expect(f.sent.at(-1)).toContain("message 100|3");
    expect(f.sent.at(-1)).not.toContain("сумма");
    expect(run.authorised).toEqual([]);
    expect(run.fromRoutine).toBe(true);
    // Dedup and «Not relevant» together: the routed message is linked to that work.
    expect(run.scoutRouted).toBe(true);
    expect((await probeOf(f.rt)).scouted?.find((m) => m.k === "100|3")?.r).toBe(run.ref);
    const n = await f.rt.store.run("s", () => markNotRelevant(f.rt, "s", run.ref, probeIO.sql));
    expect(n).toBe(2);
  });

  test("Not relevant on a probe run's card: its messages turn «no», the scout sees an example; no text in probes.json", async () => {
    const f = await scoutSetup("on");
    const calls: string[] = [];
    fakeScout(f.rt, calls);
    f.tg.add(100, 2, T0 + MINUTE, 0, "Скидка 50% на диваны только сегодня");
    await f.tg.touch(T0 + 4 * MINUTE);
    await sweepProbes(f.rt, T0 + 5 * MINUTE);
    expect(f.spawned).toHaveLength(1);
    const run = routineTasks(f.rt)[0] as Task;
    expect(run.routine?.probe).toBe(true);
    const n = await f.rt.store.run("s", () => markNotRelevant(f.rt, "s", run.ref, probeIO.sql));
    expect(n).toBe(1);
    expect((await probeOf(f.rt)).scouted?.find((m) => m.k === "100|2")).toMatchObject({
      v: "no",
      u: true,
    });
    const disk = await readFile(join(f.rt.store.dir("s"), "probes.json"), "utf8");
    expect(disk).not.toContain("Скидка");
    await finish(f.rt, run);
    f.tg.add(100, 3, T0 + 20 * MINUTE, 0, "Скидка 40% на кресла");
    await f.tg.touch(T0 + 24 * MINUTE);
    await sweepProbes(f.rt, T0 + 25 * MINUTE);
    expect(calls.at(-1)).toContain("marked messages like these not relevant");
    expect(calls.at(-1)).toContain("Скидка 50% на диваны только сегодня");
  });

  test("Security 0.4.2: one scout call per chat; work the user started is never a route target", async () => {
    const f = await setup();
    f.rt.settings = { ...f.rt.settings, scoutMode: "on", scoutRoute: true };
    f.tg.add(100, 1, T0 - HOUR);
    f.tg.add(200, 1, T0 - HOUR);
    await f.tg.touch(T0);
    await saveWatcher(
      f.rt,
      { sources: [{ kind: "tg-archive", path: f.tg.path, chatIds: [100, 200] }] },
      T0,
    );
    const calls: string[] = [];
    fakeScout(f.rt, calls);
    f.tg.add(100, 2, T0 + MINUTE, 0, "Спасибо!");
    f.tg.add(200, 2, T0 + MINUTE, 0, "Спасибо!");
    await f.tg.touch(T0 + 4 * MINUTE);
    await sweepProbes(f.rt, T0 + 5 * MINUTE);
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => (c.match(/^- id /gm) ?? []).length === 1)).toBe(true);
    const user = {
      ref: "t_user01",
      routine: undefined,
      threadId: "thr_u",
      where: { mode: "scratch" },
      state: "done",
    } as unknown as Task;
    expect(routable(user)).toBe(false);
    expect(routable({ ...user, routine: { id: "r" } } as unknown as Task)).toBe(true);
  });

  test("Security 0.4.2: a routine paused while the scout reads starts and routes nothing", async () => {
    const f = await scoutSetup("on", true);
    const calls: string[] = [];
    fakeScout(f.rt, calls);
    const inner = f.rt.scout;
    f.rt.scout = async (rt, prompt) => {
      const r = rt.store.require("s").routines.routines[0];
      if (r) r.paused = { at: at(T0), by: "user" } as unknown as typeof r.paused;
      return inner(rt, prompt);
    };
    f.tg.add(100, 2, T0 + MINUTE, 0, "Пришлите счёт");
    await f.tg.touch(T0 + 4 * MINUTE);
    const out = await sweepProbes(f.rt, T0 + 5 * MINUTE);
    void out;
    expect(calls).toHaveLength(1);
    expect(f.spawned).toHaveLength(0);
    expect(f.sent).toHaveLength(0);
  });

  test("Security 0.4.2 re-check: an agent deleted while the scout reads starts nothing", async () => {
    const f = await scoutSetup("on");
    const calls: string[] = [];
    fakeScout(f.rt, calls);
    const inner = f.rt.scout;
    let gone: unknown = null;
    f.rt.scout = async (rt, prompt) => {
      const recs = (rt.store as unknown as { records: Map<string, unknown> }).records;
      gone = recs.get("s");
      recs.delete("s");
      return inner(rt, prompt);
    };
    f.tg.add(100, 2, T0 + MINUTE, 0, "Пришлите счёт");
    await f.tg.touch(T0 + 4 * MINUTE);
    await sweepProbes(f.rt, T0 + 5 * MINUTE);
    (f.rt.store as unknown as { records: Map<string, unknown> }).records.set("s", gone);
    expect(calls).toHaveLength(1);
    expect(f.spawned).toHaveLength(0);
    expect(f.sent).toHaveLength(0);
  });

  test("Security 0.4.2: deleted while the first of two chats is read, the second is not read and nothing crashes", async () => {
    const f = await setup();
    f.rt.settings = { ...f.rt.settings, scoutMode: "on" };
    f.tg.add(100, 1, T0 - HOUR);
    f.tg.add(200, 1, T0 - HOUR);
    await f.tg.touch(T0);
    await saveWatcher(
      f.rt,
      { sources: [{ kind: "tg-archive", path: f.tg.path, chatIds: [100, 200] }] },
      T0,
    );
    const calls: string[] = [];
    fakeScout(f.rt, calls);
    const inner = f.rt.scout;
    let gone: unknown = null;
    f.rt.scout = async (rt, prompt) => {
      const recs = (rt.store as unknown as { records: Map<string, unknown> }).records;
      gone ??= recs.get("s");
      recs.delete("s");
      return inner(rt, prompt);
    };
    f.tg.add(100, 2, T0 + MINUTE, 0, "Пришлите счёт");
    f.tg.add(200, 2, T0 + MINUTE, 0, "И мне");
    await f.tg.touch(T0 + 4 * MINUTE);
    await sweepProbes(f.rt, T0 + 5 * MINUTE);
    (f.rt.store as unknown as { records: Map<string, unknown> }).records.set("s", gone);
    expect(calls).toHaveLength(1);
    expect(f.spawned).toHaveLength(0);
  });

  test("on: an outage fires the run as before; shadow records and still fires", async () => {
    const down = await scoutSetup("on");
    fakeScout(down.rt, [], true);
    down.tg.add(100, 2, T0 + MINUTE, 0, "Спасибо!");
    await down.tg.touch(T0 + 4 * MINUTE);
    await sweepProbes(down.rt, T0 + 5 * MINUTE);
    expect(down.spawned).toHaveLength(1);
    const shadow = await scoutSetup("shadow");
    fakeScout(shadow.rt, []);
    shadow.tg.add(100, 2, T0 + MINUTE, 0, "Спасибо!");
    await shadow.tg.touch(T0 + 4 * MINUTE);
    await sweepProbes(shadow.rt, T0 + 5 * MINUTE);
    expect(shadow.spawned).toHaveLength(1);
    expect((await probeOf(shadow.rt)).scouted?.[0]).toMatchObject({ k: "100|2", v: "no" });
  });
});
