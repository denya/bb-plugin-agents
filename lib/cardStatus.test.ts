// AGT-466 (SPEC v1, D-087): the plugin moves a carded work's status itself.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { type CardIo, setCardIo } from "./cardComment.ts";
import {
  briefCardKeys,
  type CardStatus,
  cardMovesSettled,
  moveCard,
  nextStatus,
  setStatusIo,
} from "./cardStatus.ts";
import { fakeRuntime } from "./fakes.ts";
import { newAgentJson } from "./store.ts";
import { closeTask, doneStep, startTask } from "./tasks.ts";

const board = new Map<string, string>();
const updates: { key: string; status: CardStatus }[] = [];
const comments: { key: string; body: string }[] = [];
const logs: string[] = [];
let failUpdates = false;
let shows = 0;

beforeEach(() => {
  board.clear();
  updates.length = comments.length = logs.length = shows = 0;
  failUpdates = false;
  const io: CardIo = {
    known: async (k) => {
      shows++;
      return board.has(k);
    },
    comment: async (key, body) => {
      comments.push({ key, body });
      return { ok: true, detail: "{}", id: `c${comments.length}` };
    },
  };
  setCardIo(io);
  setStatusIo({
    status: async (k) => {
      shows++;
      return board.get(k) ?? null;
    },
    setStatus: async (key, status) => {
      if (failUpdates) return { ok: false, detail: "bb tasks update failed" };
      updates.push({ key, status });
      board.set(key, status);
      return { ok: true, detail: status };
    },
  });
});
afterEach(async () => {
  await cardMovesSettled();
});

test("the rule table of SPEC v1 §2.2, brief keys, and a failed update logged once", async () => {
  for (const s of ["backlog", "todo", "in_review"])
    expect(nextStatus(s, "start")).toBe("in_progress");
  expect(nextStatus("in_progress", "start")).toBeNull();
  for (const s of ["backlog", "todo", "in_progress"])
    expect(nextStatus(s, "deliver")).toBe("in_review");
  expect(nextStatus("in_review", "deliver")).toBeNull();
  for (const s of ["backlog", "todo", "in_progress", "in_review"])
    expect(nextStatus(s, "accept")).toBe("done");
  for (const e of ["start", "deliver", "accept"] as const) {
    expect(nextStatus("done", e)).toBeNull();
    expect(nextStatus("canceled", e)).toBeNull();
    expect(nextStatus(null, e)).toBeNull();
  }
  // Brief keys: distinct, none inside a path, none past the cap.
  expect(briefCardKeys("Do AGT-466 per the spec; see AGT-466 again.")).toEqual(["AGT-466"]);
  expect(briefCardKeys("Fix AGT-1, per D-087, in UTF-8.")).toEqual(["AGT-1", "D-087", "UTF-8"]);
  expect(briefCardKeys("No key here.")).toEqual([]);
  expect(briefCardKeys("a path x-AGT-5-y is no key")).toEqual([]);
  expect(briefCardKeys("A-1 B-2 C-3 D-4 E-5 F-6")).toEqual([]);
  // A failed update never throws and logs one line naming card, event and error.
  board.set("AGT-1", "todo");
  failUpdates = true;
  const out = await moveCard("AGT-1", "start", (l) => logs.push(l));
  expect(out).toBeNull();
  expect(logs).toEqual(["card AGT-1 start: bb tasks update failed"]);
  expect(board.get("AGT-1")).toBe("todo");
});

async function world() {
  const models = async () => ({
    models: [{ id: "m-1", model: "m-1", displayName: "M", isDefault: true }],
    modelLoadError: null,
  });
  const { rt } = await fakeRuntime({}, { providers: { models, list: async () => [] } });
  rt.settings = { ...rt.settings, maxWorkers: 0 };
  await rt.store.create(newAgentJson({ slug: "ops", name: "Ops" }), "");
  return rt;
}
const brief = {
  title: "Work",
  brief: "Do it.",
  kind: "text" as const,
  provider: "claude-code",
  model: "m-1",
  where: { mode: "scratch" as const },
};
type Rt = Awaited<ReturnType<typeof world>>;

async function lifecycle(rt: Rt, card: string | undefined, text = brief.brief) {
  await startTask(rt, "ops", { ...brief, brief: text, ...(card ? { card } : {}) });
  const task = rt.store.require("ops").tasks.tasks.at(-1);
  if (!task) throw new Error("no task");
  const at = async (event: "started" | "result" | "review" | "failed") => {
    await rt.taskEntry("ops", task, event, `${task.ref}:${task.revision}:${event}`);
    await cardMovesSettled();
  };
  return { task, at };
}

