// AGT-264 (P0): the routines service stops within BB's 5 s teardown even with a sweep in flight.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pause, runClock, untilAborted } from "./clock.ts";

test("abort mid-tick: the clock returns at once although the sweep never ends", async () => {
  const ac = new AbortController();
  let started = 0;
  const run = runClock(
    ac.signal,
    10,
    [
      [
        "hang",
        () => {
          started++;
          return new Promise(() => {});
        },
      ],
    ],
    () => {},
  );
  await new Promise((r) => setTimeout(r, 50));
  expect(started).toBe(1);
  const t0 = Date.now();
  ac.abort();
  await run;
  expect(Date.now() - t0).toBeLessThan(100);
});

test("abort during the wait returns at once; nothing runs after it", async () => {
  const ac = new AbortController();
  let runs = 0;
  const run = runClock(ac.signal, 60_000, [["t", () => runs++]], () => {});
  const t0 = Date.now();
  ac.abort();
  await run;
  expect(Date.now() - t0).toBeLessThan(100);
  expect(runs).toBe(0);
});

test("a failing tick is reported and the next ticks still run", async () => {
  const ac = new AbortController();
  const errors: string[] = [];
  let second = 0;
  const run = runClock(
    ac.signal,
    5,
    [
      [
        "bad",
        () => {
          throw new Error("boom");
        },
      ],
      ["good", () => second++],
    ],
    (name, err) => errors.push(`${name}: ${(err as Error).message}`),
  );
  await new Promise((r) => setTimeout(r, 40));
  ac.abort();
  await run;
  expect(errors[0]).toBe("bad: boom");
  expect(second).toBeGreaterThan(0);
});

test("untilAborted: value when it settles first; a rejection after abort is swallowed", async () => {
  const ac = new AbortController();
  expect(await untilAborted(Promise.resolve(7), ac.signal)).toBe(7);
  let reject: (e: Error) => void = () => {};
  const p = new Promise<number>((_, r) => {
    reject = r;
  });
  const w = untilAborted(p, ac.signal);
  ac.abort();
  expect(await w).toBeUndefined();
  reject(new Error("late"));
  await pause(5, new AbortController().signal);
});

test("the routines service runs on the clock and the reload script checks the result", () => {
  const root = join(import.meta.dir, "..");
  const server = readFileSync(join(root, "server.ts"), "utf8");
  const svc = server.slice(server.indexOf('bb.background.service("routines"'));
  expect(svc.slice(0, 400)).toContain("runClock(");
  const reload = readFileSync(join(root, "scripts", "reload-when-idle.sh"), "utf8");
  expect(reload).toContain("bb agents list --json");
  expect(reload).toMatch(/reload agents[\s\S]*answers[\s\S]*reload agents/);
});
