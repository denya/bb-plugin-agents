// After a host restart the ACP session came
// back in "default" mid-work and asked before every step, although the worker
// was spawned in auto. The plugin puts it back in auto and steers it on.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { modeDrifted } from "./permission.ts";
import { ACP_MODE_STEER } from "./runtime.ts";
import type { Task } from "./types.ts";

const CARD = {
  id: "pint_shell001",
  status: "pending",
  origin: { kind: "provider", providerId: "acp-antigravity" },
  payload: {
    kind: "approval",
    subject: { kind: "command", command: "gitleaks dir /repo --no-banner" },
    availableDecisions: null,
  },
};

const options = (value: string) => [
  {
    data: {
      kind: "bb/session-options",
      payload: { options: [{ id: "mode", category: "mode", type: "select", value }] },
    },
  },
];

async function world(reported: string, provider = "acp-antigravity") {
  const calls: Array<{ what: string; args: Record<string, unknown> }> = [];
  const push = (what: string) => async (a: Record<string, unknown>) => {
    calls.push({ what, args: a });
    return {};
  };
  const { rt } = await fakeRuntime(
    {
      get: async (a: Record<string, unknown>) => ({ id: a.threadId, environmentId: null }),
      events: { list: async () => options(reported) },
      update: push("update"),
      send: push("send"),
      interactions: { list: async () => [], resolve: push("resolve"), cancel: push("cancel") },
    },
    {
      providers: {
        list: async () => [],
        models: async () => ({
          models: [
            {
              id: "gemini-4-neon",
              model: "gemini-4-neon",
              sessionOptions: [
                {
                  id: "mode",
                  type: "select",
                  category: "mode",
                  values: [{ id: "default" }, { id: "accept-edits" }, { id: "auto" }],
                },
              ],
            },
          ],
        }),
      },
    },
  );
  rt.settings.workerPermissionMode = "auto";
  const task = {
    ref: "t_acpm01",
    title: "Audit",
    state: "running",
    threadId: "thr_w",
    provider,
    model: "gemini-4-neon",
    reasoning: "high",
    revision: 1,
    needsYou: null,
    createdAt: new Date().toISOString(),
  } as unknown as Task;
  rt.store.require("s").tasks.tasks.push(task);
  rt.roles.set("thr_w", { slug: "s", role: "worker", ref: task.ref });
  return { rt, task, calls };
}

test("a Neon worker back in default after a restart: mode set to auto, card cancelled, work steered on", async () => {
  const { rt, task, calls } = await world("default");
  rt.onInteractionPending({ id: "thr_w" } as never, CARD as never);
  await rt.store.run("s", async () => undefined);
  expect(calls.map((c) => c.what)).toEqual(["update", "cancel", "send"]);
  expect(calls[0]?.args).toMatchObject({ threadId: "thr_w", sessionOptions: { mode: "auto" } });
  expect(calls[2]?.args).toMatchObject({ threadId: "thr_w", mode: "steer-if-active" });
  expect(JSON.stringify(calls[2]?.args)).toContain(ACP_MODE_STEER.slice(0, 40));
  expect(task.state).toBe("running");
  // A second card within 5 min does not steer again: it goes the usual way.
  rt.onInteractionPending({ id: "thr_w" } as never, { ...CARD, id: "pint_shell002" } as never);
  await rt.store.run("s", async () => undefined);
  expect(calls.filter((c) => c.what === "send")).toHaveLength(1);
});

test("a worker already in auto, or on claude-code, keeps the usual card path", async () => {
  for (const [reported, provider] of [
    ["auto", "acp-antigravity"],
    ["default", "claude-code"],
  ] as const) {
    const { rt, calls } = await world(reported, provider);
    rt.onInteractionPending({ id: "thr_w" } as never, CARD as never);
    await rt.store.run("s", async () => undefined);
    expect(calls.filter((c) => c.what === "send" || c.what === "cancel")).toEqual([]);
  }
});

test("an ACP model with no auto mode of its own (acp-cursor: agent / plan / ask) is not steered", async () => {
  const { rt, calls } = await world("agent", "acp-cursor");
  (rt.sdk as unknown as { providers: { models: () => Promise<unknown> } }).providers.models =
    async () => ({
      models: [
        {
          id: "gemini-4-neon",
          model: "gemini-4-neon",
          sessionOptions: [
            {
              id: "mode",
              type: "select",
              category: "mode",
              values: [{ id: "agent" }, { id: "plan" }],
            },
          ],
        },
      ],
    });
  rt.onInteractionPending({ id: "thr_w" } as never, CARD as never);
  await rt.store.run("s", async () => undefined);
  expect(calls.filter((c) => c.what === "send" || c.what === "cancel")).toEqual([]);
});

test("modeDrifted: default or accept-edits under auto drifts; auto or unknown does not", () => {
  expect(modeDrifted("default", "auto")).toBe(true);
  expect(modeDrifted("accept-edits", "auto")).toBe(true);
  expect(modeDrifted("auto", "auto")).toBe(false);
  expect(modeDrifted(null, "auto")).toBe(false);
});
