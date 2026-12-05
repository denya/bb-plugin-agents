// AGT-339 (D-032): a matter's long thread is compacted in place (one send with
// compactFirst), measured against the worker's own window; a successor only on a
// hard reason, compaction failing included, with a plain reason line.
import { expect, test } from "bun:test";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { startTask } from "./tasks.ts";
import type { Task } from "./types.ts";

type Send = { threadId: string; compactFirst?: true };

async function world(usage: Record<string, unknown> | null, failCompact = false) {
  const sends: Send[] = [];
  const spawned: string[] = [];
  const { rt } = await fakeRuntime(
    {
      spawn: async () => {
        spawned.push(`thr_n${spawned.length + 1}`);
        return { id: spawned.at(-1) };
      },
      send: async (a: Send) => {
        if (a.compactFirst && failCompact)
          throw Object.assign(new Error("compaction is not supported"), { status: 400 });
        sends.push({ threadId: a.threadId, ...(a.compactFirst ? { compactFirst: true } : {}) });
        return {};
      },
      update: async () => ({}),
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        providerId: "claude-code",
        status: "idle",
        projectId: "proj_personal",
        environmentId: null,
      }),
      context: async () => ({ usage }),
    },
    {
      providers: {
        list: async () => [],
        models: async () => ({
          models: [
            { id: "w", model: "w", displayName: "W", isDefault: true },
            { id: "w2", model: "w2", displayName: "W2", isDefault: false },
          ],
          modelLoadError: null,
        }),
      },
    },
  );
  rt.settings = { ...rt.settings, maxWorkers: 3 };
  const rec = rt.store.require("s");
  const turn = async (text: string) => {
    const e = await rt.store.append("s", {
      kind: "user",
      text,
      clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "0")}`,
      sender: { kind: "user" },
      replyTo: null,
      attachments: [],
      delivery: "sent",
      queuedMessageId: null,
      messageSequence: 1,
      intentSeq: null,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
    } as never);
    startTurn(rec.agent.frontDesk, e?.id ?? null);
  };
  await turn("по делу Иванова");
  const first = await startTask(rt, "s", {
    title: "Ivanov form",
    brief: "Fill the form.",
    kind: "other",
    where: { mode: "scratch" },
    matter: "Ivanov NIE",
  });
  const task = rec.tasks.tasks.find((t) => t.ref === first.ref) as Task;
  Object.assign(task, { state: "done", threadId: "thr_m1", provider: "claude-code", model: "w" });
  spawned.length = 0;
  await turn("дальше по Иванову");
  const use = (extra: Record<string, unknown> = {}) =>
    startTask(rt, "s", {
      title: "Ivanov passport",
      brief: "Check the passport.",
      kind: "other",
      where: { mode: "scratch" },
      matter: "Ivanov NIE",
      ...extra,
    });
  return { rt, sends, spawned, task, use };
}

test("C: 150k on a 1M window → a plain send in the same thread, no compaction", async () => {
  const w = await world({ usedTokens: 150_000, modelContextWindow: 1_000_000 });
  await w.use();
  expect(w.sends).toEqual([{ threadId: "thr_m1" }]);
  expect(w.spawned).toEqual([]);
});

test("D: over 80 % of its own window → one send with compactFirst, same thread, no successor", async () => {
  const w = await world({ usedTokens: 850_000, modelContextWindow: 1_000_000 });
  const out = await w.use();
  expect(w.sends).toEqual([{ threadId: "thr_m1", compactFirst: true }]);
  expect(w.spawned).toEqual([]);
  expect(w.task.threadId).toBe("thr_m1");
  expect(out.note).toContain("compacted first");
});

test("E: compaction fails → a successor with the plain reason", async () => {
  const w = await world({ usedTokens: 850_000, modelContextWindow: 1_000_000 }, true);
  await w.use();
  expect(w.spawned).toHaveLength(1);
  expect(w.task.matter?.prev).toEqual(["thr_m1"]);
  expect(w.task.recoveryNote).toBe("continued in a new thread (compacting the old one failed)");
});

test("an explicitly requested model on the same provider keeps the thread", async () => {
  const w = await world({ usedTokens: 1_000, modelContextWindow: 1_000_000 });
  await w.use({ provider: "claude-code", model: "w2" });
  expect(w.spawned).toHaveLength(0);
  expect(w.sends).toEqual([{ threadId: "thr_m1" }]);
  expect(w.task).toMatchObject({ provider: "claude-code", model: "w2", modelSource: "explicit" });
});

test("F: a provider change → a successor with the plain reason; a folder change says folder", async () => {
  const w = await world({ usedTokens: 1_000, modelContextWindow: 1_000_000 });
  const { successorReason } = await import("./tasks.ts");
  const args = {
    title: "x",
    brief: "x",
    kind: "other" as const,
    where: { mode: "scratch" as const },
  };
  expect(await successorReason(w.rt, w.task, { ...args, provider: "other" })).toBe("provider");
  expect(await successorReason(w.rt, w.task, { ...args, computer: true })).toBeNull();
  const { successorNote } = await import("./matters.ts");
  expect(successorNote("where")).toBe("continued in a new thread (another folder)");
});
