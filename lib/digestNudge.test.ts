// AGT-295 §3.11: a thread with a pending digest gets ONE status steer per turn
// when its turn went quiet (15 min) or runs long (45 min); never during a push
// or a release step. Steering a running work is for the user, its asker, or an
// urgent request of a delegate (CEO).
import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { newAgentJson } from "./store.ts";
import { maySteer } from "./tasks.ts";
import type { Task } from "./types.ts";
import {
  DIGEST_QUIET_MS,
  DIGEST_TURN_MS,
  digestNudgeDue,
  pushStep,
  turnFacts,
} from "./watchdog.ts";
import { holdLine } from "./workerInbox.ts";

const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

function rows(opts: { startedAgo: number; lastAgo: number; command?: string; turnId?: string }) {
  const turnId = opts.turnId ?? "u7";
  const out: unknown[] = [
    {
      seq: 1,
      type: "turn/started",
      createdAt: iso(opts.startedAgo),
      scope: { kind: "turn", turnId },
    },
  ];
  if (opts.command)
    out.push({
      seq: 2,
      type: "item/started",
      createdAt: iso(opts.lastAgo),
      scope: { kind: "turn", turnId },
      data: { item: { id: "c1", type: "commandExecution", command: opts.command } },
    });
  else
    out.push({
      seq: 2,
      type: "item/completed",
      createdAt: iso(opts.lastAgo),
      scope: { kind: "turn", turnId },
      data: { item: { id: "m1", type: "agentMessage", text: "working" } },
    });
  return out.reverse();
}

const base = { pending: true, nudged: false };

test("pure: quiet 15 min or a 45-min turn is due; fresh activity, no digest or a nudged turn is not", () => {
  const quiet = turnFacts(rows({ startedAgo: 20 * 60_000, lastAgo: DIGEST_QUIET_MS }) as never);
  expect(digestNudgeDue({ ...base, ...quiet }, NOW)).toBe(true);
  const busy = turnFacts(rows({ startedAgo: 20 * 60_000, lastAgo: 60_000 }) as never);
  expect(digestNudgeDue({ ...base, ...busy }, NOW)).toBe(false);
  const long = turnFacts(rows({ startedAgo: DIGEST_TURN_MS, lastAgo: 30_000 }) as never);
  expect(digestNudgeDue({ ...base, ...long }, NOW)).toBe(true);
  expect(digestNudgeDue({ ...base, ...long, pending: false }, NOW)).toBe(false);
  expect(digestNudgeDue({ ...base, ...long, nudged: true }, NOW)).toBe(false);
});

test("pure: never during a push or a release step", () => {
  for (const c of [
    "git push origin main",
    "scripts/release.sh 1.2.0",
    "bash scripts/release-notify.sh",
    "gh release create v1",
    "bun publish",
    "bb plugin publish agents",
  ]) {
    expect(pushStep(c)).toBe(true);
    const f = turnFacts(
      rows({ startedAgo: DIGEST_TURN_MS * 2, lastAgo: DIGEST_QUIET_MS * 2, command: c }) as never,
    );
    expect(f.runningCommand).toBe(c);
    expect(digestNudgeDue({ ...base, ...f }, NOW)).toBe(false);
  }
  expect(pushStep("git status")).toBe(false);
});

async function world(eventRows: unknown[]) {
  const steers: { threadId: string; mode: string; text: string }[] = [];
  const { rt, store } = await fakeRuntime({
    send: async (a: { threadId: string; mode: string; input: { text?: string }[] }) => {
      steers.push({ threadId: a.threadId, mode: a.mode, text: a.input[0]?.text ?? "" });
      return {};
    },
    events: { list: async () => eventRows },
  });
  const task = {
    ref: "t_ndg001",
    title: "Build",
    kind: "code",
    state: "running",
    threadId: "thr_w",
    sources: [],
    attachments: [],
    authorised: [],
    createdAt: new Date(NOW).toISOString(),
  } as unknown as Task;
  store.require("s").tasks.tasks = [task];
  return { rt, store, task, steers };
}

