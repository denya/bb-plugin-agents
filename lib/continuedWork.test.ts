import { afterEach, expect, test } from "bun:test";
import { giveResult } from "./after.ts";
import { cardIo, setCardIo } from "./cardComment.ts";
import { ask } from "./exchange.ts";
import { userTurn } from "./fakes.ts";
import { A, B, CARD, handoffWorld, receive, work } from "./handoffWorld.ts";
import { Store } from "./store.ts";
import { deliverHeld, retryTask, startTask, tellTask } from "./tasks.ts";
import type { Task } from "./types.ts";
import * as workBrief from "./workBrief.ts";

const original = cardIo();
afterEach(() => setCardIo(original));
async function setup() {
  const w = await handoffWorld();
  const { rt, store } = w;
  const id = await userTurn(store, A, "Link.");
  const turn = await userTurn(store, A, "Original order.");
  await store.patch(A, turn, { replyEntry: id });
  const { ref } = await startTask(rt, A, { ...work, brief: "First step." });
  const task = store.task(A, ref) as Task;
  Object.assign(task, {
    state: "done",
    threadId: "thr_old",
    hostId: "remote",
    result: { status: "done", text: "Prior result." },
  });
  rt.planWhere = async () => ({
    projectId: "proj_other",
    environment: { type: "host", hostId: "remote", workspace: { type: "personal" } },
  });
  const sent: string[][] = [];
  Object.assign(rt.sdk.threads, {
    send: async ({ input }: { input: { text: string }[] }) => {
      sent.push(input.map((i) => i.text));
      return { delivery: "sent", messageSequence: 1 };
    },
  });
  return { ...w, task, ref, sent };
}

test("[S3] red an idle retry of a saved remote work includes the full linked dialogue", async () => {
  const { rt, task, sent, ref } = await setup();
  Reflect.deleteProperty(task, "briefParts");
  const linked = "Earlier. ".repeat(4500);
  if (!task.dialogue) throw new Error("Missing dialogue");
  task.dialogue.entries = [{ entryId: "e_first", text: linked }];
  await retryTask(rt, A, ref);
  expect(sent).toHaveLength(1);
  const first = sent[0]?.[0] ?? "";
  expect(first).toStartWith("Try again: ");
  expect(first.includes(linked)).toBe(true);
  expect(first).toContain("Original order.");
});

test("[S3] red a provider move and queued edit preserve the new and earlier work after reload", async () => {
  const { rt, ref, store, task, root } = await setup();
  rt.settings.defaultWorkerProvider = "codex";
  rt.spawnWorker = async () => null;
  const next = `More ${"w".repeat(28000)} End.`;
  await userTurn(store, A, next);
  await tellTask(rt, A, { ref, message: "Move.", mode: "queue" });
  expect(task.provider).toBe("codex");
  await userTurn(store, A, "One more.");
  await tellTask(rt, A, { ref, message: "Keep all.", mode: "queue" });
  const reopened = new Store(root);
  await reopened.loadAll();
  const saved = reopened.task(A, ref) as Task;
  const plan = await rt.planWorker(A, saved);
  if (typeof plan === "string") throw new Error(plan);
  const first = plan.input[0];
  if (first?.type !== "text") throw new Error("Missing brief");
  for (const s of [
    next,
    "First step.",
    "Link.",
    "Prior result.",
    "Move.",
    "One more.",
    "Keep all.",
  ])
    expect(first.text.split(s).length).toBe(2);
});

test("[S3] red a result added to waiting work follows its replacement even when it used to need a file", async () => {
  const { rt, store, task, ref } = await setup();
  Object.assign(task, {
    state: "queued",
    threadId: null,
    hostId: null,
    handover: { brief: "Continue.", projectId: null, environmentId: null },
  });
  const result = `Head\n---\n${"r".repeat(32000)}\nLast detail.`;
  await giveResult(rt, A, task, { ref: "t_before", title: "Input" }, { result });
  await userTurn(store, A, "Apply the result.");
  await tellTask(rt, A, { ref, message: "Add it.", mode: "queue" });
  const p = await rt.planWorker(A, task);
  if (typeof p === "string") throw new Error(p);
  const first = p.input[0];
  if (first?.type !== "text") throw new Error("Missing brief");
  for (const s of [result, "Continue.", "Apply the result.", "Add it."])
    expect(first.text.includes(s)).toBe(true);
});

test("[S3] red a held message counts its visible echo and delivery key before marking it submitted", async () => {
  const { rt, store, task, sent } = await setup();
  if (!("WORK_INPUT_BYTES" in workBrief)) throw new Error("Missing WORK_INPUT_BYTES");
  const text = "x".repeat(Number(workBrief.WORK_INPUT_BYTES) - 10);
  task.pendingTell = { text, words: "Echo.", files: [], at: new Date().toISOString(), from: A };
  Object.assign(rt.sdk.projects, {
    attachments: {
      upload: async () => {
        throw new Error("Storage unavailable");
      },
    },
  });
  expect(await deliverHeld(rt, A, task)).toBe(false);
  expect(sent.length).toBe(0);
  expect(task.pendingTell?.submitted).toBeUndefined();
  expect(task.pendingTell?.text === text).toBe(true);
  expect(
    store
      .view(A)
      .some(
        (e) => e.kind === "notice" && e.text.includes(task.title) && e.text.includes("could not"),
      ),
  ).toBe(true);
});

test("[S3] red a missing REQUEST receipt is reported once in the chat before there is a task", async () => {
  const { rt, store } = await setup();
  await userTurn(store, A, "Check this.");
  setCardIo({ ...cardIo(), comment: async () => ({ ok: true, detail: "" }) });
  await expect(startTask(rt, A, { ...work, title: "New item", card: CARD })).rejects.toThrow(
    "REQUEST",
  );
  expect(store.require(A).tasks.tasks).toHaveLength(1);
  const notices = store
    .view(A)
    .filter((e) => e.kind === "notice" && e.text.includes("New item") && e.text.includes(CARD));
  expect(notices).toHaveLength(1);
});

test("[S3] keep a live follow-up sends the words, desk note and delivery key once", async () => {
  const { rt, store, ref, sent } = await setup();
  await userTurn(store, A, "New words.");
  await tellTask(rt, A, { ref, message: "New step.", mode: "queue" });
  expect(sent).toHaveLength(1);
  const input = sent[0] ?? [];
  expect(input[0]).toContain("New words.");
  expect(input[0]).toContain("New step.");
  expect(input[1]).toBe("New words.");
  expect(input[2]).toStartWith("<agents-key>");
});

test("[S3] keep the peer assignment leads the desk note, user's words and found result", async () => {
  const w = await setup();
  const { rt, store, task } = w;
  const result = "Prior result.\n---\nAlready found: literal.\nLast.";
  Object.assign(task, { result: { status: "done", text: result } });
  await ask(rt, A, { agent: B, request: "Compare both.", about: task.ref });
  receive(w);
  const { ref } = await startTask(rt, B, { ...work, brief: "Second step." });
  const p = await rt.planWorker(B, store.task(B, ref) as Task);
  if (typeof p === "string") throw new Error(p);
  const first = p.input[0];
  if (first?.type !== "text") throw new Error("Missing brief");
  let previous = -1;
  for (const s of ["Compare both.", "Second step.", "Original order.", result]) {
    expect(first.text.indexOf(s)).toBeGreaterThan(previous);
    previous = first.text.indexOf(s);
  }
});
