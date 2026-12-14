// B-165: the front desk on a model at its usage limit. The failed message is
// answered again by its id on the next free model of the fallback row, with
// one line and no Retry click; once per turn; back on its own model after the
// reset. W5, the front-desk half: a provider's approval card in the agent's
// own work goes to its own front desk, which decides it; denied at 20 min.

import { expect, test } from "bun:test";
import { fakeRuntime, tick, waitFor } from "./fakes.ts";
import { answerQuestion, CARD_DENY_MS, escalateQuestions } from "./questionRoute.ts";
import type { TurnOutcome } from "./turns.ts";
import type { NoticeEntry, Task, UserEntry } from "./types.ts";

type DeskOutcome = (
  slug: string,
  threadId: string,
  o: TurnOutcome,
  who: { solicited: boolean; mixed: boolean; turnEntryId?: string | null },
) => Promise<void>;

async function desk() {
  const sends: Array<Record<string, unknown>> = [];
  const made = await fakeRuntime(
    {
      queuedMessages: { list: async () => [] },
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: "idle",
        queuedMessageCount: 0,
      }),
      send: async (a: Record<string, unknown>) => {
        sends.push(a);
        return { ok: true, delivery: "sent", messageSequence: sends.length };
      },
    },
    {
      providers: {
        list: async () => [{ id: "claude-code", available: true }],
        models: async () => ({
          models: ["model-a", "model-b"].map((model) => ({ model, id: model, displayName: model })),
        }),
      },
    },
  );
  const { rt } = made;
  // The desk runs on claude-code/model-a; its row falls to model-b on the same provider.
  rt.settings.frontDeskModel = "model-a";
  rt.settings.fallbackChain = "claude-code/model-a, claude-code/model-b, codex";
  const busy = rt as unknown as { awaiting: Map<string, number> };
  await rt.chatSend("s", {
    clientKey: `ck_${"1".padStart(16, "0")}`,
    text: "check the deploy",
    attachments: [],
    replyTo: null,
    sender: { kind: "user" },
  });
  const entry = rt.store.view("s").find((e): e is UserEntry => e.kind === "user") as UserEntry;
  const onDesk = (rt as unknown as { onFrontDeskOutcome: DeskOutcome }).onFrontDeskOutcome.bind(rt);
  const fail = (turnId: string, error: string) =>
    rt.store.run("s", () =>
      onDesk("s", "thr_fd", { turnId, status: "failed", text: "", error, seq: 10 } as TurnOutcome, {
        solicited: true,
        mixed: false,
        turnEntryId: entry.id,
      }),
    );
  const notices = () =>
    rt.store.view("s").filter((e): e is NoticeEntry => e.kind === "notice") as NoticeEntry[];
  return { rt, sends, entry, fail, notices, busy };
}

const LIMIT = "You've hit your model-a limit · resets 3pm";

test("a front-desk limit: the failed message is sent again on the fallback model, no Retry", async () => {
  const { rt, sends, entry, fail, notices, busy } = await desk();
  expect(sends).toHaveLength(1);
  expect(sends[0]?.model).toBe("model-a");
  busy.awaiting.clear();
  await fail("u1", LIMIT);
  await waitFor(() => sends.length === 2);
  expect(sends[1]?.model).toBe("model-b");
  // The same message, by its id.
  expect(JSON.stringify(sends[1]?.input)).toContain(entry.clientKey);
  expect(notices().some((n) => n.action === "retry-front-desk")).toBe(false);
  expect(notices().at(-1)?.text).toContain("answers on model-b");
  const book = JSON.parse(await Bun.file(`${rt.store.root}/limits.json`).text());
  expect(book["claude-code/model-a"]).toBeGreaterThan(Date.now());
  expect(rt.deskModel("s", null).model).toBe("model-b");
});

test("once per turn: a second limit on the same message shows Retry; after the reset the desk is back on its own model", async () => {
  const { rt, sends, fail, notices, busy } = await desk();
  busy.awaiting.clear();
  await fail("u1", LIMIT);
  await waitFor(() => sends.length === 2);
  busy.awaiting.clear();
  await fail("u2", "You've hit your model-b limit");
  await tick(5);
  expect(sends).toHaveLength(2);
  expect(notices().at(-1)?.action).toBe("retry-front-desk");
  // The reset passes: the cached book expires and the desk returns.
  for (const k of Object.keys(rt.limitCache)) rt.limitCache[k] = Date.now() - 1;
  expect(rt.deskModel("s", null).model).toBe("model-a");
});

test("a failure that is not a limit keeps today's Retry notice", async () => {
  const { sends, fail, notices, busy } = await desk();
  busy.awaiting.clear();
  await fail("u1", "Internal error");
  await tick(5);
  expect(sends).toHaveLength(1);
  expect(notices().at(-1)?.action).toBe("retry-front-desk");
});

// ----- W5, the front-desk half ---------------------------------------------

