import { afterEach, expect, test } from "bun:test";
import { giveResult } from "./after.ts";
import { cardIo, setCardIo } from "./cardComment.ts";
import { userTurn } from "./fakes.ts";
import { A, B, CARD, handoffWorld, work } from "./handoffWorld.ts";
import { resultCheckLine } from "./resultCheck.ts";
import { fence } from "./seed.ts";
import { Store } from "./store.ts";
import { retryTask, startTask, tellTask } from "./tasks.ts";
import type { Task } from "./types.ts";
import { verifyWorkHandoffs, WORK_BRIEF_LIMIT } from "./workBrief.ts";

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
  if (!turn) throw new Error("Missing current turn");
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

test("[S2] red the worker receives all links beyond both former boundaries in order", async () => {
  for (const chain of [
    Array.from({ length: 7 }, (_, i) => `linked item ${i}.`),
    ["earlier.", "x".repeat(3990), "0123456789"],
    ["x".repeat(4001)],
    ["  before\n````\n  ", "same", "same", words],
  ]) {
    const w = await handoffWorld();
    await dialogue(w, chain);
    const task = await start(w);
    const text = await input(w, task);
    expect(text.includes(block(chain))).toBe(true);
    expect(text.split("Recent dialogue (reference):")).toHaveLength(2);
    expect(text).not.toContain("Full text (");
    expect(task.brief).not.toContain("Recent dialogue (reference):");
    expect(text.split(words)).toHaveLength(chain.includes(words) ? 3 : 2);
    expect(text).toContain(note);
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
  expect(await input(w, t)).toBe(t.brief);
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
    if (stop === "missing") await w.store.patch(A, turn, { replyEntry: "c_unknown" });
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
  Reflect.deleteProperty(t, "briefParts");
  t.brief = [words, note, block(["Survivor."])].join("\n\n");
  const saved = await reload(w, t);
  expect(await input(w, saved)).toBe(t.brief);
});

const long = ["  Beginning.\n```", "d".repeat(32000), "End.  "];
const chatLine = (turn: string) =>
  `Earlier user messages are linked from ${A}/${turn} in the original chat.`;

async function checkFile(w: World, text: string, parts: string[]) {
  expect(text.length).toBeLessThanOrEqual(WORK_BRIEF_LIMIT);
  const files = [
    ...text.matchAll(
      /^Read the full reference context from this private file if needed\. Full text \(\d+ characters\): (.+)$/gm,
    ),
  ];
  expect(files.length).toBe(1);
  expect(await Bun.file(files[0]?.[1] as string).text()).toBe(block(parts));
  expect(text).not.toContain(parts[0] as string);
  await verifyWorkHandoffs(w.rt, A, text, async () => w.rt.primaryHostId);
  await expect(verifyWorkHandoffs(w.rt, A, text, async () => "remote")).rejects.toThrow(
    "cannot read",
  );
}

test("[S2] red a local spill names a verified whole file and leaves both instructions inline", async () => {
  const w = await handoffWorld();
  const snap = await dialogue(w, long);
  const t = await start(w);
  await w.store.patch(A, snap.entries[0]?.entryId as string, { text: "Later edit." });
  const text = await input(w, await reload(w, t));
  for (const part of [words, note]) expect(text.split(part)).toHaveLength(2);
  await checkFile(w, text, long);
});

test("[S2] red exactly the complete budget fits and one more character spills only the dialogue", async () => {
  const w = await handoffWorld();
  const parts = ["x".repeat(6000)];
  await dialogue(w, parts);
  const t = await start(w);
  Reflect.deleteProperty(t, "briefParts");
  t.brief = t.brief.padEnd(WORK_BRIEF_LIMIT - 2 - block(parts).length, ".");
  const fit = await input(w, t);
  expect(fit.length).toBe(WORK_BRIEF_LIMIT);
  expect(fit.includes(block(parts))).toBe(true);
  t.brief += "!";
  const over = await input(w, t);
  expect(over.includes(t.brief)).toBe(true);
  await checkFile(w, over, parts);
});

test("[S2] red X7 two queued additions keep the original chat location when remote capacity runs out", async () => {
  const w = await handoffWorld();
  remote(w);
  const parts = ["a".repeat(12000), "b".repeat(9000)];
  const { turn } = await dialogue(w, parts);
  const t = await start(w);
  t.state = "queued";
  t.hostId = "remote";
  const first = `NEW ${"c".repeat(9000)}`;
  const second = "Keep the last change too.";
  for (const message of [first, second]) {
    await userTurn(w.store, A, message);
    await tellTask(w.rt, A, { ref: t.ref, message: "", mode: "queue" });
  }
  const text = await input(w, await reload(w, t));
  for (const part of [words, note, first, second]) expect(text.split(part).length).toBe(2);
  expect(text.length).toBeLessThanOrEqual(WORK_BRIEF_LIMIT);
  expect(text).not.toContain("Full text (");
  for (const part of parts) expect(text.includes(part)).toBe(false);
  expect(text.includes(chatLine(turn))).toBe(true);
});

test("[S2] red Z2 a quoted dialogue and the real dialogue have independent destinations", async () => {
  const w = await handoffWorld();
  const parts = ["q".repeat(7000)];
  await dialogue(w, parts);
  const quoted = `Copy this:\n${block(parts)}\nKeep this ending.`;
  const t = await start(w, A, quoted);
  t.state = "queued";
  const more = `Additional input ${"c".repeat(16000)}`;
  await userTurn(w.store, A, more);
  await tellTask(w.rt, A, { ref: t.ref, message: "Also this.", mode: "queue" });
  const text = await input(w, t);
  for (const part of [quoted, words, more, block(parts)]) expect(text.split(part).length).toBe(2);
  const path = text.match(
    /^Read the full reference context .*Full text \(\d+ characters\): (.+)$/m,
  )?.[1];
  expect(path).toBeDefined();
  expect(await Bun.file(path as string).text()).toBe(block(parts));
});

test("[S2] red a remote spill names a confirmed dialogue REQUEST once across replanning and reload", async () => {
  const w = await handoffWorld();
  remote(w);
  await dialogue(w, long);
  const t = await start(w, A, note, CARD);
  const text = await input(w, t);
  expect(await input(w, await reload(w, t))).toBe(text);
  expect(w.comments).toHaveLength(2);
  expect(w.comments[0]).toContain(words);
  expect(w.comments[0]).toContain(note);
  expect(w.comments[1]).toBe(`REQUEST\n${block(long)}`);
  expect(text).toContain(`Card ${CARD}, comment comment-2 (REQUEST)`);
  expect(text).toContain(`bb tasks show ${CARD}`);
  expect(text.length).toBeLessThanOrEqual(WORK_BRIEF_LIMIT);
  for (const part of [text, ...w.comments]) expect(part).not.toContain("Full text (");
});

test("[S2] red an unconfirmed dialogue comment cannot become a receipt or block the original request", async () => {
  const w = await handoffWorld();
  remote(w);
  const { turn } = await dialogue(w, long);
  const io = cardIo();
  setCardIo({
    ...io,
    comment: async (...args) =>
      w.comments.length ? { ok: true, detail: "" } : io.comment(...args),
  });
  const task = await start(w, A, note, CARD);
  const text = await input(w, task);
  expect(text).toContain("comment-1");
  expect(text).not.toContain("Full text (");
  expect(text).toContain(chatLine(turn));
});

test("[S2] red a changed or unknown host never receives a previously local path", async () => {
  const w = await handoffWorld();
  const { turn } = await dialogue(w, long);
  const t = await start(w);
  const local = await input(w, t);
  Object.assign(w.rt.sdk, { environments: { get: async () => null } });
  w.rt.planWhere = async () => ({
    projectId: "proj_x",
    environment: { type: "reuse", environmentId: "env_unknown" },
  });
  const far = await input(w, t);
  expect(far).not.toContain("Full text (");
  expect(far).toContain(chatLine(turn));
  await checkFile(w, local, long);
});

test("[S2] red a late result and a queued edit keep one direct dialogue file", async () => {
  const w = await handoffWorld();
  const parts = ["l".repeat(24000)];
  await dialogue(w, parts);
  const t = await start(w);
  t.state = "queued";
  const result = "Late result.";
  await giveResult(w.rt, A, t, { ref: "t_first", title: "First" }, { result });
  const follow = `New words ${"f".repeat(6500)}`;
  await userTurn(w.store, A, follow);
  await tellTask(w.rt, A, { ref: t.ref, message: "Keep it.", mode: "queue" });
  const text = await input(w, t);
  for (const part of [words, note, result, follow, "Keep it."])
    expect(text.split(part).length).toBe(2);
  await checkFile(w, text, parts);
});

test("[S2] red a remote provider move and another queued edit retain the location and all instructions", async () => {
  const w = await handoffWorld();
  remote(w);
  const { turn } = await dialogue(w, ["d".repeat(21000)]);
  const t = await start(w);
  Object.assign(t, {
    threadId: "thr_old",
    hostId: "remote",
    state: "done",
    result: { status: "done", text: "Old result." },
  });
  w.rt.settings.defaultWorkerProvider = "codex";
  w.rt.spawnWorker = async () => null;
  const next = `Next ${"s".repeat(9000)}`;
  await userTurn(w.store, A, next);
  await tellTask(w.rt, A, { ref: t.ref, message: "Move this.", mode: "queue" });
  expect(t.provider).toBe("codex");
  expect(t.handover?.brief).toContain(next);
  await userTurn(w.store, A, "Final addition.");
  await tellTask(w.rt, A, { ref: t.ref, message: "Keep everything.", mode: "queue" });
  const text = await input(w, await reload(w, t));
  for (const part of [note, words, next, "Old result.", "Final addition.", "Keep everything."])
    expect(text.split(part).length).toBe(2);
  expect(text.length).toBeLessThanOrEqual(WORK_BRIEF_LIMIT);
  expect(text).not.toContain("Full text (");
  expect(text.includes(chatLine(turn))).toBe(true);
});

test("[S2] red idle retry with no later instruction sends the stored dialogue once", async () => {
  const w = await handoffWorld();
  const parts = [`Original message. ${"x".repeat(5000)}`];
  await dialogue(w, parts);
  const t = await start(w);
  Object.assign(t, { threadId: "thr_old", hostId: w.rt.primaryHostId, state: "done" });
  let text = "";
  Object.assign(w.rt.sdk.threads, {
    send: async (args: { input: { text: string }[] }) => {
      text = args.input[0]?.text ?? "";
      return { delivery: "sent", messageSequence: 1 };
    },
  });
  await retryTask(w.rt, A, t.ref);
  expect(text).toStartWith("Try again: ");
  expect(text.split(block(parts)).length).toBe(2);
});

test("[S2] keep an embedded earlier snapshot never doubles an installed excerpt", async () => {
  const w = await handoffWorld();
  const snapshot = await dialogue(w, ["Unsent earlier.", "Last linked."]);
  const task = await start(w);
  Reflect.deleteProperty(task, "briefParts");
  Object.assign(task, { dialogue: snapshot, brief: `${note}\n\n${block(["Last linked."])}` });
  expect(await input(w, await reload(w, task))).toBe(task.brief);
});

test("[S2] keep a full remote base cannot lose a character or be refused for a location line", async () => {
  const w = await handoffWorld();
  remote(w);
  await dialogue(w, long);
  const t = await start(w);
  Reflect.deleteProperty(t, "briefParts");
  t.brief = t.brief.padEnd(WORK_BRIEF_LIMIT, "!");
  expect(await input(w, t)).toBe(t.brief);
});

test("[S2] red a fitting remote chain stays inline and adds no card comment", async () => {
  const w = await handoffWorld();
  remote(w);
  const parts = ["a".repeat(12000), "b".repeat(9000)];
  await dialogue(w, parts);
  const t = await start(w, A, note, CARD);
  const text = await input(w, t);
  expect(w.comments).toHaveLength(1);
  expect(w.comments[0]).not.toContain("Recent dialogue (reference):");
  expect(text.split(block(parts)).length).toBe(2);
  expect(text.length).toBeLessThanOrEqual(WORK_BRIEF_LIMIT);
  expect(text).not.toContain("Full text (");
});

test("[S2] red a dialogue file write failure leaves the worker a chat location and no dead path", async () => {
  const w = await handoffWorld();
  const { turn } = await dialogue(w, long);
  w.store.handoffText = async () => {
    throw new Error("Write failed");
  };
  const text = await input(w, await start(w));
  for (const part of [words, note, chatLine(turn)]) expect(text).toContain(part);
  expect(text).not.toContain("Full text (");
});

test("[S2] red a card added later receives no earlier private dialogue", async () => {
  const w = await handoffWorld();
  remote(w);
  const { turn } = await dialogue(w, long);
  const t = await start(w);
  t.boardCard = CARD;
  const text = await input(w, await reload(w, t));
  expect(w.comments).toHaveLength(0);
  expect(text).toContain(chatLine(turn));
});

test("[S2] keep the second check receives detached linked dialogue before the technical block as on main", async () => {
  const w = await handoffWorld();
  const parts = [
    "EARLIER: two options, a red and a blue sheet.",
    "Second note\n---\nstill fenced.",
  ];
  await dialogue(w, parts);
  const t = await start(w);
  let checked = "";
  w.rt.resultChecker = (async (_: unknown, c: { brief: string }) => {
    checked = c.brief;
    return { verdict: { ok: true }, model: "m", ms: 1 };
  }) as never;
  await resultCheckLine(w.rt, t, "Done.");
  const footer = "\n\n---\nTechnical context:";
  const at = t.brief.indexOf(footer);
  expect(at).toBeGreaterThan(0);
  const mainBrief = `${t.brief.slice(0, at)}\n\n${block(parts)}${t.brief.slice(at)}`;
  expect(checked).toBe(mainBrief);
  expect(checked.indexOf(parts[0] as string)).toBeLessThan(checked.indexOf(footer));

  // Non-detached S1 task is unchanged, and lastInstruction takes precedence without adding dialogue.
  const embedded: Task = {
    ...t,
    briefParts: undefined,
    revision: t.revision + 1,
    brief: mainBrief,
    dialogue: t.dialogue ? { ...t.dialogue, detached: undefined } : undefined,
  };
  await resultCheckLine(w.rt, embedded, "Done.");
  expect(checked).toBe(mainBrief);
  const followed: Task = { ...t, revision: t.revision + 2, lastInstruction: "Latest follow-up." };
  await resultCheckLine(w.rt, followed, "Done.");
  expect(checked).toBe("Latest follow-up.");
});
