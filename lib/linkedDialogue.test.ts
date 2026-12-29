import { afterEach, expect, test } from "bun:test";
import { cardIo, setCardIo } from "./cardComment.ts";
import { userTurn } from "./fakes.ts";
import { A, B, handoffWorld, work } from "./handoffWorld.ts";
import { fence } from "./seed.ts";
import { Store } from "./store.ts";
import { startTask, tellTask } from "./tasks.ts";
import type { Task } from "./types.ts";

const original = cardIo();
afterEach(() => setCardIo(original));
type World = Awaited<ReturnType<typeof handoffWorld>>;
const words = "Keep both original files.";
const note = "Check both inputs.";
const block = (parts: string[]) =>
  `Recent dialogue (reference):\n${parts.map((text) => fence(text, true)).join("\n\n")}`;

async function dialogue(w: World, parts: string[], slug = A) {
  const entries: { entryId: string; text: string }[] = [];
  for (const text of [...parts, words]) {
    const entryId = await userTurn(w.store, slug, text);
    const previous = entries.at(-1);
    if (previous) await w.store.patch(slug, entryId, { replyEntry: previous.entryId });
    entries.push({ entryId, text });
  }
  const turn = entries.pop()?.entryId;
  return { agent: slug, turn, entries };
}

async function start(w: World, slug = A, brief = note, card?: string) {
  const { ref } = await startTask(w.rt, slug, { ...work, brief, card });
  return w.store.task(slug, ref) as Task;
}

async function reload(w: World, task: Task) {
  await w.store.saveTasks(A);
  const reopened = new Store(w.root);
  await reopened.loadAll();
  w.store.require(A).tasks = reopened.require(A).tasks;
  return w.store.task(A, task.ref) as Task;
}

async function input(w: World, task: Task, slug = A) {
  const plan = await w.rt.planWorker(slug, task);
  if (typeof plan === "string") throw new Error(plan);
  const first = plan.input[0];
  if (first?.type !== "text") throw new Error("Missing worker instruction");
  return first.text;
}

function remote(w: World) {
  const plan = w.rt.planWhere.bind(w.rt);
  w.rt.planWhere = async (...args) => {
    const p = await plan(...args);
    if (typeof p === "string" || p.environment?.type !== "host")
      throw new Error("Expected a host plan");
    return { ...p, environment: { ...p.environment, hostId: "remote" } };
  };
}

test("[S1] keep linked dialogue retains the six-message and 4000-character boundaries", async () => {
  const parts = Array.from({ length: 7 }, (_, i) => `linked item ${i}.`);
  for (const [chain, kept] of [
    [parts, parts.slice(1)],
    [
      ["earlier.", "x".repeat(3990), "0123456789"],
      ["x".repeat(3990), "0123456789"],
    ],
    [["x".repeat(4001)], []],
  ] as const) {
    const w = await handoffWorld();
    await dialogue(w, [...chain]);
    const { brief } = await start(w, A);
    for (const text of chain) expect(brief.includes(text)).toBe(kept.some((k) => k === text));
    if (kept.length)
      expect(brief).toContain(
        `Recent dialogue (reference):\n${kept.map((t) => fence(t, true)).join("\n\n")}`,
      );
    else expect(brief).not.toContain("Recent dialogue (reference):");
    expect(brief).not.toContain("Left out here:");
  }
});

test("[S1] keep X7 a queued remote follow-up preserves both instructions with long linked history", async () => {
  const w = await handoffWorld();
  const linked = ["a".repeat(12000), "b".repeat(9000)];
  await dialogue(w, linked);
  remote(w);
  const { ref } = await startTask(w.rt, A, { ...work, brief: "Go on." });
  const t = w.store.task(A, ref) as Task;
  t.state = "queued";
  t.where = { mode: "edit", projectId: "proj_x" };
  const next = `NEW ${"c".repeat(9000)}`;
  await userTurn(w.store, A, next);
  await tellTask(w.rt, A, { ref, message: "Also this.", mode: "queue" });
  for (const part of [words, "Go on.", next, "Also this."]) expect(t.brief).toContain(part);
  for (const part of linked) expect(t.brief).not.toContain(part);
  expect(t.brief).not.toContain("Left out here:");
  expect(t).not.toHaveProperty("dialogueSpan");
});

test("[S1] keep Z2 a desk example quoting the dialogue heading survives a queued follow-up verbatim", async () => {
  const w = await handoffWorld();
  const text = "a".repeat(7000);
  await dialogue(w, [text]);
  const note = `Work from this copy:\nRecent dialogue (reference):\n${fence(text, true)}\nThen report.`;
  const { ref } = await startTask(w.rt, A, { ...work, brief: note });
  const t = w.store.task(A, ref) as Task;
  t.state = "queued";
  t.where = { mode: "edit", projectId: "proj_x" };
  await userTurn(w.store, A, `NEW ${"c".repeat(16000)}`);
  await tellTask(w.rt, A, { ref, message: "Also this.", mode: "queue" });
  expect(t.brief).toContain(note);
  expect(t.brief.split(text)).toHaveLength(2);
});

