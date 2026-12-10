// Agents run in auto mode; an approval
// prompt is a bug. Reproduces Security's stuck card (pint_xxxxxxxxxx: Neon
// desk, tool_use agents_find, accept-edits) and checks that an ACP agent may
// start a worker on another provider when a clean request names it.

import { expect, test } from "bun:test";
import { exchangeRefusal, setReturnScheduler } from "./exchange.ts";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { spawnModeFor } from "./permission.ts";
import { ownToolCard } from "./runtime.ts";
import { newAgentJson } from "./store.ts";
import type { NoticeEntry, Task, UserEntry } from "./types.ts";

const CARD = {
  id: "pint_xxxxxxxxxx",
  status: "pending",
  origin: { kind: "provider", providerId: "acp-antigravity" },
  payload: {
    kind: "approval",
    subject: { kind: "tool_use", itemId: "da526b8e44-i2", tool: "agents_find" },
    reason: null,
    availableDecisions: ["allow_once", "deny"],
  },
};

async function world() {
  const resolves: Array<Record<string, unknown>> = [];
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({ id: a.threadId, environmentId: null }),
    interactions: {
      list: async () => [],
      resolve: async (a: Record<string, unknown>) => {
        resolves.push(a);
        return {};
      },
    },
  });
  const notices = () =>
    rt.store.view("s").filter((e): e is NoticeEntry => e.kind === "notice") as NoticeEntry[];
  return { rt, resolves, notices };
}

test("Security's card: an ACP card for the plugin's own agents_find in a desk is allowed at once, no notice", async () => {
  const { rt, resolves, notices } = await world();
  rt.onInteractionPending({ id: "thr_fd" } as never, CARD as never);
  await rt.store.run("s", async () => undefined);
  expect(resolves).toEqual([
    {
      threadId: "thr_fd",
      interactionId: "pint_xxxxxxxxxx",
      resolution: { decision: "allow_once", grantedPermissions: null },
    },
  ]);
  expect(notices()).toEqual([]);
});

test("AGT-314 native approvals are declined in the front desk and untouched in ordinary threads", async () => {
  const { rt, resolves, notices } = await world();
  const native = {
    ...CARD,
    payload: { ...CARD.payload, subject: { kind: "command", command: "pwd" } },
  };
  rt.onInteractionPending({ id: "thr_fd" } as never, native as never);
  await rt.store.run("s", async () => undefined);
  expect(resolves).toEqual([
    {
      threadId: "thr_fd",
      interactionId: CARD.id,
      resolution: { decision: "deny" },
    },
  ]);
  expect(notices()).toEqual([]);
  rt.onInteractionPending({ id: "thr_plain" } as never, native as never);
  await rt.store.run("s", async () => undefined);
  expect(resolves).toHaveLength(1);
});

test("the same in a worker thread: the work does not wait on the user", async () => {
  const { rt, resolves } = await world();
  const task = {
    ref: "t_acpw01",
    title: "Audit",
    state: "running",
    threadId: "thr_w",
    revision: 1,
    needsYou: null,
    createdAt: new Date().toISOString(),
  } as unknown as Task;
  rt.store.require("s").tasks.tasks.push(task);
  rt.roles.set("thr_w", { slug: "s", role: "worker", ref: task.ref });
  rt.onInteractionPending({ id: "thr_w" } as never, CARD as never);
  await rt.store.run("s", async () => undefined);
  expect(resolves).toHaveLength(1);
  expect(task.state).toBe("running");
  expect(task.needsYou).toBeNull();
});

test("only the plugin's own tools from a provider: a shell command or a plugin card is not allowed here", () => {
  expect(ownToolCard(CARD)).toBe(true);
  const shell = {
    ...CARD,
    payload: { ...CARD.payload, subject: { kind: "command", command: "rm -rf x" } },
  };
  expect(ownToolCard(shell)).toBe(false);
  const other = {
    ...CARD,
    payload: { ...CARD.payload, subject: { kind: "tool_use", tool: "browser_fill_secret" } },
  };
  expect(ownToolCard(other)).toBe(false);
  expect(ownToolCard({ ...CARD, origin: { kind: "plugin" } })).toBe(false);
});

test("an ACP desk runs in Antigravity's own auto mode; a Claude desk keeps the setting", async () => {
  const { rt } = await world();
  expect(rt.deskMode("acp-antigravity")).toBe("auto");
  expect(rt.deskMode("claude-code")).toBe(rt.settings.frontDeskPermissionMode);
  const sdk = {
    providers: {
      list: async () => [
        { id: "acp-antigravity", capabilities: { permissionModes: ["accept-edits", "full"] } },
      ],
      models: async () => ({
        models: [
          {
            id: "gemini-4-neon",
            model: "gemini-4-neon",
            isDefault: true,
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
  };
  const fit = await spawnModeFor(
    { sdk, primaryHostId: "host_1" } as never,
    "acp-antigravity",
    "gemini-4-neon",
    rt.deskMode("acp-antigravity"),
  );
  expect(fit).toEqual({ permissionMode: "accept-edits", sessionOptions: { mode: "auto" } });
});

test("a Neon agent asked cleanly may start an Opus worker on claude-code; a say-begun request may not", async () => {
  const { rt } = await fakeRuntime({});
  setReturnScheduler(() => undefined);
  for (const slug of ["lead", "security"])
    await rt.store.create(newAgentJson({ slug, name: slug }), "Rules.");
  rt.store.require("security").agent.model = {
    provider: "acp-antigravity",
    model: "gemini-4-neon",
    reasoning: "high",
  };
  const turn = async (origin?: "say") => {
    const e = (await rt.store.append("security", {
      kind: "user",
      text: "Audit the release diff",
      clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "x")}`,
      sender: {
        kind: "agent",
        slug: "lead",
        exchange: {
          id: "x_audit1",
          asker: "lead",
          depth: 1,
          chain: ["lead", "security"],
          ...(origin ? { origin } : {}),
        },
      },
      replyTo: null,
      attachments: [],
      delivery: "sent",
      queuedMessageId: null,
      messageSequence: 1,
      intentSeq: 0,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
    })) as UserEntry;
    startTurn(rt.store.require("security").agent.frontDesk, e.id);
  };
  const opus = { provider: "claude-code", model: "claude-opus-5-5", reasoning: "high" };
  await turn();
  expect(exchangeRefusal(rt, "security", "agents_task_start", opus)).toBeNull();
  await turn("say");
  expect(exchangeRefusal(rt, "security", "agents_task_start", opus)).toContain(
    "only the user picks",
  );
  // AGT-444 (C): another agent's request never proposes a continuation.
  expect(exchangeRefusal(rt, "security", "agents_propose_continuation", {})).toContain(
    "only on the user's own message",
  );
});