test("start → In Progress, result → In Review, close of delivered work → Done; replay makes no call", async () => {
  const rt = await world();
  board.set("AGT-7", "todo");
  const { task, at } = await lifecycle(rt, "AGT-7");
  expect(task.boardCard).toBe("AGT-7");
  await at("started");
  expect(board.get("AGT-7")).toBe("in_progress");
  await at("started"); // the same event key again: no entry, no call
  expect(updates.length).toBe(1);
  task.state = "done";
  task.result = { status: "done", text: "ok", turnId: null };
  await at("result");
  expect(board.get("AGT-7")).toBe("in_review");
  await closeTask(rt, "ops", task.ref);
  await cardMovesSettled();
  expect(board.get("AGT-7")).toBe("done");
  expect(updates.map((u) => u.status)).toEqual(["in_progress", "in_review", "done"]);
  // Done on the user's step card (AGT-442) accepts the work too.
  board.set("AGT-6", "in_progress");
  const step = await lifecycle(rt, "AGT-6");
  step.task.state = "needs_you";
  step.task.needsYou = { type: "step", text: "Pay the fee." } as NonNullable<
    typeof step.task.needsYou
  >;
  await doneStep(rt, "ops", step.task.ref);
  await cardMovesSettled();
  expect(board.get("AGT-6")).toBe("done");
});

test("failed work and its close leave the status; a hand move stands until the next event", async () => {
  const rt = await world();
  board.set("AGT-8", "in_progress");
  const { task, at } = await lifecycle(rt, "AGT-8");
  board.set("AGT-8", "backlog"); // moved by hand
  task.state = "failed";
  await at("failed");
  await closeTask(rt, "ops", task.ref);
  await cardMovesSettled();
  expect(updates).toEqual([]);
  expect(board.get("AGT-8")).toBe("backlog");
});

test("a review work on a Done card makes no status call; new work on In Review is rework", async () => {
  const rt = await world();
  board.set("AGT-9", "done");
  const { task, at } = await lifecycle(rt, "AGT-9");
  await at("started");
  task.state = "review";
  await at("review");
  await closeTask(rt, "ops", task.ref);
  await cardMovesSettled();
  expect(updates).toEqual([]);
  expect(board.get("AGT-9")).toBe("done");
  // New work on an In Review card is rework: In Progress.
  board.set("AGT-10", "in_review");
  const rework = await lifecycle(rt, "AGT-10");
  await rework.at("started");
  expect(board.get("AGT-10")).toBe("in_progress");
});

test("a brief naming one known key links the card and posts the REQUEST; two keys or an unknown one link none", async () => {
  const rt = await world();
  board.set("AGT-11", "todo");
  board.set("AGT-12", "todo");
  const one = await lifecycle(rt, undefined, "Do AGT-11 per its spec.");
  expect(one.task.boardCard).toBe("AGT-11");
  expect(comments.some((c) => c.key === "AGT-11" && c.body.includes("REQUEST"))).toBe(true);
  const two = await lifecycle(rt, undefined, "Do AGT-11 and AGT-12.");
  expect(two.task.boardCard).toBeUndefined();
  const withNoise = await lifecycle(rt, undefined, "Do AGT-11 per D-087 in UTF-8.");
  expect(withNoise.task.boardCard).toBe("AGT-11");
  const unknown = await lifecycle(await world(), undefined, "Do XYZ-404.");
  expect(unknown.task.boardCard).toBeUndefined();
  expect(unknown.task.state).toBe("queued");
});

test("no card: no bb tasks call for any event", async () => {
  const rt = await world();
  const { task, at } = await lifecycle(rt, undefined);
  await at("started");
  task.state = "done";
  await at("result");
  await closeTask(rt, "ops", task.ref);
  await cardMovesSettled();
  expect(shows).toBe(0);
  expect(updates).toEqual([]);
});

test("the user's reply on a carded work goes into the card once as DECISION, verbatim", async () => {
  const rt = await world();
  rt.holdMs = 60_000;
  board.set("AGT-13", "in_review");
  const { task } = await lifecycle(rt, "AGT-13");
  comments.length = 0;
  const words = "Принято, выпускай.\nИ закрой карточку.";
  const send = { clientKey: "k1", text: words, attachments: [], replyTo: task.ref };
  await rt.chatSend("ops", { ...send, sender: { kind: "user" } });
  await rt.chatSend("ops", { ...send, sender: { kind: "user" } }); // same client key: no repeat
  await Bun.sleep(0);
  const decisions = comments.filter((c) => c.key === "AGT-13" && c.body.startsWith("DECISION"));
  expect(decisions.length).toBe(1);
  expect(decisions[0]?.body).toContain("> Принято, выпускай.\n> И закрой карточку.");
  rt.dispose?.();
});