test("a busy worker with a held digest, quiet 15 min: one steer with the count, once per turn", async () => {
  const { rt, task, steers } = await world(rows({ startedAgo: 30 * 60_000, lastAgo: 16 * 60_000 }));
  holdLine(task, { key: "a", from: "pr", at: iso(0), summary: "one", text: "one" });
  holdLine(task, { key: "b", from: "pr", at: iso(0), summary: "two", text: "two" });
  expect(await rt.checkDigestNudges(NOW)).toBe(true);
  expect(steers).toHaveLength(1);
  expect(steers[0]?.mode).toBe("steer-if-active");
  expect(steers[0]?.text).toBe(
    "Status in 2 lines, then finish the current step; 2 messages are waiting in a digest for your next turn.",
  );
  expect(task.nudgedTurn).toBe("u7");
  await rt.checkDigestNudges(NOW + 60_000);
  expect(steers).toHaveLength(1);
});

test("a worker pushing gets no steer; with no held lines nothing is pending", async () => {
  const pushing = await world(
    rows({ startedAgo: 60 * 60_000, lastAgo: 20 * 60_000, command: "git push origin main" }),
  );
  holdLine(pushing.task, { key: "a", from: "pr", at: iso(0), summary: "x", text: "x" });
  await pushing.rt.checkDigestNudges(NOW);
  expect(pushing.steers).toHaveLength(0);
  const empty = await world(rows({ startedAgo: 60 * 60_000, lastAgo: 20 * 60_000 }));
  expect(await empty.rt.checkDigestNudges(NOW)).toBe(false);
  expect(empty.steers).toHaveLength(0);
});

test("maySteer: the user and the work's asker steer; an urgent delegate steers; others queue", async () => {
  const { rt, store, task } = await world([]);
  await store.create(newAgentJson({ slug: "ceo", name: "CEO" }), "");
  await store.create(newAgentJson({ slug: "pr", name: "PR" }), "");
  task.exchange = { id: "x_1", asker: "pr", depth: 1, chain: ["pr", "s"] } as Task["exchange"];
  const fd = store.require("s").agent.frontDesk;
  const turn = async (sender: object) => {
    const e = await store.append("s", {
      kind: "user",
      text: "t",
      attachments: [],
      replyTo: null,
      sender,
    } as never);
    fd.turnEntryId = e?.id ?? null;
  };
  await turn({ kind: "user" });
  expect(maySteer(rt, "s", task)).toBe(true);
  const ex = (asker: string) => ({ id: `x_${asker}`, asker, depth: 1, chain: [asker, "s"] });
  await turn({ kind: "agent", slug: "pr", exchange: ex("pr") });
  expect(maySteer(rt, "s", task)).toBe(true);
  await turn({ kind: "agent", slug: "ceo", exchange: ex("ceo") });
  expect(maySteer(rt, "s", task)).toBe(false);
  await turn({ kind: "agent", slug: "ceo", exchange: ex("ceo"), urgent: true });
  expect(maySteer(rt, "s", task)).toBe(false);
  store.require("s").agent.delegates = ["ceo"];
  expect(maySteer(rt, "s", task)).toBe(true);
});

test("a long turn whose start row is outside the window: the turn id from the newest row, the start from first sight", async () => {
  const window = [
    {
      seq: 900,
      type: "item/completed",
      createdAt: iso(60_000),
      scope: { kind: "turn", turnId: "u9" },
      data: { item: { id: "m9", type: "agentMessage", text: "still going" } },
    },
  ];
  const f = turnFacts(window as never);
  expect(f.turnId).toBe("u9");
  expect(f.turnStartedAt).toBeNull();
  const { rt, task, steers } = await world(window);
  holdLine(task, { key: "a", from: "pr", at: iso(0), summary: "x", text: "x" });
  await rt.checkDigestNudges(NOW);
  expect(steers).toHaveLength(0);
  await rt.checkDigestNudges(NOW + DIGEST_TURN_MS);
  expect(steers).toHaveLength(1);
  expect(task.nudgedTurn).toBe("u9");
});

test("a completed newest turn is not open: no nudge", () => {
  const rowsDesc = [
    {
      seq: 3,
      type: "turn/completed",
      createdAt: iso(DIGEST_TURN_MS),
      scope: { kind: "turn", turnId: "u1" },
    },
    {
      seq: 1,
      type: "turn/started",
      createdAt: iso(DIGEST_TURN_MS * 2),
      scope: { kind: "turn", turnId: "u1" },
    },
  ];
  expect(turnFacts(rowsDesc as never).turnId).toBeNull();
});