async function cardWorld() {
  const resolves: Array<Record<string, unknown>> = [];
  const pushes: string[] = [];
  const { rt } = await fakeRuntime(
    {
      get: async (a: Record<string, unknown>) => ({ id: a.threadId, status: "idle" }),
      send: async () => ({ delivery: "sent", messageSequence: 1 }),
      interactions: {
        list: async () => [],
        get: async () => ({ payload: { availableDecisions: ["allow_once", "deny"] } }),
        resolve: async (a: Record<string, unknown>) => {
          resolves.push(a);
          return {};
        },
      },
      queuedMessages: { list: async () => [], delete: async () => ({}) },
    },
    {
      plugins: {
        callRpc: async (a: { method: string; input: { body: string } }) => {
          if (a.method === "notifications.send") pushes.push(a.input.body);
          return { ok: true };
        },
      },
    },
  );
  rt.settings.notifyNeedsYou = true;
  const wakes: string[] = [];
  rt.sendWake = async (_s: string, t: Task, tag?: string) => {
    wakes.push(`${t.ref}:${tag ?? ""}`);
  };
  const task = {
    ref: "t_ownw51",
    revision: 1,
    title: "Fix the build",
    kind: "code",
    state: "running",
    threadId: "thr_w",
    eventCursor: 0,
    wake: false,
    brief: "b",
    model: "m",
    modelLabel: "M",
    provider: "claude-code",
    reasoning: null,
    authorised: [],
    needsYou: null,
    result: null,
    createdAt: new Date().toISOString(),
  } as unknown as Task;
  rt.store.require("s").tasks.tasks.push(task);
  rt.roles.set("thr_w", { slug: "s", role: "worker", ref: task.ref });
  const card = (origin: string | null, command = "bun test lib") => {
    rt.onInteractionPending(
      { id: "thr_w" } as never,
      {
        id: "int_1",
        status: "pending",
        origin: origin ? { kind: origin } : null,
        payload: {
          kind: "approval",
          availableDecisions: ["allow_once", "deny"],
          reason: null,
          subject: {
            kind: "command",
            command,
            cwd: null,
            itemId: "i1",
            actions: [],
          },
        },
      } as never,
    );
  };
  return { rt, task, wakes, resolves, pushes, card };
}

test("W5 desk half: a provider card of the agent's own work goes to its front desk, which allows it; no push", async () => {
  const { rt, task, wakes, resolves, pushes, card } = await cardWorld();
  card("provider");
  await waitFor(() => wakes.length === 1);
  expect(wakes[0]).toBe("t_ownw51:card");
  expect(task.needsYou?.askedOf).toBe("s");
  expect(pushes).toEqual([]);
  const held = rt.store.require("s").exchanges.questions ?? [];
  expect(held).toHaveLength(1);
  const id = held[0]?.id as string;
  expect(rt.store.require("s").exchanges.questions?.[0]?.owner).toBe("s");
  const out = await answerQuestion(rt, "s", { id, decision: "allow", answer: "tests only" });
  expect(out.state).toBe("answered");
  expect(resolves[0]).toMatchObject({
    interactionId: "int_1",
    resolution: { decision: "allow_once" },
  });
  expect(task.state).toBe("running");
});

test("W5 desk half: unanswered for 20 min the card is denied; a plugin card stays the user's", async () => {
  const w = await cardWorld();
  w.card("provider");
  await waitFor(() => w.wakes.length === 1);
  await w.rt.store.run("s", () => escalateQuestions(w.rt, "s", Date.now() + CARD_DENY_MS + 1));
  expect(w.resolves[0]).toMatchObject({ resolution: { decision: "deny" } });
  expect(w.pushes).toEqual([]);

  const p = await cardWorld();
  p.card("plugin");
  await waitFor(() => p.task.state === "needs_you" && p.pushes.length === 1);
  expect(p.wakes).toEqual([]);
  expect(p.task.needsYou?.askedOf).toBeUndefined();
  expect(p.pushes).toHaveLength(1);
});

for (const command of [
  "rm -rf ~/Library/CloudStorage/GoogleDrive/client-folder",
  "cd ~/Documents && rm -rf clients",
  'bash -c "rm -rf ~/Documents/clients"',
  "echo start\nrm -rf ~/Documents/clients",
  "git push public main",
]) {
  test(`W5 desk half / AGT-270: an allow of a ban card goes to the user (${command.split("\n").join(" ")})`, async () => {
    const w = await cardWorld();
    w.card("provider", command);
    await waitFor(() => w.wakes.length === 1);
    const id = w.rt.store.require("s").exchanges.questions?.[0]?.id as string;
    const out = await answerQuestion(w.rt, "s", { id, decision: "allow" });
    expect(out.state).toContain("only the user");
    expect(w.resolves).toEqual([]);
    expect(w.pushes).toHaveLength(1);
  });
}

