import { expect, test } from "bun:test";
import { markTainted, threadTextRefusal } from "./ask.ts";
import { exchangeRefusal } from "./exchange.ts";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { probeWakeRefusal, routineRefusal } from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import { firstRefusal } from "./toolGate.ts";
import { turnAuthority } from "./turnAuthority.ts";
import type { Task } from "./types.ts";

const slug = "s";
const routineRef = "t_aaaaaa";
const probeRef = "t_bbbbbb";
const routedRef = "t_cccccc";
const outside = { authorised: ["publish this"] };

function beforeExtraction(rt: Runtime, tool: string, args: Record<string, unknown> = {}) {
  const asStart = { authorised: args.authorised };
  return firstRefusal([
    ["exchange", () => exchangeRefusal(rt, slug, tool, args)],
    ["probe-wake", () => probeWakeRefusal(rt, slug, tool, args)],
    ["routine", () => routineRefusal(rt, slug, tool, args)],
    ["thread-text", () => threadTextRefusal(rt, slug, tool, args)],
    [
      "tell-authorised",
      () =>
        tool === "agents_task_tell" && Array.isArray(args.authorised) && args.authorised.length
          ? (exchangeRefusal(rt, slug, "agents_task_start", asStart) ??
            probeWakeRefusal(rt, slug, tool, args) ??
            routineRefusal(rt, slug, "agents_task_start", asStart) ??
            threadTextRefusal(rt, slug, "agents_task_start", asStart))
          : null,
    ],
  ]);
}

test("front-desk authority keeps the decision and first refusal across turn origins", async () => {
  const { rt, store } = await fakeRuntime({});
  const agent = store.require(slug);
  agent.tasks.tasks.push(
    { ref: routineRef, routine: { id: "routine" } } as Task,
    { ref: probeRef, routine: { id: "probe", probe: true } } as Task,
    { ref: routedRef, route: {} } as Task,
  );
  const ownerEntry = await userTurn(store);
  const peerEntry = await userTurn(store);
  const peer = store.entry(slug, peerEntry);
  if (peer?.kind !== "user") throw new Error("Missing test entry");
  peer.sender = {
    kind: "agent",
    slug: "peer",
    exchange: {
      id: "ask",
      asker: "peer",
      depth: 1,
      chain: ["peer", slug],
      origin: "agent",
      tainted: true,
    },
  };

  const cases = [
    [ownerEntry, "agents_task_start", outside, null],
    [peerEntry, "agents_task_start", outside, "exchange"],
    [`wake:${probeRef}:1`, "agents_task_start", outside, "probe-wake"],
    [`wake:${probeRef}:1`, "agents_task_tell", { ref: probeRef, ...outside }, "tell-authorised"],
    [`wake:${probeRef}:1`, "agents_task_tell", { ref: probeRef }, null],
    [`wake:${routineRef}:1`, "agents_task_start", { model: "test" }, "routine"],
    [`wake:${routineRef}:1`, "agents_task_start", {}, null],
    [`wake:${routedRef}:1`, "agents_ask", {}, "thread-text"],
    [`wake:${routedRef}:1`, "agents_task_tell", outside, "tell-authorised"],
    [null, "agents_ask", {}, null],
  ] as const;
  for (const [entry, tool, args, expected] of cases) {
    startTurn(agent.agent.frontDesk, entry);
    const old = beforeExtraction(rt, tool, args);
    expect(old?.code ?? null).toBe(expected);
    expect(turnAuthority(rt, slug, tool, args)).toEqual(old);
  }
  startTurn(agent.agent.frontDesk, ownerEntry);
  markTainted(rt, slug);
  const old = beforeExtraction(rt, "agents_task_start", outside);
  expect(old?.code).toBe("thread-text");
  expect(turnAuthority(rt, slug, "agents_task_start", outside)).toEqual(old);
});
