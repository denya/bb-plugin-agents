import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { cardIo, setCardIo } from "./cardComment.ts";
import { transaction } from "./caseJournal.ts";
import { markedTurns } from "./caseWork.ts";
import { fakeRuntime, userTurn } from "./fakes.ts";
import { runFileLine } from "./routines.ts";
import { Store } from "./store.ts";
import { retryTask, startTask, tellTask } from "./tasks.ts";
import type { Task } from "./types.ts";
import { planStartInput, WORK_INPUT_BYTES } from "./workBrief.ts";

const io = cardIo();
afterEach(() => setCardIo(io));
const S = "s";
type Item = { type: string; text?: string; path?: string; visibility?: string };

async function world() {
  const up = new Map<string, string>();
  const spawns: Item[][] = [];
  const sends: Item[][] = [];
  const f = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: "idle",
        projectId: "proj_personal",
        environmentId: null,
        queuedMessageCount: 0,
      }),
      spawn: async (a: { input: Item[] }) => {
        spawns.push(a.input);
        return { id: `thr_n${spawns.length}` };
      },
      send: async (a: { input: Item[] }) => {
        sends.push(a.input);
        return { delivery: "sent", messageSequence: 3 };
      },
      stop: async () => ({}),
      update: async () => ({}),
      queuedMessages: { list: async () => [], delete: async () => ({}) },
    },
    {
      projects: {
        list: async () => [
          { id: "proj_personal", name: "Personal", kind: "personal", sources: [] },
        ],
        attachments: {
          upload: async (a: { projectId: string; filename: string; clientFile: Uint8Array }) => {
            const name = a.filename.replace(".txt", `-${1700000000000 + up.size}-abc123.txt`);
            up.set(name, Buffer.from(a.clientFile).toString("utf8"));
            return {
              type: "localFile",
              name,
              path: name,
              sourceProjectId: a.projectId,
              sizeBytes: a.clientFile.length,
            };
          },
          read: async (a: { path: string }) => {
            const body = up.get(a.path);
            if (body === undefined) throw new Error("missing");
            return { bytes: new Uint8Array(Buffer.from(body, "utf8")), sizeBytes: body.length };
          },
        },
      },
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
  const comments: string[] = [];
  setCardIo({
    known: async () => true,
    comment: async (_k: string, b: string) => {
      comments.push(b);
      return { ok: true, detail: "", id: `c-${comments.length}` };
    },
  } as never);
  const text = (items: Item[]) =>
    items
      .filter((x) => x.type === "text")
      .map((x) => x.text)
      .join("\n\n");
  return { ...f, up, spawns, sends, comments, text };
}

const begin = async (
  w: Awaited<ReturnType<typeof world>>,
  words: string,
  extra: Record<string, unknown> = {},
) => {
  await userTurn(w.store, S, words);
  const { ref } = await startTask(w.rt, S, {
    title: "Example",
    brief: "Note.",
    kind: "other",
    where: { mode: "scratch" },
    ...extra,
  });
  return w.store.task(S, ref) as Task;
};

test("nothing the plugin's bundle imports uses the Bun global or a bun module", async () => {
  const root = join(import.meta.dir, "..");
  const queue = [join(root, "server.ts"), join(root, "app.tsx")];
  const seen = new Set<string>();
  const hits: string[] = [];
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (seen.has(file) || !/\.[cm]?[jt]sx?$/.test(file)) continue;
    seen.add(file);
    const src = readFileSync(file, "utf8");
    const name = relative(root, file);
    for (const [idx, line] of src.split("\n").entries()) {
      if (!/\bBun\b/.test(line)) continue;
      if (name === "lib/doctor.ts" && line.includes('typeof Bun !== "undefined"')) continue;
      hits.push(`${name}:${idx + 1}: ${line.trim()}`);
    }
    const loader = file.endsWith("x") ? "tsx" : "ts";
    for (const { path } of new Bun.Transpiler({ loader }).scanImports(src)) {
      if (/^bun(:|$)/.test(path)) hits.push(`${name}: import ${path}`);
      if (path.startsWith(".") || path.startsWith("@/"))
        queue.push(
          Bun.resolveSync(path.startsWith("@/") ? join(root, path.slice(2)) : path, dirname(file)),
        );
    }
  }
  expect(seen.size).toBeGreaterThan(100);
  expect(hits).toEqual([]);
  // Also verify run-file planning works cleanly via node:fs/promises.
  const w = await world();
  const t = await begin(w, "Do this.");
  const file = join(w.root, "run-data.txt");
  t.runBrief = { file, data: "Data", lead: `Constant\n${runFileLine(file)}` };
  w.rt.primaryHostId ??= "local";
  const plan = await w.rt.planWorker(S, t);
  expect(typeof plan).toBe("object");
});

test("restart overflow keeps open case mark and outward-action rule inline", async () => {
  const w = await world();
  const zh = (n: number) => "界".repeat(n);
  const t = await begin(w, `Start ${zh(9000)}`);
  Object.assign(t, {
    state: "running",
    threadId: "thr_old",
    instructions: [zh(9000)],
    lastInstruction: zh(20000),
  });
  transaction(w.rt.store.root, (j: { cases: Record<string, unknown> }) => {
    j.cases.c1 = { pending: [], flight: { key: "flight_1", dest: { thread: "thr_old" } } };
  });
  t.caseUpdate = { revision: t.revision, flight: "flight_1" };
  w.spawns.length = 0;
  await (
    w.rt as unknown as {
      respawn: (s: string, t: Task, c: string, o: object) => Promise<boolean>;
    }
  ).respawn(S, t, "error", { note: "again", reuseEnv: false });
  expect(w.spawns).toHaveLength(1);
  const inline = w.text(w.spawns[0] ?? []);
  expect(inline).toContain("Never repeat an outward action that already happened.");
  const row = {
    seq: 1,
    type: "client/turn/requested",
    data: { originPluginId: "agents", input: w.spawns[0] },
  };
  expect(markedTurns([row] as never, "flight_1", "agents").last).not.toBe("none");
});