test("desk credit chain survives pending dispatch, fences stale turns and keeps its worker", async () => {
  const { rt, entry, busy, notices } = await desk();
  const spawned: Record<string, unknown>[] = [];
  const fd = rt.store.require("s").agent.frontDesk;
  rt.settings.fallbackChain =
    "claude-code/model-a, other/gemini-4-neon, claude-code/model-a, codex/gpt-6.3-astra";
  rt.settings.frontDeskReasoning = "low";
  Object.assign(rt.sdk.providers, {
    list: async () =>
      ["claude-code", "other", "codex"].map((id) => ({
        id,
        available: true,
        capabilities: { permissionModes: ["auto", "full", "accept-edits"] },
      })),
    models: async () => ({
      models: ["model-a", "gemini-4-neon", "gpt-6.3-astra"].map((model) => ({
        model,
        id: model,
        displayName: model,
        sessionOptions: [],
      })),
    }),
  });
  Object.assign(rt.sdk.threads, {
    list: async () => [],
    get: async ({ threadId }: { threadId: string }) => ({
      id: threadId,
      status: "idle",
      providerId: threadId === "thr_fd" ? "claude-code" : threadId === "next1" ? "other" : "codex",
      queuedMessageCount: 0,
    }),
    spawn: async (a: Record<string, unknown>) => {
      spawned.push(a);
      return { id: `next${spawned.length}`, providerId: a.providerId };
    },
  });
  rt.store.require("s").tasks.tasks.push({
    turn: entry.id,
    ref: "t_abc123",
    state: "running",
    title: "Existing",
    brief: "Check",
    kind: "text",
    revision: 1,
    attachments: [],
    sources: [],
    where: { mode: "scratch" },
  } as unknown as Task);
  const onDesk = (rt as unknown as { onFrontDeskOutcome: DeskOutcome }).onFrontDeskOutcome.bind(rt);
  const fail = (id: string, seq: number) =>
    rt.store.run("s", () =>
      onDesk(
        "s",
        id,
        {
          turnId: `t${seq}`,
          status: "failed",
          text: "",
          error: "Your AI credits balance is too low to continue.",
          seq,
        },
        { solicited: true, mixed: false, turnEntryId: entry.id },
      ),
    );
  busy.awaiting.clear();
  await fail("thr_fd", 900);
  await rt.store.run("s", () => rt.drainOutbox("s", false));
  await waitFor(() => fd.threadId === "next1");
  expect(fd.eventCursor).toBe(0);
  await fail("thr_fd", 901);
  expect(fd.eventCursor).toBe(0);
  await fail("next1", 4);
  await waitFor(() => fd.threadId === "next2");
  await fail("next1", 4);
  expect(spawned.map((a) => a.model)).toEqual(["gemini-4-neon", "gpt-6.3-astra"]);
  expect(spawned[1]?.reasoningLevel).toBe("low");
  expect(JSON.stringify(spawned[1]?.input)).toContain(entry.clientKey);
  expect(JSON.stringify(spawned[1]?.input)).toContain("t_abc123");
  await fail("next2", 2);
  await fail("next2", 2);
  expect(notices().filter((n) => n.action === "retry-front-desk")).toHaveLength(1);
  expect(notices().filter((n) => n.text.includes("answers on"))).toHaveLength(2);
});

test("a credit failure on a result wake moves that same wake once to a new provider", async () => {
  const { rt, busy } = await desk();
  busy.awaiting.clear();
  const task = {
    ref: "t_abc123",
    revision: 2,
    state: "done",
    title: "Result",
    brief: "Check",
    result: { status: "done", text: "Ready", turnId: "done" },
  } as unknown as Task;
  rt.store.require("s").tasks.tasks = [task];
  const spawns: Record<string, unknown>[] = [];
  Object.assign(rt.sdk.threads, {
    list: async () => [],
    spawn: async (a: Record<string, unknown>) => {
      spawns.push(a);
      return { id: "replacement", providerId: "codex" };
    },
  });
  Object.assign(rt.sdk.providers, {
    list: async () => [
      { id: "codex", available: true, capabilities: { permissionModes: ["accept-edits"] } },
    ],
    models: async () => ({
      models: [{ model: "model-c", id: "model-c", displayName: "model-c", sessionOptions: [] }],
    }),
  });
  rt.settings.fallbackChain = "claude-code/model-a,codex/model-c";
  await rt.sendWake("s", task, "card");
  const key = "wake:t_abc123:2:card";
  expect(task.wakeDelivery?.key).toBe(key);
  busy.awaiting.clear();
  const onDesk = (rt as unknown as { onFrontDeskOutcome: DeskOutcome }).onFrontDeskOutcome.bind(rt);
  await rt.store.run("s", () =>
    onDesk(
      "s",
      "thr_fd",
      {
        turnId: "failed",
        status: "failed",
        errorCategory: "insufficient-credits",
        error: null,
        text: "",
        seq: 44,
      },
      { solicited: true, mixed: false, turnEntryId: key },
    ),
  );
  await rt.store.run("s", () => rt.drainOutbox("s", false));
  expect(spawns).toHaveLength(1);
  expect(JSON.stringify(spawns[0]?.input)).toContain(key);
  expect(task.wakeDelivery?.key).toBe(key);
  expect(rt.store.require("s").agent.frontDesk.threadId).toBe("replacement");
});
