import { afterEach, expect, test } from "bun:test";
import { cardIo, setCardIo } from "./cardComment.ts";
import { fakeRuntime, userTurn } from "./fakes.ts";
import { fireRoutine, saveRoutine } from "./routines.ts";
import { answerWorkQuestion, startTask, tellTask } from "./tasks.ts";
import type { Task } from "./types.ts";
import { briefPartsRecord } from "./workBrief.ts";

const io = cardIo();
afterEach(() => setCardIo(io));
const S = "s";
async function world() {
  const spawns: string[] = [];
  const f = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: "idle",
        projectId: "proj_personal",
        environmentId: null,
        queuedMessageCount: 0,
      }),
      spawn: async (a: { input: Array<{ text?: string }> }) => {
        spawns.push(a.input[0]?.text ?? "");
        return { id: `thr_n${spawns.length}` };
      },
      send: async () => ({ delivery: "sent", messageSequence: 3 }),
      stop: async () => ({}),
      update: async () => ({}),
      queuedMessages: { list: async () => [], delete: async () => ({}) },
    },
    {
      providers: {
        list: async () => [],
        models: async () => ({
          models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
          modelLoadError: null,
        }),
      },
    },
  );
  await f.rt.ensureContext();
  return { ...f, spawns };
}
test("F10 a routine run told by the user and moved to another provider keeps its context in the earlier work", async () => {
  const w = await world();
  await w.store.writeFileText(S, "identity", "Identity line.");
  await userTurn(w.store, S, "Set it.");
  const now = Date.parse("2026-12-29T10:00:00Z");
  const r = await saveRoutine(
    w.rt,
    S,
    {
      title: "Check",
      label: "weekly",
      when: { type: "cron", cron: "0 9 * * 0" },
      brief: "Look at it.",
    } as never,
    now,
  );
  if (!("id" in r)) throw new Error(JSON.stringify(r));
  await fireRoutine(w.rt, S, r.id, { cause: "manual", scheduledFor: null, now });
  const t = w.store.require(S).tasks.tasks.at(-1) as Task;
  Object.assign(t, { state: "done", threadId: "thr_old", provider: "claude-code", model: "w" });
  w.spawns.length = 0;
  w.rt.settings = { ...w.rt.settings, defaultWorkerProvider: "codex", defaultWorkerModel: "w" };
  await userTurn(w.store, S, "Go on.");
  await tellTask(w.rt, S, { ref: t.ref, message: "Note.", mode: "queue" });
  expect(w.spawns).toHaveLength(1);
  expect(w.spawns[0]).toContain("Look at it.");
  expect(w.spawns[0]).toContain("<routine-context>");
});
test("F12 an earlier answer with an open code fence: a restart is accepted or refused as on main", async () => {
  const w = await world();
  await userTurn(w.store, S, "Do it.");
  const { ref } = await startTask(w.rt, S, {
    title: "E",
    brief: "N.",
    kind: "other",
    where: { mode: "scratch" },
  });
  const t = w.store.task(S, ref) as Task;
  Object.assign(t, { state: "running", threadId: "thr_old" });
  await answerWorkQuestion(w.rt, S, t, "Use this:\n```\ncode without an end", { fromUser: true });
  await userTurn(w.store, S, "L".repeat(40_000));
  t.state = "done";
  await tellTask(w.rt, S, { ref, message: "Follow.", mode: "queue" });
  t.state = "running";
  w.spawns.length = 0;
  await (w.rt as unknown as { respawn: (...a: unknown[]) => Promise<unknown> }).respawn(
    S,
    t,
    "error",
    { note: "again", reuseEnv: false },
  );
  expect(w.spawns).toHaveLength(1);
});

test("an answer goes out with a held user message too long to be shown as well", async () => {
  const w = await world();
  await userTurn(w.store, S, "Start.");
  const { ref } = await startTask(w.rt, S, {
    title: "Example",
    brief: "Note.",
    kind: "other",
    where: { mode: "scratch" },
  });
  const t = w.store.task(S, ref) as Task;
  const long = "w".repeat(100_000);
  let file = new Uint8Array();
  Object.assign(w.rt.sdk.projects, {
    attachments: {
      upload: async (a: { filename: string; clientFile: Uint8Array }) => {
        file = new Uint8Array(a.clientFile);
        return { type: "localFile", name: a.filename, path: a.filename };
      },
      read: async () => ({ bytes: file }),
    },
  });
  const from = await userTurn(w.store, S, long);
  Object.assign(t, {
    state: "done",
    threadId: "thr_old",
    pendingTell: {
      text: long,
      ...briefPartsRecord(long, [{ kind: "user", text: long, from: [from] }]),
      words: long,
      wordsFrom: [from],
      files: [],
      from: S,
      at: new Date().toISOString(),
    },
  });
  await answerWorkQuestion(w.rt, S, t, "The answer.", { fromUser: true });
  expect(t.pendingTell).toBeNull();
  expect(new TextDecoder().decode(file)).toContain(long);
});
