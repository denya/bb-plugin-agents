// B-172: the local metrics log: counts and codes only, a broken line skipped.
import { expect, test } from "bun:test";
import { appendFile, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { METRICS_FILE, metric, readStats, statsText } from "./metrics.ts";

test("records are counted by kind; a broken line is skipped and reported; old lines fall out", async () => {
  const root = await mkdtemp(join(tmpdir(), "metrics-"));
  const now = Date.parse("2026-12-08T12:00:00Z");
  await metric(root, "s", { kind: "start", role: "worker", matter: true }, undefined, now);
  await metric(root, "s", { kind: "start", role: "worker" }, undefined, now);
  await metric(root, "s", { kind: "start", role: "front-desk" }, undefined, now);
  await metric(root, "s", { kind: "reuse", matter: true }, undefined, now);
  await metric(
    root,
    "s",
    { kind: "context", usedTokens: 40_000, window: 1_000_000 },
    undefined,
    now,
  );
  await metric(
    root,
    "s",
    { kind: "context", usedTokens: 60_000, window: 1_000_000 },
    undefined,
    now,
  );
  await metric(root, "s", { kind: "silent", wake: true }, undefined, now);
  await metric(root, "s", { kind: "refusal", check: "send", reason: "fail" }, undefined, now);
  await metric(root, "s", { kind: "refusal", check: "send", reason: "fail" }, undefined, now);
  await metric(root, "s", { kind: "refusal", check: "approval", reason: "outage" }, undefined, now);
  await metric(root, "s", { kind: "reuse", matter: false }, undefined, now - 10 * 86_400_000);
  await appendFile(join(root, METRICS_FILE), "{not json\n");
  const s = await readStats(root, 7, now);
  expect(s.broken).toBe(1);
  expect(s.starts).toEqual({ worker: 2, frontDesk: 1, matterWorker: 1 });
  expect(s.reuse).toEqual({ all: 1, matter: 1 });
  expect(s.reuseShare).toBe(0.33);
  expect(s.context).toEqual({ turns: 2, avg: 50_000, max: 60_000 });
  expect(s.silent).toEqual({ wake: 1, user: 0 });
  expect(s.refusals).toEqual({ "send:fail": 2, "approval:outage": 1 });
  expect(statsText(s)).toContain("1 broken lines skipped");
  // Only counts, codes, ids and times are written.
  const keys = new Set(
    (await readFile(join(root, METRICS_FILE), "utf8"))
      .split("\n")
      .filter((l) => l.startsWith('{"'))
      .flatMap((l) => Object.keys(JSON.parse(l))),
  );
  expect([...keys].sort()).toEqual(
    [
      "at",
      "check",
      "kind",
      "matter",
      "reason",
      "role",
      "slug",
      "usedTokens",
      "wake",
      "window",
    ].sort(),
  );
});

test("no file yet: zeros, not an error", async () => {
  const root = await mkdtemp(join(tmpdir(), "metrics-"));
  const s = await readStats(root);
  expect(s.lines).toBe(0);
  expect(statsText(s)).toContain("Refusals: none.");
});
