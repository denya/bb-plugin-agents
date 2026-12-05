// B-204 (AGT-181): Telegram live ids file (live-ids.log) wakes probes.
import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { appendFile, mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeRuntime, startTurn, testSettings } from "./fakes.ts";
import { newClientKey } from "./ids.ts";
import { fixtureClassifier, fixtureTrigger, tgArchive } from "./probe-fixtures.ts";
import {
  loadProbes,
  type ProbeArgs,
  probeRunSettled,
  setProbeApproval,
  sweepProbes,
} from "./probes.ts";
import { MINUTE } from "./routine-time.ts";
import { saveRoutine, settleRun } from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import {
  loadTgLive,
  noteTgLive,
  parseLiveLines,
  parseLiveTexts,
  stopTgWatches,
  TG_LIVE_TEXT_FILE,
  tgLiveHealth,
  tgLivePath,
} from "./tgLive.ts";
import type { Task, UserEntry } from "./types.ts";

const T0 = Date.parse("2026-11-30T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "+00:00");
const line = (rowid: number, chat: number, msg: number, at: number) =>
  `${rowid}|${chat}|${msg}|${iso(at)}\n`;

beforeEach(() => {
  setSystemTime(new Date(T0));
  stopTgWatches();
});
afterEach(() => {
  setSystemTime();
  stopTgWatches();
});

describe("parseLiveLines", () => {
  test("only rowid|chat|message|ISO date passes", () => {
    const ok = parseLiveLines(
      [
        "435911|59261416|2403401|2026-12-01T17:54:35+00:00",
        "12|-1001234567890|55|2026-12-01T17:54:35Z",
      ].join("\n"),
    );
    expect(ok).toEqual([
      { chat: "59261416", msg: "2403401", at: Date.parse("2026-12-01T17:54:35Z") },
      { chat: "-1001234567890", msg: "55", at: Date.parse("2026-12-01T17:54:35Z") },
    ]);
    for (const bad of [
      ".",
      "hello",
      "1|2|3",
      "1|2|3|yesterday",
      "1|2|-3|2026-12-01T17:54:35Z",
      "-1|2|3|2026-12-01T17:54:35Z",
      "1|Ivan|3|2026-12-01T17:54:35Z",
      "1|2|3|2026-12-01T17:54:35Z|hi there",
      `1|2|3|2026-12-01T17:54:35Z${" ".repeat(200)}x`,
      "1|2|3|2026-13-45T99:99:99Z",
    ])
      expect([bad, parseLiveLines(bad)]).toEqual([bad, []]);
  });
});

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
  const dir = await mkdtemp(join(tmpdir(), "tglive-"));
  const tg = await tgArchive(dir);
  f.rt.settings = {
    ...testSettings,
    maxWorkers: 4,
    telegramArchives: `${dir}/tg-archive*/imported/latest.db`,
  };
  fixtureClassifier(f.rt);
  f.rt.onRoutineSettled = async (slug, task) => {
    await settleRun(f.rt, slug, task);
    await probeRunSettled(f.rt, slug, task);
  };
  const live = tgLivePath(tg.path);
  const push = async (text: string, at: number) => {
    const companion = parseLiveLines(text).map(({ chat, msg, at }) =>
      JSON.stringify({
        rowid: msg,
        chat,
        msg,
        at: iso(at),
        from: "fixture",
        out: false,
        text: "Synthetic evidence",
      }),
    );
    if (companion.length)
      await appendFile(join(live, "..", TG_LIVE_TEXT_FILE), `${companion.join("\n")}\n`, {
        mode: 0o600,
      });
    await appendFile(live, text);
    noteTgLive(tg.path, at);
  };
  return { ...f, spawned, tg, dir, live, push };
}

