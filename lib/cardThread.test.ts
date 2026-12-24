// AGT-574: the next work on a card goes on in the agent's newest finished
// thread for it; anything independent gets a new one.
import { afterAll, expect, test } from "bun:test";
import { cardIo, setCardIo } from "./cardComment.ts";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { type StartArgs, startTask } from "./tasks.ts";
import type { ExchangeRef, Task } from "./types.ts";
import { matterRows } from "./workerThreads.ts";

const realIo = cardIo();
afterAll(() => setCardIo(realIo));

async function world(opts: { archived?: boolean; used?: number; refuse?: boolean } = {}) {
  // Never the real board: every call of the card port is a stub here.
  setCardIo({
    known: async () => true,
    comment: async () => ({ ok: true, detail: "{}", id: "comment-1" }),
  });
  const sends: Array<{ threadId: string; text: string; compactFirst?: true }> = [];
  const { rt } = await fakeRuntime(
    {
      send: async (a: {
        threadId: string;
        compactFirst?: true;
        input: Array<{ text?: string }>;
      }) => {
        if (opts.refuse) throw Object.assign(new Error("refused"), { status: 409 });
        sends.push({
          threadId: a.threadId,
          text: a.input.map((i) => i.text ?? "").join("\n"),
          ...(a.compactFirst ? { compactFirst: true } : {}),
        });
        return {};
      },
      update: async () => ({}),
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        providerId: "claude-code",
        status: "idle",
        projectId: "proj_personal",
        environmentId: null,
        ...(opts.archived ? { archivedAt: "2026-12-17T10:00:00Z" } : {}),
      }),
      context: async () => ({
        usage: { usedTokens: opts.used ?? 1_000, modelContextWindow: 1_000_000 },
      }),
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
  rt.settings = { ...rt.settings, maxWorkers: 3 };
  const rec = rt.store.require("s");
  const turn = async (text: string, replyTo: string | null = null) => {
    const e = await rt.store.append("s", {
      kind: "user",
      text,
      clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "0")}`,
      sender: { kind: "user" },
      replyTo,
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
  const start = (extra: Partial<StartArgs> = {}) =>
    startTask(rt, "s", {
      title: "Second step",
      brief: "Do the second step.",
      kind: "text",
      where: { mode: "scratch" },
      card: "AGT-1",
      ...extra,
    });
  await turn("Do the first step");
  const first = await start({
    title: "First step",
    brief: "Do the first step.",
    authorised: ["push main"],
  });
  const task = rec.tasks.tasks.find((t) => t.ref === first.ref) as Task;
  Object.assign(task, {
    state: "done",
    threadId: "thr_first",
    provider: "claude-code",
    model: "w",
    finishedAt: new Date().toISOString(),
  });
  await turn("Now the second step");
  return { rt, rec, sends, task, start, turn };
}

test("AGT-574: work on the same card goes on in its thread, with its own approvals and no matter", async () => {
  const w = await world();
  expect(w.task.authorised).toEqual(["push main"]);
  const out = await w.start({ why: "the first step is ready" });
  expect(out.ref).toBe(w.task.ref);
  expect(w.sends[0]?.text).toContain("Why, as the front desk put it: «the first step is ready».");
  expect(out.note).toContain("Went on in the earlier work on AGT-1");
  expect(w.sends.map((s) => s.threadId)).toEqual(["thr_first"]);
  expect(w.sends[0]?.text).not.toContain("lasting matter");
  expect(w.rec.tasks.tasks).toHaveLength(1);
  expect(w.task).toMatchObject({ authorised: [], boardCard: "AGT-1", state: "running" });
  expect(w.task.matter).toBeUndefined();
  expect(matterRows(w.rec.tasks.tasks).open).toEqual([]);
});

test("AGT-574: a full thread is compacted first; one BB refuses gives way to a new thread", async () => {
  const full = await world({ used: 900_000 });
  expect((await full.start()).ref).toBe(full.task.ref);
  expect(full.sends[0]?.compactFirst).toBe(true);
  for (const used of [900_000, 1_000]) {
    const refused = await world({ used, refuse: true });
    expect((await refused.start()).ref).not.toBe(refused.task.ref);
    expect(refused.task.state).toBe("done");
  }
});

test("AGT-574: independent, different, running, stopped or archived work gets a new thread", async () => {
  const exchange = { id: "x_1", asker: "other", depth: 1, chain: ["other", "s"] } as ExchangeRef;
  const cases: Array<[string, Partial<StartArgs>, Partial<Task>?, { archived?: boolean }?]> = [
    ["separate", { separate: true }],
    ["second check", { verify: true }],
    ["judge", { kind: "judge" }],
    ["other place", {}, { where: { mode: "read", path: "/elsewhere" } }],
    ["other model", {}, { model: "older" }],
    ["other card", { card: "AGT-2" }],
    ["running", {}, { state: "running" }],
    ["stopped", {}, { state: "stopped" }],
    ["waiting", {}, { state: "needs_you" }],
    ["routine", {}, { fromRoutine: true }],
    ["other asker", {}, { exchange }],
    ["archived", {}, {}, { archived: true }],
  ];
  for (const [name, args, task, opts] of cases) {
    const w = await world(opts);
    Object.assign(w.task, task);
    const out = await w.start(args);
    expect([name, out.ref === w.task.ref, w.sends.length]).toEqual([name, false, 0]);
  }
  const same = await world();
  same.task.turn = same.rec.agent.frontDesk.turnEntryId;
  expect((await same.start()).ref).not.toBe(same.task.ref);
});

test("AGT-574: another agent's request says to answer from what it holds; its result back does not", async () => {
  const { rt } = await world();
  const exchange = { id: "x_1", asker: "other", depth: 1, chain: ["other", "s"], origin: "user" };
  const prompt = (returnOf?: object) =>
    JSON.stringify(
      (rt as unknown as { buildInput: (slug: string, opts: object) => unknown }).buildInput("s", {
        text: "Decide on the attached finding.",
        attachments: [],
        sender: { kind: "agent", slug: "other", exchange, ...(returnOf ? { returnOf } : {}) },
      }),
    );
  expect(prompt()).toContain("answer from them in this turn");
  expect(prompt({ kind: "result", title: "Finding" })).not.toContain("answer from them in this");
});

test("AGT-600: a reply goes on in the work it answers, not in the newest work on the card", async () => {
  const w = await world();
  const other = { ...structuredClone(w.task), ref: "t_other1", title: "Other subject" };
  other.threadId = "thr_other";
  other.createdAt = "2026-12-01T10:00:00.000Z";
  w.rec.tasks.tasks.push(other);
  await w.turn("And the second step of this one", other.ref);
  // The newest work on the card has another subject: the reply does not go into it.
  expect((await w.start()).ref).toBe(other.ref);
});