test("queued change keeps the previous-instruction heading together with what it wraps", async () => {
  const w = await world();
  const zh = (n: number) => "界".repeat(n);
  const t = await begin(w, `OLD-ORDER ${zh(7000)}`, { brief: `OLD-NOTE ${zh(6500)}` });
  Object.assign(t, { state: "queued", threadId: null });
  await userTurn(w.store, S, `NEW-ORDER ${zh(7000)}`);
  await tellTask(w.rt, S, { ref: t.ref, message: "", mode: "queue" });
  const p = await w.rt.planWorker(S, t);
  if (typeof p === "string") throw new Error(p);
  const priv = (p.input[0] as Item).text ?? "";
  const head = priv.includes("Previous instruction, still to be completed where applicable:");
  expect(priv.includes("OLD-ORDER")).toBe(head);
});

test("idle retry of a very long start fits inside WORK_INPUT_BYTES via attachment", async () => {
  const w = await world();
  const t = await begin(w, `Start ${"w".repeat(200_000)} END-OF-ORDER`);
  Object.assign(t, { state: "failed", threadId: "thr_old" });
  await retryTask(w.rt, S, t.ref);
  expect(w.sends).toHaveLength(1);
  const m = w.text(w.sends[0] ?? []);
  expect(Buffer.byteLength(m, "utf8")).toBeLessThanOrEqual(WORK_INPUT_BYTES);
});

test("queued change to a carded work on another machine is accepted", async () => {
  const w = await world();
  w.rt.primaryHostId = "host_other";
  await w.store.append(S, { kind: "agent", text: `Reply ${"r".repeat(20_000)}` } as never);
  const t = await begin(w, `Start ${"w".repeat(15_000)}`, { card: "EX-1" });
  Object.assign(t, { state: "queued", threadId: null, hostId: "host_1" });
  await userTurn(w.store, S, "Edit.");
  await tellTask(w.rt, S, { ref: t.ref, message: "Note two.", mode: "queue" });
  const p = await w.rt.planWorker(S, t);
  expect(typeof p).toBe("object");
});

test("owner relay text comes after supplied files", async () => {
  const w = await world();
  const planned = await planStartInput(w.rt, "proj_personal", [{ kind: "user", text: "Do it." }], {
    shown: "Do it.",
    relayText: "Owner relay line.",
    supplied: [{ type: "localFile", path: "attached.txt", sourceProjectId: "proj_personal" }],
  });
  const fileIdx = planned.input.findIndex(
    (i) => i.type === "localFile" && i.path === "attached.txt",
  );
  const relayIdx = planned.input.findIndex(
    (i) => i.type === "text" && i.text === "Owner relay line.",
  );
  expect(fileIdx).toBeGreaterThan(-1);
  expect(relayIdx).toBeGreaterThan(fileIdx);
});

test("planner never drops an independent visible line not carried in parts", async () => {
  const w = await world();
  const shown = "v".repeat(WORK_INPUT_BYTES);
  const plan = (from: string[], shownFrom: string[]) =>
    planStartInput(w.rt, "proj_personal", [{ kind: "user", text: `Body ${shown}`, from }], {
      shown,
      shownFrom,
      supplied: [],
    });
  // The same letters inside another part are no evidence: only the source's id is.
  for (const shownFrom of [[], ["e_2"], ["e_1", "e_2"]])
    await expect(plan(["e_1"], shownFrom)).rejects.toThrow(
      "the required instructions do not fit in one message",
    );
  expect((await plan(["e_1", "e_2"], ["e_1", "e_2"])).delivery).toBeDefined();
});

test("two long user messages of one queued work start, also after a reload", async () => {
  const w = await world();
  const t = await begin(w, `ONE ${"я".repeat(30_000)}`);
  Object.assign(t, { state: "queued", threadId: null });
  await userTurn(w.store, S, `TWO ${"я".repeat(30_000)}`);
  await tellTask(w.rt, S, { ref: t.ref, message: "", mode: "queue" });
  const saved = new Store(w.root);
  await saved.loadAll();
  for (const task of [t, saved.task(S, t.ref) as Task]) {
    expect(task.wordsFrom).toHaveLength(2);
    expect(typeof (await w.rt.planWorker(S, task))).toBe("object");
  }
});

test("unconfirmed REQUEST emits one keyed notice per start dispatch and creates no phantom task", async () => {
  const w = await world();
  setCardIo({ known: async () => true, comment: async () => ({ ok: true, detail: "" }) } as never);
  await userTurn(w.store, S, "Do it.");
  const args = {
    title: "Example",
    brief: "Note.",
    kind: "other" as const,
    where: { mode: "scratch" as const },
    card: "EX-1",
  };
  for (let i = 0; i < 2; i++) {
    await expect(startTask(w.rt, S, args)).rejects.toThrow("did not confirm");
  }
  const notices = w.store.view(S).filter((e) => e.kind === "notice");
  expect(notices).toHaveLength(1);
  expect(notices[0]?.text).toBe(
    "Could not start «Example» because card EX-1 did not confirm the REQUEST comment.",
  );
  expect(w.store.require(S).tasks.tasks).toHaveLength(0);
});