async function save(rt: Runtime, probe: ProbeArgs, now: number) {
  const e = (await rt.store.append("s", {
    kind: "user",
    text: "проверяй чаты покупателей каждые 15 минут",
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
  const out = await saveRoutine(
    rt,
    "s",
    {
      title: "Покупатели",
      label: "проверка чатов покупателей",
      when: { type: "hook" as const },
      brief: "Read new buyer messages and draft replies.",
      probe: { trigger: fixtureTrigger, ...probe },
    },
    now,
  );
  if (!("id" in out)) throw new Error(JSON.stringify(out));
  await setProbeApproval(rt, "s", out.id, true, "all", now);
}
const probeOf = async (rt: Runtime) =>
  (await loadProbes(rt, "s")).probes[0] as NonNullable<
    Awaited<ReturnType<typeof loadProbes>>["probes"][0]
  >;
const runs = (rt: Runtime) => rt.store.require("s").tasks.tasks.filter((t) => t.routine);
const finish = async (rt: Runtime, t: Task) => {
  t.state = "done";
  t.result = { text: "drafted", files: [] } as unknown as Task["result"];
  await rt.onRoutineSettled?.("s", t);
};

/** Saved probe on chat 100 (every 15 min), first check done at T0+1 min, live file present. */
async function watching() {
  const f = await setup();
  f.tg.add(100, 1, T0 - 60 * MINUTE);
  await f.tg.touch(T0);
  await writeFile(f.live, "");
  await save(
    f.rt,
    { sources: [{ kind: "tg-archive", path: f.tg.path, chatIds: [100] }], everyMinutes: 15 },
    T0,
  );
  await sweepProbes(f.rt, T0 + MINUTE);
  expect(f.spawned).toHaveLength(0);
  return f;
}

describe("live stream", () => {
  test("a live row wakes the probe before the snapshot; the payload names it and points to MCP; the cursor stays", async () => {
    const f = await watching();
    await f.push(line(900, 100, 2, T0 + 10_000), T0 + 2 * MINUTE);
    await sweepProbes(f.rt, T0 + 2 * MINUTE + 20_000);
    expect(f.spawned).toHaveLength(1);
    const brief = runs(f.rt)[0]?.brief ?? "";
    expect(brief).toContain("ids: 100|2");
    expect(brief).toContain(
      "newer than the archive snapshot: read those chats through Telegram MCP",
    );
    const p = await probeOf(f.rt);
    expect(p.pending?.cursorAfter[`tg:${f.tg.path}:100`]).toBe("1");
  });

  test("the same line twice, and again after the file is cut, gives one run; the later snapshot is quiet", async () => {
    const f = await watching();
    await f.push(line(900, 100, 2, T0 + 10_000) + line(900, 100, 2, T0 + 10_000), T0 + 2 * MINUTE);
    await sweepProbes(f.rt, T0 + 2 * MINUTE + 20_000);
    expect(f.spawned).toHaveLength(1);
    await finish(f.rt, runs(f.rt)[0] as Task);
    // The writer restarted: the file shrank, the line is read again.
    await writeFile(f.live, line(900, 100, 2, T0 + 10_000));
    noteTgLive(f.tg.path, T0 + 4 * MINUTE);
    await sweepProbes(f.rt, T0 + 4 * MINUTE + 20_000);
    expect(f.spawned).toHaveLength(1);
    // The snapshot now holds message 2: quiet, and the cursor moves from the archive row.
    f.tg.add(100, 2, T0 + 10_000);
    await f.tg.touch(T0 + 19 * MINUTE);
    await sweepProbes(f.rt, T0 + 20 * MINUTE);
    expect(f.spawned).toHaveLength(1);
    expect((await probeOf(f.rt)).cursor[`tg:${f.tg.path}:100`]).toBe("2");
  });

  test("a forged huge message_id never moves the cursor; real messages later still wake", async () => {
    const f = await watching();
    await f.push(line(901, 100, 999999999, T0 + 10_000), T0 + 2 * MINUTE);
    await sweepProbes(f.rt, T0 + 2 * MINUTE + 20_000);
    expect(f.spawned).toHaveLength(1);
    await finish(f.rt, runs(f.rt)[0] as Task);
    expect((await probeOf(f.rt)).cursor[`tg:${f.tg.path}:100`]).toBe("1");
    f.tg.add(100, 2, T0 + 20 * MINUTE);
    await f.tg.touch(T0 + 21 * MINUTE);
    await sweepProbes(f.rt, T0 + 22 * MINUTE);
    expect(f.spawned).toHaveLength(2);
  });

  test("a live row of an unwatched chat or a heartbeat makes nothing due", async () => {
    const f = await watching();
    await f.push(`.\n${line(902, 555, 7, T0 + 10_000)}`, T0 + 2 * MINUTE);
    await sweepProbes(f.rt, T0 + 2 * MINUTE + 20_000);
    expect(f.spawned).toHaveLength(0);
  });

  test("a second message inside the 5-min gap waits and comes with one more run", async () => {
    const f = await watching();
    await f.push(line(900, 100, 2, T0 + 10_000), T0 + 2 * MINUTE);
    await sweepProbes(f.rt, T0 + 2 * MINUTE + 20_000);
    await finish(f.rt, runs(f.rt)[0] as Task);
    await f.push(line(903, 100, 3, T0 + 3 * MINUTE + 30_000), T0 + 4 * MINUTE);
    await sweepProbes(f.rt, T0 + 4 * MINUTE + 20_000);
    expect(f.spawned).toHaveLength(1);
    await sweepProbes(f.rt, T0 + 8 * MINUTE);
    expect(f.spawned).toHaveLength(2);
  });

  test("an account's rows stay with its own archive", async () => {
    const f = await watching();
    const other = await tgArchive(f.dir, "tg-archive-sv");
    await appendFile(tgLivePath(other.path), line(1, 100, 2, T0 + 10_000));
    noteTgLive(other.path, T0 + 2 * MINUTE);
    await sweepProbes(f.rt, T0 + 2 * MINUTE + 20_000);
    expect(f.spawned).toHaveLength(0);
    expect(await loadTgLive(f.tg.path)).toHaveLength(0);
  });

  test("health: no file = off; mtime over 10 min = down", async () => {
    const f = await setup();
    expect(await tgLiveHealth(f.tg.path, T0)).toEqual({ state: "off" });
    await writeFile(f.live, ".\n");
    const t = Date.now();
    await utimes(f.live, (t - 11 * MINUTE) / 1000, (t - 11 * MINUTE) / 1000);
    expect((await tgLiveHealth(f.tg.path, t)).state).toBe("down");
    await utimes(f.live, t / 1000, t / 1000);
    expect((await tgLiveHealth(f.tg.path, t)).state).toBe("up");
  });

  test("the first read of a large file takes only its tail; the in-memory rows are capped at 500", async () => {
    const f = await setup();
    let text = "";
    for (let i = 1; i <= 2000; i++) text += line(i, 100, i, T0);
    await writeFile(f.live, text);
    const rows = await loadTgLive(f.tg.path);
    expect(rows.length).toBe(500);
    expect(rows.at(-1)?.msg).toBe("2000");
  });
});

test("live text only matches known IDs and timestamps for this account", () => {
  const at = "2026-12-03T22:00:00Z";
  const row = {
    rowid: "7",
    chat: "100",
    msg: "9",
    at,
    from: "sender",
    out: false,
    text: "Synthetic evidence",
  };
  const expected = new Map([["100|9", Date.parse(at)]]);
  const rows = [
    { ...row, chat: "200" },
    { ...row, at: "2026-12-03T22:00:01Z" },
    { ...row, text: "x".repeat(4001) },
    row,
  ]
    .map((item) => JSON.stringify(item))
    .join("\n");
  expect([...parseLiveTexts(`${rows}\n{partial`, expected)]).toEqual([["100|9", row]]);
  expect(parseLiveTexts(JSON.stringify(row), new Map()).size).toBe(0);
});
