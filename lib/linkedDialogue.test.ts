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
import { WORK_BRIEF_LIMIT, WORK_INPUT_BYTES } from "./workBrief.ts";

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
  await tellTask(w.rt, A, { ref, message: "Also this.", mode: "queue" });
  expect(t.brief).toContain(before);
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

const long = ["  Beginning.\n```", "d".repeat(100_000), "End.  "];

function attachStore(w: World) {
  const uploads = new Map<string, Uint8Array>();
  Object.assign(w.rt.sdk.projects, {
    attachments: {
      upload: async (a: { projectId: string; filename: string; clientFile: Uint8Array }) => {
        const bytes = new Uint8Array(a.clientFile);
        const name = a.filename.replace(".txt", `-${1700000000000 + uploads.size}-abc123.txt`);
        uploads.set(name, bytes);
        return {
          type: "localFile",
          name,
          path: name,
          sourceProjectId: a.projectId,
          sizeBytes: bytes.length,
        };
      },
      read: async (a: { path: string }) => {
        const bytes = uploads.get(a.path);
        if (!bytes) throw new Error("Missing file");
        return { bytes, sizeBytes: bytes.length, mimeType: "text/plain" };
      },
    },
  });
  return uploads;
}

async function planWithBody(w: World, t: Task, uploads: Map<string, Uint8Array>) {
  const p = await w.rt.planWorker(A, t);
  if (typeof p === "string") throw new Error(p);
  const text = p.input
    .filter((i): i is { type: "text"; text: string; mentions: [] } => i.type === "text")
    .map((i) => i.text)
    .join("\n\n");
  const file = p.input.find((i) => i.type === "localFile");
  const body = file?.type === "localFile" ? new TextDecoder().decode(uploads.get(file.path)!) : "";
  return { text, body };
}

test("[S2] red a local spill names a verified whole attachment and leaves both instructions inline", async () => {
  const w = await handoffWorld();
  const uploads = attachStore(w);
  const snap = await dialogue(w, long);
  const t = await start(w);
  await w.store.patch(A, snap.entries[0]?.entryId as string, { text: "Later edit." });
  const { text, body } = await planWithBody(w, await reload(w, t), uploads);
  expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(WORK_INPUT_BYTES);
  expect(text.split(words)).toHaveLength(3);
  expect(text.split(note)).toHaveLength(2);
  expect(body).toBe(block(long));
  expect(text).not.toContain(long[0] as string);
});

test("[S2] red exactly the complete budget fits and one more byte spills only the dialogue", async () => {
  const w = await handoffWorld();
  const uploads = attachStore(w);
  const parts = ["x".repeat(6000)];
  await dialogue(w, parts);
  const t = await start(w);
  Reflect.deleteProperty(t, "briefParts");
  const tail = `\n\n${block(parts)}\n\n${t.words}`;
  t.brief = "b".repeat(WORK_INPUT_BYTES - Buffer.byteLength(tail, "utf8"));
  const fit = await planWithBody(w, { ...t }, uploads);
  expect(Buffer.byteLength(fit.text, "utf8")).toBe(WORK_INPUT_BYTES);
  expect(fit.text.includes(block(parts))).toBe(true);
  expect(fit.body).toBe("");
  t.brief += "!";
  const over = await planWithBody(w, { ...t }, uploads);
  expect(over.text.includes(t.brief)).toBe(true);
  expect(over.body).toBe(block(parts));
  expect(over.text).not.toContain(parts[0] as string);
});

test("[S2] red X7 two queued additions keep all instructions and dialogue on remote host", async () => {
  const w = await handoffWorld();
  const uploads = attachStore(w);
  remote(w);
  const parts = ["a".repeat(12000), "b".repeat(9000)];
  await dialogue(w, parts);
  const t = await start(w);
  t.state = "queued";
  t.hostId = "remote";
  const first = `NEW ${"c".repeat(9000)}`;
  const second = "Keep the last change too.";
  for (const message of [first, second]) {
    await userTurn(w.store, A, message);
    await tellTask(w.rt, A, { ref: t.ref, message: "", mode: "queue" });
  }
  const { text, body } = await planWithBody(w, await reload(w, t), uploads);
  const combined = `${text}\n${body}`;
  for (const part of [words, note, first, second, ...parts])
    expect(combined.split(part).length).toBeGreaterThanOrEqual(2);
  expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(WORK_INPUT_BYTES);
  expect(text).not.toContain("original chat");
});

test("[S2] red Z2 a quoted dialogue and the real dialogue have independent destinations", async () => {
  const w = await handoffWorld();
  const uploads = attachStore(w);
  const parts = ["q".repeat(80_000)];
  await dialogue(w, parts);
  const quoted = `Copy this:\n${block(["short quote"])}\nKeep this ending.`;
  const t = await start(w, A, quoted);
  t.state = "queued";
  const more = `Additional input ${"c".repeat(16000)}`;
  await userTurn(w.store, A, more);
  await tellTask(w.rt, A, { ref: t.ref, message: "Also this.", mode: "queue" });
  const { text, body } = await planWithBody(w, t, uploads);
  expect(text).toContain(quoted);
  expect(text).toContain(more);
  expect(body).toBe(block(parts));
});

