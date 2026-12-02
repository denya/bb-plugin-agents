// B-220 (AGT-199): the request state machine, pure (spec §1, §2, §7 tests).

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  dueEvents,
  type Effect,
  LEG_TTL,
  MAX_ROOT_REQUESTS,
  migrate,
  NUDGE_AT,
  opened,
  type RequestCore,
  type RequestEvent,
  type RequestState,
  reaskRefusal,
  step,
  WORK_TTL,
} from "./requestLife.ts";

const T0 = Date.parse("2026-12-01T10:00:00Z");

function req(over: Partial<RequestCore> = {}): RequestCore {
  return {
    id: "x_a",
    to: "b",
    askedAt: new Date(T0).toISOString(),
    wake: true,
    results: 0,
    ...opened("x_a", T0, null, "a", "b"),
    ...over,
  };
}
const at = (state: RequestState): RequestCore =>
  state === "sent"
    ? req()
    : state === "accepted"
      ? req({ state, acceptedAt: T0, due: T0 + WORK_TTL })
      : req({ state, resolution: "answered", resolvedAt: T0 });

const EVENTS: RequestEvent[] = [
  { type: "accept" },
  { type: "answer" },
  { type: "redirect", to: "c" },
  { type: "nudge" },
  { type: "expire" },
  { type: "undeliverable" },
  { type: "result", final: false, failed: false },
  { type: "result", final: true, failed: false },
  { type: "result", final: true, failed: true },
  { type: "withdraw" },
];
const kinds = (fx: Effect[]) => fx.map((e) => e.kind).join(",");
const metricsOf = (fx: Effect[]) =>
  fx.flatMap((e) => (e.kind === "metric" ? [e.metric] : [])) as { ev: string }[];

test("table: every (state, event) pair", () => {
  const rows: string[] = [];
  for (const s of ["sent", "accepted", "resolved"] as const)
    for (const ev of EVENTS) {
      // Timers fire only when due; nudge half way.
      const now =
        ev.type === "expire"
          ? (s === "accepted" ? T0 + WORK_TTL : T0 + LEG_TTL) + 1
          : ev.type === "nudge"
            ? T0 + NUDGE_AT
            : T0 + 1000;
      const { item, effects } = step(at(s), ev, now);
      const tag =
        ev.type === "result"
          ? `result(${ev.final ? "final" : "interim"}${ev.failed ? ",failed" : ""})`
          : ev.type;
      rows.push(
        `${s} ${tag} → ${item.state}${item.resolution ? `/${item.resolution}` : ""}${item.reason ? `(${item.reason})` : ""} [${kinds(effects)}]`,
      );
    }
  expect(rows).toEqual([
    "sent accept → accepted []",
    "sent answer → resolved/answered [deliver,metric]",
    "sent redirect → resolved/returned(redirect) [metric,return,metric]",
    "sent nudge → sent [nudge,metric]",
    "sent expire → resolved/returned(no-reply) [return,metric]",
    "sent undeliverable → resolved/returned(undeliverable) [fault,return,metric]",
    "sent result(interim) → accepted [deliver]",
    "sent result(final) → resolved/done [deliver,metric]",
    "sent result(final,failed) → resolved/returned(work-failed) [return,metric]",
    "sent withdraw → resolved/withdrawn [withdrawn,metric]",
    "accepted accept → accepted []",
    "accepted answer → accepted [deliver]",
    "accepted redirect → accepted [keep]",
    "accepted nudge → accepted [illegal]",
    "accepted expire → resolved/returned(work-expired) [return,metric]",
    "accepted undeliverable → accepted [illegal]",
    "accepted result(interim) → accepted [deliver]",
    "accepted result(final) → resolved/done [deliver,metric]",
    "accepted result(final,failed) → resolved/returned(work-failed) [return,metric]",
    "accepted withdraw → resolved/withdrawn [withdrawn,metric]",
    "resolved accept → resolved/answered [illegal]",
    "resolved answer → resolved/answered [deliver]",
    "resolved redirect → resolved/answered [illegal]",
    "resolved nudge → resolved/answered [illegal]",
    "resolved expire → resolved/answered [illegal]",
    "resolved undeliverable → resolved/answered [illegal]",
    "resolved result(interim) → resolved/answered [deliver,metric]",
    "resolved result(final) → resolved/answered [deliver,metric]",
    "resolved result(final,failed) → resolved/answered [deliver,metric]",
    "resolved withdraw → resolved/answered [illegal]",
  ]);
});

test("a redirect keeps the named owner; one already visited is redirect-spent with no pointer", () => {
  const r = step(req(), { type: "redirect", to: "c" }, T0 + 1);
  expect(r.item).toMatchObject({ pointer: "c", reason: "redirect" });
  expect(r.effects.find((e) => e.kind === "return")).toMatchObject({ pointer: "c" });
  const back = step(req(), { type: "redirect", to: "a" }, T0 + 1);
  expect(back.item.reason).toBe("redirect-spent");
  expect(back.item.pointer).toBeUndefined();
});

