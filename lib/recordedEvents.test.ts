// B-159: recorded BB event rows (lib/fixtures/bb-events) through the reducer
// and the failure classifier, so a change that drops a field shows here.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { classifyFailure } from "./limits.ts";
import {
  type EventRowLike,
  newestRateLimits,
  newestSystemError,
  reduceTurns,
  runningTurn,
} from "./turns.ts";
import { permanentProvisioning } from "./watchdog.ts";

const rows = (name: string): EventRowLike[] =>
  (
    JSON.parse(
      readFileSync(join(import.meta.dir, "fixtures", "bb-events", `${name}.json`), "utf8"),
    ) as {
      rows: EventRowLike[];
    }
  ).rows;

test("weekly limit: a failed turn with the detail, the category and the reset", () => {
  const [o, ...rest] = reduceTurns(rows("model-limit-weekly"));
  expect(rest).toEqual([]);
  expect(o).toMatchObject({
    turnId: "fx1-t1",
    status: "failed",
    error: "You've hit your weekly limit · resets 3am (Europe/Madrid)",
    errorCategory: "rate-limit",
    blocked: { resetsAtMs: 1794967200000 },
    seq: 23,
  });
  expect(classifyFailure(o as never)).toEqual({
    kind: "limit",
    scope: "account",
    resetsAtMs: 1794967200000,
  });
});

test("Fable limit: the model is at its limit, not the account", () => {
  const [o] = reduceTurns(rows("model-limit-fable"));
  expect(o?.status).toBe("failed");
  expect(o?.error).toContain("You've hit your Fable limit");
  expect(classifyFailure(o as never)).toMatchObject({ kind: "limit", scope: "model" });
});

test("provisioning failure: no turn; the system error keeps its code and detail", () => {
  const r = rows("provisioning-failed");
  expect(reduceTurns(r)).toEqual([]);
  const sys = newestSystemError(r);
  expect(sys?.code).toBe("thread_provisioning_failed");
  expect(sys?.detail).toContain("invalid reference");
  expect(permanentProvisioning(sys?.detail ?? "")).toBe(true);
  expect(permanentProvisioning("Could not reach the host daemon")).toBe(false);
});

test("process exited: the turn stays open; the error is transient", () => {
  const r = rows("process-exited");
  expect(reduceTurns(r)).toEqual([]);
  expect(runningTurn(r)).toBe("fx4-t1");
  const sys = newestSystemError(r);
  expect(sys?.code).toBe("provider_process_exited");
  expect(classifyFailure({ error: sys?.message ?? null, errorCategory: "thread-error" }).kind).toBe(
    "transient",
  );
});

test("classifyFailure on the other payloads of the design (facts §5)", () => {
  // willRetry: the provider retries itself; not the turn's error.
  const [o] = reduceTurns([
    { seq: 1, type: "turn/started", scope: { kind: "turn", turnId: "t" }, data: {} },
    {
      seq: 2,
      type: "provider/error",
      scope: { kind: "turn", turnId: "t" },
      data: {
        detail: "Claude Code API retry 9/10 after 39556ms: unknown",
        willRetry: true,
        errorInfo: { category: "unknown" },
      },
    },
    {
      seq: 3,
      type: "turn/completed",
      scope: { kind: "turn", turnId: "t" },
      data: { status: "completed" },
    },
  ]);
  expect(o?.status).toBe("empty");
  expect(classifyFailure({ error: "Overloaded" }).kind).toBe("transient");
  expect(classifyFailure({ error: "429 Too Many Requests" }).kind).toBe("transient");
  expect(classifyFailure({ error: "x", errorCategory: "stream-disconnected" }).kind).toBe(
    "transient",
  );
  expect(classifyFailure({ error: null, blocked: { resetsAtMs: 5 } })).toEqual({
    kind: "limit",
    scope: "account",
    resetsAtMs: 5,
  });
  expect(classifyFailure({ error: undefined }).kind).toBe("other");
  expect(classifyFailure({ error: "boom" }).kind).toBe("other");
  expect(newestRateLimits([])).toBeNull();
});