test("[S2] red a remote spill uses one verified attachment and posts no extra dialogue REQUEST", async () => {
  const w = await handoffWorld();
  const uploads = attachStore(w);
  remote(w);
  await dialogue(w, long);
  const t = await start(w, A, note, CARD);
  const first = await planWithBody(w, t, uploads);
  const second = await planWithBody(w, await reload(w, t), uploads);
  expect(second).toEqual(first);
  expect(w.comments).toHaveLength(1);
  expect(w.comments[0]).toContain(words);
  expect(w.comments[0]).toContain(note);
  expect(w.comments[0]).not.toContain("Recent dialogue (reference):");
  expect(first.body).toBe(block(long));
  expect(Buffer.byteLength(first.text, "utf8")).toBeLessThanOrEqual(WORK_INPUT_BYTES);
  for (const part of [first.text, ...w.comments]) expect(part).not.toContain("Full text (");
});

test("[S2] red an unconfirmed original REQUEST refuses start with no phantom task", async () => {
  const w = await handoffWorld();
  remote(w);
  await dialogue(w, long);
  const io = cardIo();
  setCardIo({
    ...io,
    comment: async () => ({ ok: true, detail: "" }),
  });
  await expect(start(w, A, note, CARD)).rejects.toThrow("did not confirm");
  expect(w.store.require(A).tasks.tasks).toHaveLength(0);
});

test("[S2] red a changed or unknown host still delivers the whole dialogue via attachment", async () => {
  const w = await handoffWorld();
  const uploads = attachStore(w);
  await dialogue(w, long);
  const t = await start(w);
  const local = await planWithBody(w, t, uploads);
  Object.assign(w.rt.sdk, { environments: { get: async () => null } });
  w.rt.planWhere = async () => ({
    projectId: "proj_x",
    environment: { type: "reuse", environmentId: "env_unknown" },
  });
  const far = await planWithBody(w, t, uploads);
  expect(far.text).not.toContain("Full text (");
  expect(far.text).not.toContain("original chat");
  expect(local.body).toBe(block(long));
  expect(far.body).toBe(block(long));
});

test("[S2] red a late result and a queued edit keep all instructions and dialogue whole", async () => {
  const w = await handoffWorld();
  const uploads = attachStore(w);
  const parts = ["l".repeat(90_000)];
  await dialogue(w, parts);
  const t = await start(w);
  t.state = "queued";
  const result = "Late result.";
  await giveResult(w.rt, A, t, { ref: "t_first", title: "First" }, { result });
  const follow = `New words ${"f".repeat(6500)}`;
  await userTurn(w.store, A, follow);
  await tellTask(w.rt, A, { ref: t.ref, message: "Keep it.", mode: "queue" });
  const { text, body } = await planWithBody(w, t, uploads);
  for (const part of [words, note, result, follow, "Keep it."])
    expect(text.split(part).length).toBeGreaterThanOrEqual(2);
  expect(body).toBe(block(parts));
});

test("[S2] red a remote provider move and another queued edit retain all instructions and dialogue", async () => {
  const w = await handoffWorld();
  const uploads = attachStore(w);
  remote(w);
  const parts = ["d".repeat(21000)];
  await dialogue(w, parts);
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
  const { text, body } = await planWithBody(w, await reload(w, t), uploads);
  const combined = `${text}\n${body}`;
  for (const part of [
    note,
    words,
    next,
    "Old result.",
    "Final addition.",
    "Keep everything.",
    ...parts,
  ])
    expect(combined.split(part).length).toBeGreaterThanOrEqual(2);
  expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(WORK_INPUT_BYTES);
  expect(text).not.toContain("original chat");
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

test("[S2] keep a full remote base spills dialogue to verified attachment without losing a character", async () => {
  const w = await handoffWorld();
  const uploads = attachStore(w);
  remote(w);
  await dialogue(w, long);
  const t = await start(w);
  Reflect.deleteProperty(t, "briefParts");
  t.brief = t.brief.padEnd(WORK_BRIEF_LIMIT, "!");
  const { text, body } = await planWithBody(w, t, uploads);
  expect(text).toContain(t.brief);
  expect(body).toBe(block(long));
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

test("[S2] red an attachment upload failure refuses start cleanly without a dead path", async () => {
  const w = await handoffWorld();
  await dialogue(w, long);
  Object.assign(w.rt.sdk.projects, {
    attachments: {
      upload: async () => {
        throw new Error("Write failed");
      },
      read: async () => {
        throw new Error("Missing");
      },
    },
  });
  await expect(start(w)).rejects.toThrow("could not save");
});

test("[S2] red a card added later receives no earlier private dialogue", async () => {
  const w = await handoffWorld();
  const uploads = attachStore(w);
  remote(w);
  await dialogue(w, long);
  const t = await start(w);
  t.boardCard = CARD;
  const { text, body } = await planWithBody(w, await reload(w, t), uploads);
  expect(w.comments).toHaveLength(0);
  expect(body).toBe(block(long));
  expect(text).not.toContain("original chat");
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

  // Non-detached S1 task is unchanged, and accepted follow-ups append after the start brief (AGT-666 S4).
  const embedded: Task = {
    ...t,
    briefParts: undefined,
    revision: t.revision + 1,
    brief: mainBrief,
    dialogue: t.dialogue ? { ...t.dialogue, detached: undefined } : undefined,
  };
  await resultCheckLine(w.rt, embedded, "Done.");
  expect(checked).toBe(mainBrief);
  const followed: Task = {
    ...t,
    revision: t.revision + 2,
    lastInstruction: "Latest follow-up.",
    effectiveFollowups: [{ id: "f1", parts: [{ kind: "desk", text: "Latest follow-up." }] }],
  };
  await resultCheckLine(w.rt, followed, "Done.");
  expect(checked).toBe(`${mainBrief}\n\nLatest follow-up.`);
});