test("a late result wakes the asker and counts late; a late answer is a quiet line", () => {
  const done = at("resolved");
  const res = step(done, { type: "result", final: true, failed: false }, T0 + 5);
  expect(res.effects[0]).toMatchObject({ kind: "deliver", wake: true, late: true });
  expect(metricsOf(res.effects)).toEqual([{ ev: "late" }]);
  const ans = step(done, { type: "answer" }, T0 + 5);
  expect(ans.effects).toEqual([
    { kind: "deliver", key: "x_a:answer:late", wake: false, late: true },
  ]);
});

test("expire fires only when due; the third result resolves", () => {
  expect(kinds(step(req(), { type: "expire" }, T0 + 10).effects)).toBe("illegal");
  let i = at("accepted");
  for (let n = 0; n < 2; n++) i = step(i, { type: "result", final: false, failed: false }, T0).item;
  expect(i.state).toBe("accepted");
  const third = step(i, { type: "result", final: false, failed: false }, T0);
  expect(third.item).toMatchObject({ state: "resolved", resolution: "done", results: 3 });
});

test("replay gives the same keys (lines, wakes and metrics dedupe by key)", () => {
  for (const s of ["sent", "accepted", "resolved"] as const)
    for (const ev of EVENTS) {
      const a = step(at(s), ev, T0 + LEG_TTL + WORK_TTL + 1).effects;
      const b = step(at(s), ev, T0 + LEG_TTL + WORK_TTL + 1).effects;
      expect(b).toEqual(a);
    }
});

test("every resolve writes exactly one resolve metric", () => {
  for (const s of ["sent", "accepted"] as const)
    for (const ev of EVENTS) {
      const r = step(at(s), ev, T0 + LEG_TTL + WORK_TTL + 1);
      const n = metricsOf(r.effects).filter((m) => m.ev === "resolve").length;
      expect(n).toBe(r.item.state === "resolved" ? 1 : 0);
    }
});

// Seeded, so `--rerun-each` sees the same runs.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

test("property: random events and timers; ≤ 6 events per request, all resolved by due + one tick", () => {
  const TICK = 10 * 60_000;
  const rand = rng(220);
  for (let run = 0; run < 500; run++) {
    let item = req();
    let now = T0;
    let accepted = 0;
    const visitedTypes: string[] = [];
    for (let k = 0; k < 40 && now < T0 + LEG_TTL + WORK_TTL + 3 * TICK; k++) {
      now += Math.floor(rand() * TICK * 3);
      // The plugin's tick: timers first.
      for (const [, ev] of dueEvents([item], now)) {
        const r = step(item, ev, now);
        if (!r.effects.some((e) => e.kind === "illegal")) visitedTypes.push(ev.type);
        item = r.item;
      }
      const ev = EVENTS[Math.floor(rand() * EVENTS.length)] as RequestEvent;
      if (ev.type === "nudge" || ev.type === "expire") continue; // only the timer fires these
      const r = step(item, ev, now);
      // Counted: a state change, or an interim result (a result that leaves it accepted).
      const interim =
        ev.type === "result" && r.item.state === "accepted" && item.state === "accepted";
      if (r.item.state !== item.state || interim) visitedTypes.push(ev.type);
      if (r.item.state === "accepted" && item.state === "sent") accepted++;
      item = r.item;
    }
    // At the end of time every request is resolved.
    for (const [, ev] of dueEvents([item], T0 + LEG_TTL + WORK_TTL + 2 * TICK))
      item = step(item, ev, T0 + LEG_TTL + WORK_TTL + 2 * TICK).item;
    expect(item.state).toBe("resolved");
    expect(accepted).toBeLessThanOrEqual(1);
    // open + nudge + accept + 2 interim results + resolve.
    expect(1 + visitedTypes.length).toBeLessThanOrEqual(6);
  }
});

test("property: a root holds at most 4 requests and 3 distinct targets; ping-pong ends redirect-spent", () => {
  const agents = ["b", "c", "d", "e", "f"];
  const rand = rng(4);
  for (let run = 0; run < 300; run++) {
    const items: RequestCore[] = [];
    let last = req();
    items.push(last);
    for (let k = 0; k < 20; k++) {
      // The request comes back for some reason, naming someone.
      const reasons = ["redirect", "no-reply", "work-failed"] as const;
      const reason = reasons[Math.floor(rand() * reasons.length)] as (typeof reasons)[number];
      const named = agents[Math.floor(rand() * agents.length)] as string;
      const back = { ...last, state: "resolved" as const, resolution: "returned" as const, reason };
      const target = rand() < 0.3 ? last.to : named;
      if (reaskRefusal(back, items, target)) continue;
      const id = `x_${run}_${k}`;
      last = {
        ...req({ id, to: target }),
        ...opened(id, T0, { root: back.root, visited: back.visited }, "a", target),
      };
      items.push(last);
    }
    expect(items.length).toBeLessThanOrEqual(MAX_ROOT_REQUESTS);
    expect(new Set(items.map((i) => i.to)).size).toBeLessThanOrEqual(3);
    expect(last.visited.length).toBeLessThanOrEqual(4);
  }
  // B says C, C says B.
  const toB = req();
  const fromB = step(toB, { type: "redirect", to: "c" }, T0).item;
  expect(reaskRefusal(fromB, [toB], "c")).toBeNull();
  const toC = { ...req({ id: "x_c", to: "c" }), ...opened("x_c", T0, fromB, "a", "c") };
  const fromC = step(toC, { type: "redirect", to: "b" }, T0).item;
  expect(fromC.reason).toBe("redirect-spent");
  expect(reaskRefusal(fromC, [toB, toC], "b")).toContain("already asked");
});

