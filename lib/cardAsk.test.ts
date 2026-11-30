import { describe, expect, test } from "bun:test";
import { cardAsk, cardLive, cardOutcome } from "./cardAsk.ts";
import { fakeRuntime } from "./fakes.ts";
import { tasksList } from "./ops.ts";
import type { Runtime } from "./runtime.ts";
import type { Task, TaskEntry } from "./types.ts";

const vm = (rendererId: string, data: unknown = {}, id = "pint_1", status = "pending") => ({
  id,
  status,
  origin: { kind: "plugin", pluginId: "vm", rendererId },
  payload: { kind: "plugin", title: "Save the login for portal.example-school.es", data },
});

describe("cardAsk: one line in the chat's language", () => {
  test("a login card names only the site's host", () => {
    const c = vm("secret-login", {
      site: "https://portal.example-school.es/login?token=abc",
      item: "School portal",
    });
    expect(cardAsk(c, "Russian")).toBe(
      "Сохрани логин для portal.example-school.es в 1Password — карточка ниже.",
    );
    expect(cardAsk(c, "Spanish")).toContain("Guarda el login de portal.example-school.es");
    expect(cardAsk(c, "English")).toBe(
      "Save the login for portal.example-school.es in 1Password: the card is below.",
    );
    expect(cardAsk(c, "Russian")).not.toContain("token");
  });

  test("other kinds, and an unknown language reads English", () => {
    expect(cardAsk(vm("secrets-connect"), "Russian")).toBe("Подключи 1Password — карточка ниже.");
    expect(cardAsk(vm("upload-approval"), "German")).toBe(
      "Approve the file upload: the card is below.",
    );
    expect(
      cardAsk(
        { payload: { kind: "approval", subject: { kind: "command", command: "rm -rf build" } } },
        "Russian",
      ),
    ).toBe("Нужно твоё разрешение: `rm -rf build` — карточка ниже.");
    expect(
      cardAsk(
        { payload: { kind: "user_question", questions: [{ prompt: "Which day?" }] } },
        "English",
      ),
    ).toBe("A question: Which day?. Answer in the card below.");
    expect(
      cardAsk(
        { origin: { kind: "plugin", pluginId: "x" }, payload: { kind: "plugin", title: "Pick" } },
        "Spanish",
      ),
    ).toBe("Una tarjeta te espera: Pick. Está abajo.");
  });
});

describe("cardOutcome", () => {
  test("pending waits; resolved, denied, cancelled and expired end it", () => {
    expect(cardOutcome({ status: "pending" })).toBeNull();
    expect(cardOutcome({ status: "resolving" })).toBeNull();
    expect(cardOutcome({ status: "resolved", resolution: { kind: "plugin_submitted" } })).toBe(
      "done",
    );
    expect(cardOutcome({ status: "resolved", resolution: { decision: "allow_once" } })).toBe(
      "done",
    );
    expect(cardOutcome({ status: "resolved", resolution: { decision: "deny" } })).toBe("declined");
    expect(cardOutcome({ status: "interrupted", statusReason: "timeout" })).toBe("expired");
    expect(cardOutcome({ status: "interrupted", statusReason: "user" })).toBe("declined");
    expect(cardOutcome({ status: "interrupted", statusReason: "thread-stopped" })).toBe(
      "cancelled",
    );
    expect(cardOutcome({ status: "resolved", resolution: { kind: "new_kind" } })).toBe("closed");
    expect(cardOutcome({ status: "weird" })).toBe("closed");
  });
});

describe("cardLive", () => {
  const task = { state: "needs_you", interactionId: "pint_1", needsDismissed: false };
  test("live while the task waits on this very card", () => {
    expect(cardLive({ cardId: "pint_1" }, task)).toBe(true);
    expect(cardLive({ cardId: "pint_0" }, task)).toBe(false);
    expect(cardLive({ cardId: "pint_1", cardOutcome: "done" }, task)).toBe(false);
    expect(cardLive({ cardId: "pint_1" }, { ...task, needsDismissed: true })).toBe(false);
    expect(cardLive({ cardId: "pint_1" }, { ...task, state: "running" })).toBe(false);
    expect(cardLive({}, task)).toBe(false);
  });
});

