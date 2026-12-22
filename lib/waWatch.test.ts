// AGT-601: the WhatsApp store's watch on real files. Without the bridge a read
// rewrites `messages.db-shm`; that must not wake the probe that made the read.
import { afterEach, expect, jest, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteJson } from "./probe-sources.ts";
import { stopWaWatches, watchWaStore, waWake } from "./probes.ts";

const pause = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const dirs: string[] = [];
afterEach(async () => {
  jest.useRealTimers();
  stopWaWatches();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

test("a read of a store without its bridge wakes nothing; a write to it wakes", async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "wa-watch-")));
  dirs.push(dir);
  const path = join(dir, "messages.db");
  const sql = "SELECT count(*) AS n FROM m";
  // The bridge: a connection that stays open, then dies without closing the store.
  const bridge = async (write: string) => {
    const db = spawn("sqlite3", [path], { stdio: ["pipe", "pipe", "ignore"] });
    const ready = new Promise((ok) => db.stdout.once("data", ok));
    db.stdin.write(`${write} SELECT 1;\n`);
    await ready;
    return async () => {
      const gone = new Promise((ok) => db.once("exit", ok));
      db.kill("SIGKILL");
      await gone;
    };
  };
  await (await bridge("PRAGMA journal_mode=WAL; CREATE TABLE m(t); INSERT INTO m VALUES(1);"))();

  let wakes = 0;
  const reads: Array<Promise<unknown>> = [];
  const arm = () =>
    watchWaStore(path, Date.now, () => {
      wakes += 1;
      if (reads.length < 50) reads.push(sqliteJson(path, sql));
    });
  // Let the events of the setup pass first: a wake from them would hold back,
  // for a second, the wake this test looks for.
  await pause(200);
  arm();
  for (let i = 0; i < 3; i += 1) {
    expect(await sqliteJson(path, sql)).toEqual([{ n: 1 }]);
    await pause(80);
  }
  expect(wakes).toBe(0);

  // The same watch, armed afresh, does see data.
  stopWaWatches();
  arm();
  await (await bridge("INSERT INTO m VALUES(2);"))();
  for (let i = 0; i < 40 && !wakes; i += 1) await pause(10);
  expect(wakes).toBe(1);
  await Promise.all(reads);
});

test("a storm of store events is read about once a minute, and its last event is read", () => {
  jest.useFakeTimers({ now: Date.parse("2026-12-22T17:41:26Z") });
  const at: number[] = [];
  const start = Date.now();
  const wake = () => waWake("/wa/messages.db", () => at.push(Date.now() - start));
  // One message: read at once; its other file events share one trailing read.
  wake();
  wake();
  wake();
  expect(at).toEqual([0]);
  jest.advanceTimersByTime(5_000);
  expect(at).toEqual([0, 1_000]);
  // A later message is not held back.
  wake();
  expect(at).toEqual([0, 1_000, 5_000]);
  // Twenty events a second for ten minutes, as on 22 December.
  for (let i = 0; i < 12_000; i += 1) {
    wake();
    jest.advanceTimersByTime(50);
  }
  expect(at.length).toBeGreaterThan(10);
  expect(at.length).toBeLessThanOrEqual(16);
  const last = Date.now() - start;
  jest.advanceTimersByTime(60_000);
  expect(at.at(-1)).toBeGreaterThanOrEqual(last);
  // Quiet again: the next message is read at once.
  jest.advanceTimersByTime(300_000);
  const n = at.length;
  wake();
  expect(at.length).toBe(n + 1);
});