test("retry: the same agent once more after its work failed, never after a redirect", () => {
  const first = req();
  const failed = { ...first, state: "resolved" as const, reason: "work-failed" as const };
  expect(reaskRefusal(failed, [first], "b")).toBeNull();
  const retry = { ...req({ id: "x_r" }), ...opened("x_r", T0, failed, "a", "b") };
  const failedAgain = { ...retry, state: "resolved" as const, reason: "work-failed" as const };
  expect(reaskRefusal(failedAgain, [first, retry], "b")).toContain("already asked");
  const redirected = { ...first, state: "resolved" as const, reason: "redirect" as const };
  expect(reaskRefusal(redirected, [first], "b")).toContain("already asked");
});

test("migration of old exchanges.json: receipt vs answer, stale sends end quietly", () => {
  const now = T0 + 2 * 3_600_000;
  const old = (over: Record<string, unknown>) => ({
    id: "x_o",
    to: "b",
    text: "t",
    depth: 1,
    chain: ["a", "b"],
    wake: true,
    askedAt: new Date(T0).toISOString(),
    answered: false,
    results: 0,
    ...over,
  });
  // An answer that was only a receipt for work still running: accepted.
  expect(migrate(old({ state: "answered", answered: true }), true, now)).toMatchObject({
    state: "accepted",
    due: now + WORK_TTL,
    root: "x_o",
    visited: ["a", "b"],
  });
  expect(migrate(old({ state: "answered", answered: true }), false, now)).toMatchObject({
    state: "resolved",
    resolution: "answered",
    migrated: true,
  });
  expect(migrate(old({ state: "closed", results: 3 }), false, now)).toMatchObject({
    resolution: "done",
  });
  expect(migrate(old({ state: "failed" }), false, now)).toMatchObject({
    resolution: "returned",
    reason: "undeliverable",
  });
  expect(migrate(old({ state: "sent", results: 1 }), false, now)).toMatchObject({
    resolution: "done",
  });
  expect(migrate(old({ state: "sent", workFailed: true, results: 1 }), false, now)).toMatchObject({
    reason: "work-failed",
  });
  // Past its leg: ends quietly as no-reply, marked migrated (no line, no wake).
  expect(migrate(old({ state: "sent" }), false, now)).toMatchObject({
    state: "resolved",
    reason: "no-reply",
    migrated: true,
  });
  // A fresh send keeps its leg.
  expect(migrate(old({ state: "sent" }), false, T0 + 60_000)).toMatchObject({
    state: "sent",
    due: T0 + LEG_TTL,
  });
  // Idempotent.
  const once = migrate(old({ state: "sent" }), false, T0 + 60_000);
  expect(migrate(once as never, false, now)).toEqual(once);
});

test("no request-state literal outside lib/requestLife.ts", () => {
  // The states live in one module; others ask isLive/isAccepted/isResolved.
  const dir = import.meta.dir;
  const bad: string[] = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".ts") || f.endsWith(".test.ts") || f === "requestLife.ts") continue;
    const src = readFileSync(join(dir, f), "utf8");
    // Files that handle exchange items (ProposedEdit has its own "accepted").
    if (!/ExchangeItem|exchanges\.items/.test(src)) continue;
    if (/state: "accepted"|state === "accepted"|\.state === "resolved"|state: "resolved"/.test(src))
      bad.push(f);
  }
  expect(bad).toEqual([]);
});

test("AGT-214: while other work runs, results past the cap still arrive but no longer wake", () => {
  let i = at("accepted");
  const wakes: boolean[] = [];
  for (let n = 0; n < 5; n++) {
    const r = step(i, { type: "result", final: false, failed: false, others: true }, T0);
    i = r.item;
    const d = r.effects.find((e) => e.kind === "deliver") as { wake: boolean } | undefined;
    wakes.push(!!d?.wake);
  }
  expect(i.state).toBe("accepted");
  expect(i.results).toBe(5);
  expect(wakes).toEqual([true, true, true, false, false]);
});