// A real sequence: the Connect card, the worker's STATUS: question "press the
// card", then the login card, then the user saves it.
describe("a worker's cards in the agent chat (B-078)", () => {
  async function setup() {
    const live = {
      pending: [] as unknown[],
      all: new Map<string, unknown>(),
    };
    const { rt, store } = await fakeRuntime({
      interactions: {
        list: async () => live.pending,
        get: async ({ interactionId }: { interactionId: string }) => {
          const c = live.all.get(interactionId);
          if (!c) throw new Error("not found");
          return c;
        },
      },
    });
    const task = {
      ref: "t1",
      title: "School portal: log in",
      state: "running",
      threadId: "thr_w",
      revision: 1,
      createdAt: "2026-11-30T12:00:00Z",
      startedAt: "2026-11-30T12:00:00Z",
      finishedAt: null,
      needsYou: null,
      computer: { place: "home" },
      brief: "Log in to the school portal.",
      where: { mode: "scratch" },
      kind: "task",
      modelLabel: "Opus",
      eventCursor: 0,
    } as unknown as Task;
    store.require("s").tasks.tasks.push(task);
    rt.roles.set("thr_w", { slug: "s", role: "worker", ref: "t1" });
    await store.append("s", {
      kind: "user",
      text: "Где карточка?",
      sender: { kind: "user" },
    } as never);
    return { rt, task, live };
  }
  const settle = (rt: Runtime) => rt.store.run("s", async () => undefined);
  const cardLines = (rt: Runtime) =>
    rt.store
      .view("s")
      .filter((e): e is TaskEntry => e.kind === "task" && !!(e as TaskEntry).cardId);
  // The view the page gets (tasks.list), so the test proves the card id reaches the UI.
  const view = (rt: Runtime) => tasksList(rt, "s").find((t) => t.ref === "t1");
  const pend = (live: { pending: unknown[]; all: Map<string, unknown> }, c: { id: string }) => {
    live.pending = [c];
    live.all.set(c.id, c);
  };

  test("each card is a line in Russian; it stays live under the worker's question and ends with its outcome", async () => {
    const { rt, task, live } = await setup();
    const connect = vm("secrets-connect", {}, "pint_c");
    pend(live, connect);
    rt.onInteractionPending({ id: "thr_w" } as never, connect as never);
    await settle(rt);
    let lines = cardLines(rt);
    expect(lines.map((e) => e.text)).toEqual(["Подключи 1Password — карточка ниже."]);
    expect(lines[0]?.link).toBeUndefined();
    expect(cardLive(lines[0] as TaskEntry, view(rt))).toBe(true);

    // The worker ends its turn with STATUS: question while the card waits.
    await (
      rt as unknown as { onWorkerOutcome: (s: string, t: Task, o: unknown) => Promise<void> }
    ).onWorkerOutcome("s", task, {
      turnId: "turn_1",
      status: "completed",
      text: "STATUS: question\nНажми Connect в карточке.",
      error: null,
      seq: 10,
      ranMs: 1000,
    });
    expect(task.needsYou?.interactionId).toBe("pint_c");
    // The card line is no longer the task's newest entry, and still live.
    const newest = rt.store.view("s").at(-1) as TaskEntry;
    expect(newest.cardId).toBeUndefined();
    expect(cardLive(cardLines(rt)[0] as TaskEntry, view(rt))).toBe(true);

    // Connect is done; the login card follows.
    live.all.set("pint_c", {
      ...connect,
      status: "resolved",
      resolution: { kind: "plugin_submitted" },
    });
    const login = vm("secret-login", { site: "https://portal.example-school.es" }, "pint_l");
    pend(live, login);
    rt.onInteractionPending({ id: "thr_w" } as never, login as never);
    await settle(rt);
    lines = cardLines(rt);
    expect(lines.map((e) => [e.cardId, e.cardOutcome ?? null])).toEqual([
      ["pint_c", "done"],
      ["pint_l", null],
    ]);
    expect(lines[1]?.text).toBe(
      "Сохрани логин для portal.example-school.es в 1Password — карточка ниже.",
    );
    expect(cardLive(lines[1] as TaskEntry, view(rt))).toBe(true);

    // The user saves the login.
    live.pending = [];
    live.all.set("pint_l", {
      ...login,
      status: "resolved",
      resolution: { kind: "plugin_submitted" },
    });
    await rt.checkInteractions("s");
    lines = cardLines(rt);
    expect(lines.map((e) => e.cardOutcome)).toEqual(["done", "done"]);
    expect(cardLive(lines[1] as TaskEntry, view(rt))).toBe(false);
  });

  test("a card that timed out reads so", async () => {
    const { rt, live } = await setup();
    const login = vm("secret-login", {}, "pint_x");
    pend(live, login);
    rt.onInteractionPending({ id: "thr_w" } as never, login as never);
    await settle(rt);
    live.pending = [];
    live.all.set("pint_x", { ...login, status: "interrupted", statusReason: "timeout" });
    await rt.checkInteractions("s");
    expect(cardLines(rt)[0]?.cardOutcome).toBe("expired");
  });

  test("the front desk is told the card is here in the chat", async () => {
    const { rt, live } = await setup();
    const login = vm("secret-login", { site: "https://portal.example-school.es" }, "pint_l");
    pend(live, login);
    rt.onInteractionPending({ id: "thr_w" } as never, login as never);
    await settle(rt);
    const built = (
      rt as unknown as { buildInput: (slug: string, o: unknown) => unknown }
    ).buildInput("s", {
      sender: { kind: "user" },
      replyToRef: null,
      attachments: [],
      key: "k1",
      wakeRef: null,
      text: "Где карточка?",
    });
    const text = JSON.stringify(built);
    expect(text).toContain("This chat shows each one right here");
    expect(text).toContain("- card · «School portal: log in» t1: Save the login in the card");
  });
});

test("a failed read of a card leaves its line for the next check", async () => {
  const { rt, store } = await fakeRuntime({
    interactions: {
      list: async () => [],
      get: async () => {
        throw new Error("network");
      },
    },
  });
  store.require("s").tasks.tasks.push({
    ref: "t1",
    title: "T",
    state: "running",
    threadId: "thr_w",
    revision: 2,
    needsYou: null,
  } as unknown as Task);
  await store.append("s", {
    kind: "task",
    task: "t1",
    thread: "thr_w",
    event: "needs_you",
    title: "T",
    model: "m",
    cardId: "pint_1",
  } as never);
  await rt.settleCards("s");
  const line = rt.store.view("s").find((e) => e.kind === "task") as TaskEntry;
  expect(line.cardOutcome).toBeUndefined();
});