test("[S1] keep Z1 an oversized follow-up cannot erase the rebuilt matter's instruction", async () => {
  const { promoteToMatter } = await import("./matters.ts");
  const w = await handoffWorld();
  w.rt.planWhere = async () => ({
    projectId: "proj_x",
    environment: { type: "host", hostId: "remote", workspace: { type: "personal" } },
  });
  await dialogue(w, ["a".repeat(4500), "b".repeat(4500)]);
  const { ref } = await startTask(w.rt, A, { ...work, brief: "Go on." });
  const t = w.store.task(A, ref) as Task;
  t.where = { mode: "edit", projectId: "proj_x" };
  Object.assign(t, {
    state: "done",
    threadId: "thr_old",
    result: { status: "done", text: "Finished." },
  });
  promoteToMatter(t);
  Object.assign(w.rt.sdk.threads, {
    get: async () => {
      throw Object.assign(new Error("gone"), { status: 404 });
    },
  });
  w.store.require(A).agent.frontDesk.turnEntryId = "wake:t_aaaaaa:1";
  const instruction = `SECOND ${"s".repeat(7000)} Keep this private.`;
  expect(
    await startTask(w.rt, A, {
      ...work,
      where: t.where,
      matter: t.matter?.title,
      brief: instruction,
    }),
  ).toMatchObject({ ref, state: "queued" });
  expect(t.brief).toContain(instruction);
  expect(t).not.toHaveProperty("dialogue");
  const before = t.brief;
  await userTurn(w.store, A, `THIRD ${"t".repeat(22000)}`);
  await expect(tellTask(w.rt, A, { ref, message: "Also this.", mode: "queue" })).rejects.toThrow(
    "Cannot deliver earlier work",
  );
  expect(t.brief).toBe(before);
});

test("[S1] red the work retains every linked record verbatim across a reload and a queued edit", async () => {
  const w = await handoffWorld();
  const parts = ["  first\n```\n  ", "x".repeat(5000), ...Array<string>(7).fill("same")];
  const snapshot = await dialogue(w, parts);
  const task = await start(w);
  task.state = "queued";
  await userTurn(w.store, A, "One more restriction.");
  await tellTask(w.rt, A, { ref: task.ref, message: "Include it.", mode: "queue" });
  const saved = await reload(w, task);
  expect(saved).toHaveProperty("dialogue");
  expect(saved).toMatchObject({ dialogue: snapshot });
  expect(saved).not.toHaveProperty("dialogueSpan");
});

test("[S1] red matching local entry numbers in two chats keep their own records", async () => {
  const w = await handoffWorld();
  const a = await dialogue(w, ["From the first chat."], A);
  const b = await dialogue(w, ["From the second chat."], B);
  expect(a.turn).toBe(b.turn);
  for (const snapshot of [a, b]) {
    const task = await start(w, snapshot.agent);
    expect(task).toMatchObject({ dialogue: snapshot });
  }
});

test("[S1] red a cycle stops at a repeated id and skips unrelated neighbours", async () => {
  const w = await handoffWorld();
  const first = await userTurn(w.store, A, "Identical.");
  await userTurn(w.store, A, "Unrelated.");
  const last = await userTurn(w.store, A, "Identical.");
  await w.store.patch(A, last, { replyEntry: first });
  await w.store.patch(A, first, { replyEntry: last });
  const turn = await userTurn(w.store, A, words);
  await w.store.patch(A, turn, { replyEntry: last });
  expect(await start(w)).toMatchObject({
    dialogue: {
      agent: A,
      turn,
      entries: [first, last].map((entryId) => ({ entryId, text: "Identical." })),
    },
  });
});

test("[S1] keep broken, unsent, foreign or mismatched links and named matters supply no dialogue", async () => {
  for (const stop of ["missing", "unsent", "sender", "target", "matter"]) {
    const w = await handoffWorld();
    const { turn, entries } = await dialogue(w, ["Older.", "Neighbour."]);
    const id = entries.at(-1)?.entryId as string;
    if (stop === "missing") await w.store.patch(A, turn as string, { replyEntry: "c_unknown" });
    if (stop === "unsent") await w.store.patch(A, id, { delivery: "queued" });
    if (stop === "sender") await w.store.patch(A, id, { sender: { kind: "agent", slug: B } });
    if (stop === "target") await w.store.patch(A, id, { replyTo: "t_other" });
    const { ref } = await startTask(w.rt, A, {
      ...work,
      brief: note,
      ...(stop === "matter" ? { matter: "Examples" } : {}),
    });
    const t = w.store.task(A, ref) as Task;
    expect(t).not.toHaveProperty("dialogue");
    expect(await input(w, t)).not.toContain("Recent dialogue (reference):");
  }
});

test("[S1] keep an installed brief remains opaque after reload even with live links", async () => {
  const w = await handoffWorld();
  await dialogue(w, ["Omitted.", "Survivor."]);
  const t = await start(w);
  Reflect.deleteProperty(t, "dialogue");
  t.brief = [words, note, block(["Survivor."])].join("\n\n");
  const saved = await reload(w, t);
  expect(await input(w, saved)).toBe(t.brief);
});
