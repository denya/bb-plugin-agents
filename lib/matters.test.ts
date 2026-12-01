// B-168 step 1: a matter keeps one record and one thread with no time limit;
// each use carries only its own grants.
import { expect, test } from "bun:test";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { findMatter, matterKey } from "./matters.ts";
import { startTask } from "./tasks.ts";
import type { Task } from "./types.ts";

const catalog = {
  providers: {
    list: async () => [],
    models: async () => ({
      models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
      modelLoadError: null,
    }),
  },
};

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
let n = 0;
async function userTurn(rt: Rt, text = "дальше по клиенту") {
  n += 1;
  const entry = await rt.store.append("s", {
    kind: "user",
    text,
    clientKey: `ck_${String(n).padStart(16, "m")}`,
    sender: { kind: "user" },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: n,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  });
  if (!entry) throw new Error("append failed");
  startTurn(rt.store.require("s").agent.frontDesk, entry.id);
}

const DAY = 86_400_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

function unnamed(i: number): Task {
  return {
    ref: `t_u${String(i).padStart(4, "0")}`,
    title: `One-off ${i}`,
    kind: "other",
    state: "done",
    threadId: `thr_u${i}`,
    spawnTicket: null,
    spawnTicketAt: null,
    projectId: "proj_personal",
    environmentId: null,
    hostId: null,
    provider: "w",
    model: "w",
    modelLabel: "W",
    reasoning: null,
    turn: null,
    where: { mode: "scratch" },
    sources: [],
    attachments: [],
    authorised: [],
    wake: false,
    wakeDelivery: null,
    brief: "x",
    lastInstruction: null,
    revision: 1,
    eventCursor: 0,
    needsYou: null,
    result: null,
    stoppedByPlugin: false,
    createdAt: ago(DAY - i * 1000),
    startedAt: null,
    finishedAt: ago(DAY - i * 1000),
    closedAt: null,
  } as Task;
}

async function world() {
  const sends: Array<{ threadId: string; input: Array<{ text?: string }> }> = [];
  const { rt } = await fakeRuntime(
    { send: async (a: (typeof sends)[number]) => sends.push(a) },
    catalog,
  );
  rt.settings = { ...rt.settings, maxWorkers: 0 };
  return { rt, sends, rec: rt.store.require("s") };
}

const start = (title: string, extra: Record<string, unknown> = {}) => ({
  title,
  brief: `Do ${title}.`,
  kind: "text" as const,
  where: { mode: "scratch" as const },
  ...extra,
});

test("matterKey: case, punctuation and Unicode forms do not split a matter", () => {
  expect(matterKey("ООО „Ромашка“ — NIE")).toBe(matterKey("ооо ромашка nie"));
  expect(matterKey("Ivanov, NIE!")).toBe("ivanov nie");
  expect(matterKey("ﬁle Ｉｖａｎｏｖ")).toBe("file ivanov");
});

test("done 1: the same matter 30 days later, 25 one-offs between → one record, one thread, revision 2", async () => {
  const { rt, sends, rec } = await world();
  await userTurn(rt);
  const first = await startTask(rt, "s", start("Ivanov: NIE form", { matter: "Ivanov NIE" }));
  const task = rec.tasks.tasks.find((t) => t.ref === first.ref) as Task;
  expect(task.matter).toMatchObject({ key: "ivanov nie", uses: 1 });
  // It ran and finished a month ago.
  Object.assign(task, { state: "done", threadId: "thr_m1", finishedAt: ago(30 * DAY) });
  task.matter = { ...task.matter, lastUseAt: ago(30 * DAY) } as NonNullable<Task["matter"]>;
  for (let i = 0; i < 25; i++) rec.tasks.tasks.push(unnamed(i));
  rt.pruneTasks("s");
  expect(rec.tasks.tasks.some((t) => t.ref === first.ref)).toBe(true);
  await userTurn(rt, "Иванов прислал паспорт");
  const again = await startTask(rt, "s", start("Ivanov passport", { matter: "ivanov, NIE" }));
  expect(again.ref).toBe(first.ref);
  expect(again.note).toContain("Continued matter");
  expect(rec.tasks.tasks.filter((t) => t.matter?.key === "ivanov nie")).toHaveLength(1);
  expect(sends.map((s) => s.threadId)).toEqual(["thr_m1"]);
  expect(task.revision).toBe(2);
  expect(task.matter?.uses).toBe(2);
});

test("done 2: prune keeps 20 one-offs and every open matter; a closed one is pruned like the rest", async () => {
  const { rt, rec } = await world();
  for (let i = 0; i < 25; i++) rec.tasks.tasks.push(unnamed(i));
  for (const [i, closed] of [
    [100, false],
    [101, false],
    [102, true],
  ] as const) {
    const t = unnamed(i);
    t.finishedAt = ago(90 * DAY);
    t.matter = {
      key: `m${i}`,
      title: `M${i}`,
      uses: 1,
      lastUseAt: ago(90 * DAY),
      ...(closed ? { closedAt: ago(80 * DAY) } : {}),
    };
    rec.tasks.tasks.push(t);
  }
  rt.pruneTasks("s");
  const left = rec.tasks.tasks;
  expect(left.filter((t) => !t.matter)).toHaveLength(20);
  expect(left.filter((t) => t.matter && !t.matter.closedAt).map((t) => t.matter?.key)).toEqual([
    "m100",
    "m101",
  ]);
  expect(left.some((t) => t.matter?.key === "m102")).toBe(false);
});

test("done 7: use 1's grant does not carry to use 2", async () => {
  const { rt, sends, rec } = await world();
  await userTurn(rt, "отправь Иванову форму");
  const first = await startTask(
    rt,
    "s",
    start("Ivanov form", { matter: "Ivanov NIE", authorised: ["send the form to Ivanov"] }),
  );
  const task = rec.tasks.tasks.find((t) => t.ref === first.ref) as Task;
  expect(task.authorised).toEqual(["send the form to Ivanov"]);
  Object.assign(task, { state: "done", threadId: "thr_m1" });
  await userTurn(rt, "проверь ответ Иванова");
  await startTask(rt, "s", start("Ivanov reply", { matter: "Ivanov NIE" }));
  expect(task.authorised).toEqual([]);
  expect(sends[0]?.input[0]?.text).toContain("Do Ivanov reply.");
  expect(sends[0]?.input[0]?.text).not.toContain("Authorised outside actions for this follow-up");
});

test("judge, image and unnamed work get no matter; an unnamed start of a known matter starts new work", async () => {
  const { rt, rec } = await world();
  await userTurn(rt);
  const j = await startTask(rt, "s", start("Check", { kind: "judge", matter: "Ivanov NIE" }));
  expect(rec.tasks.tasks.find((t) => t.ref === j.ref)?.matter).toBeUndefined();
  const u = await startTask(rt, "s", start("Weather in Madrid"));
  expect(rec.tasks.tasks.find((t) => t.ref === u.ref)?.matter).toBeUndefined();
  expect(findMatter(rec.tasks.tasks, "ivanov nie")).toBeNull();
});
