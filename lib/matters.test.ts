// B-168 step 1: a matter keeps one record and one thread with no time limit;
// each use carries only its own grants.
import { expect, test } from "bun:test";
import { fakeRuntime, startTurn, tick } from "./fakes.ts";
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
  expect(sends[0]?.input[0]?.text).not.toContain("Pre-approved extra actions for this follow-up");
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

// ----- step 2: the Matters block and the guard on matters ---------------------

import { mattersTable, recentTasks } from "./stateblock.ts";

function matterTask(i: number): Task {
  const t = unnamed(1000 + i);
  t.title = `Client${i} Surname${i}: residence permit`;
  t.brief = `Prepare the residence permit file for client Client${i} Surname${i} (@client_${i}), case folder 2026_${i}_CLIENT${i}.`;
  t.finishedAt = ago((40 - i) * DAY);
  t.matter = {
    key: `client${i} surname${i}`,
    title: `Client${i} Surname${i}`,
    uses: 1,
    lastUseAt: ago((40 - i) * DAY),
  };
  return t;
}

test("done 3: 35 open matters; an unnamed start about matter 33 is refused once naming the key; separate: true starts", async () => {
  const { rt, rec } = await world();
  for (let i = 0; i < 35; i++) rec.tasks.tasks.push(matterTask(i));
  await userTurn(rt, "по клиенту 33");
  const args = start("Client33 Surname33: residence permit appointment", {
    kind: "other",
    brief:
      "Book the residence permit appointment for client Client33 Surname33 (@client_33), case folder 2026_33_CLIENT33.",
  });
  await expect(startTask(rt, "s", args)).rejects.toThrow(/matter: "client33 surname33"/);
  const out = await startTask(rt, "s", { ...args, separate: true });
  // AGT-308: the user's own message starts its work whatever the limit.
  expect(out.state).toBe("starting");
  // Naming the matter goes on in its record instead (refused here only because it has no thread).
  const known = rec.tasks.tasks.find((t) => t.matter?.key === "client33 surname33") as Task;
  known.threadId = "thr_c33";
  const again = await startTask(rt, "s", { ...args, matter: "Client33 Surname33" });
  expect(again.ref).toBe(known.ref);
});

test("done 8: the Matters block holds at most 30, newest first, and stays small", () => {
  const tasks = Array.from({ length: 35 }, (_, i) => matterTask(i));
  const lines = mattersTable(tasks);
  expect(lines).toHaveLength(30);
  expect(lines[0]).toContain("client34 surname34");
  expect(lines.join("\n").length).toBeLessThan(32_000);
  // Unnamed recent work is chosen by count, not by age; matters are not in it.
  const old = Array.from({ length: 8 }, (_, i) => {
    const t = unnamed(i);
    t.finishedAt = ago((100 + i) * DAY);
    return t;
  });
  expect(recentTasks([...old, ...tasks])).toHaveLength(6);
});

test("no reuse window is left in lib", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const dir = new URL(".", import.meta.url).pathname;
  for (const f of await readdir(dir)) {
    if (!f.endsWith(".ts") || f.endsWith(".test.ts")) continue;
    const text = await readFile(`${dir}${f}`, "utf8");
    expect(`${f}: ${/WINDOW_MS|isRecent\(/.test(text)}`).toBe(`${f}: false`);
  }
});

// ----- step 3: the matter's thread shows from use 2; Keep as thread / Hide ----

import { setMatterThread, tellTask } from "./tasks.ts";

async function world3() {
  const updates: Array<Record<string, unknown>> = [];
  const { rt } = await fakeRuntime(
    {
      send: async () => ({}),
      update: async (a: Record<string, unknown>) => updates.push(a),
    },
    catalog,
  );
  rt.settings = { ...rt.settings, maxWorkers: 0 };
  return { rt, updates, rec: rt.store.require("s") };
}

test("done 4: use 2 shows the thread under its title, once; an unnamed start stays hidden", async () => {
  const { rt, updates, rec } = await world3();
  await userTurn(rt);
  const first = await startTask(rt, "s", start("Ivanov form", { matter: "Ivanov NIE" }));
  const task = rec.tasks.tasks.find((t) => t.ref === first.ref) as Task;
  expect(updates).toEqual([]);
  Object.assign(task, { state: "done", threadId: "thr_m1" });
  await userTurn(rt, "дальше по Иванову");
  await startTask(rt, "s", start("Ivanov passport", { matter: "Ivanov NIE" }));
  expect(updates).toEqual([
    { threadId: "thr_m1", visibility: "visible", title: "Ivanov NIE", parentThreadId: null },
  ]);
  expect(task.matter?.shown).toBe(true);
  task.state = "done";
  await userTurn(rt, "и ещё");
  await startTask(rt, "s", start("Ivanov photo", { matter: "Ivanov NIE" }));
  expect(updates).toHaveLength(1);
  const u = await startTask(rt, "s", start("Weather"));
  expect(rec.tasks.tasks.find((t) => t.ref === u.ref)?.matter).toBeUndefined();
  expect(updates).toHaveLength(1);
});

test("done 4: a tell on finished unnamed work from a later user turn makes it a matter and shows it", async () => {
  const { rt, updates, rec } = await world3();
  const t = unnamed(1);
  t.title = "Petrova: TIE appointment";
  t.turn = "c_999999";
  rec.tasks.tasks.push(t);
  await userTurn(rt, "что там с Петровой");
  await tellTask(rt, "s", { ref: t.ref, message: "Check the appointment again.", mode: "queue" });
  expect(t.matter).toMatchObject({ key: "petrova tie appointment", uses: 2 });
  expect(updates[0]).toMatchObject({ threadId: t.threadId, visibility: "visible" });
});

test("Hide keeps a matter's thread out of the sidebar on later uses; Keep as thread brings it back", async () => {
  const { rt, updates, rec } = await world3();
  await userTurn(rt);
  const first = await startTask(rt, "s", start("Ivanov form", { matter: "Ivanov NIE" }));
  const task = rec.tasks.tasks.find((t) => t.ref === first.ref) as Task;
  Object.assign(task, { state: "done", threadId: "thr_m1" });
  await setMatterThread(rt, "s", task.ref, false);
  expect(updates.at(-1)).toEqual({ threadId: "thr_m1", visibility: "hidden" });
  await userTurn(rt, "дальше");
  await startTask(rt, "s", start("Ivanov passport", { matter: "Ivanov NIE" }));
  expect(updates).toHaveLength(1);
  await setMatterThread(rt, "s", task.ref, true);
  expect(updates.at(-1)).toMatchObject({ visibility: "visible", parentThreadId: null });
  expect(task.matter?.shown).toBe(true);
});

// ----- step 4: a successor thread on the same record -------------------------

async function world4(thread: Record<string, unknown>, usedTokens: number | null) {
  const updates: Array<Record<string, unknown>> = [];
  const sends: string[] = [];
  const { rt } = await fakeRuntime(
    {
      send: async (a: { threadId: string }) => sends.push(a.threadId),
      update: async (a: Record<string, unknown>) => updates.push(a),
      get: async ({ threadId }: { threadId: string }) => ({ id: threadId, ...thread }),
      context: async () => ({ usage: usedTokens === null ? null : { usedTokens } }),
    },
    {
      ...catalog,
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
  rt.settings = { ...rt.settings, maxWorkers: 0 };
  const rec = rt.store.require("s");
  await userTurn(rt);
  const first = await startTask(rt, "s", start("Ivanov form", { matter: "Ivanov NIE" }));
  const task = rec.tasks.tasks.find((t) => t.ref === first.ref) as Task;
  Object.assign(task, {
    state: "done",
    threadId: "thr_m1",
    provider: "claude-code",
    result: { status: "done", text: "Form filled.\nFILES:\n/x/form.pdf", turnId: "u1" },
  });
  await userTurn(rt, "дальше по Иванову");
  return { rt, updates, sends, rec, task };
}

test("done 6 (AGT-339, D-032): a full thread is compacted in place, no new thread", async () => {
  const { rt, updates, sends, rec, task } = await world4({ status: "idle" }, 130_000);
  const out = await startTask(rt, "s", start("Ivanov passport", { matter: "Ivanov NIE" }));
  expect(out.ref).toBe(task.ref);
  expect(rec.tasks.tasks.filter((t) => t.matter?.key === "ivanov nie")).toHaveLength(1);
  expect(task.threadId).toBe("thr_m1");
  expect(task.matter?.prev).toBeUndefined();
  expect(sends).toEqual(["thr_m1"]);
  expect(updates.some((u) => u.archived)).toBe(false);
});

test("done 6: under the limit the same thread goes on; a provider change starts a new one", async () => {
  const a = await world4({ status: "idle" }, 20_000);
  await startTask(a.rt, "s", start("Ivanov passport", { matter: "Ivanov NIE" }));
  expect(a.sends).toEqual(["thr_m1"]);
  expect(a.task.matter?.prev).toBeUndefined();
  const b = await world4({ status: "idle" }, 20_000);
  const why = await (await import("./tasks.ts")).successorReason(
    b.rt,
    { ...b.task, threadId: "thr_m1" },
    start("x", { provider: "codex" }),
    null,
  );
  expect(why).toBe("provider");
  const same = await (await import("./tasks.ts")).successorReason(
    b.rt,
    { ...b.task, threadId: "thr_m1" },
    start("x", { provider: "claude-code", model: "other" }),
    null,
  );
  expect(same).toBeNull();
});

test("AGT-237: a successor uses the stored matter title, capped at 300 characters", async () => {
  const { rt, task } = await world4({ status: "idle" }, 20_000);
  if (!task.matter) throw new Error("expected a stored matter");
  task.matter.title = "Old matter " + "x".repeat(340);
  const out = await startTask(
    rt,
    "s",
    start("Continue", { matter: "Ivanov NIE", provider: "codex" }),
  );
  expect(out.ref).toBe(task.ref);
  const line = task.brief.split("\n").find((row) => row.startsWith("Part of: "));
  expect(line).toBe(`Part of: ${task.matter.title.slice(0, 300)}`);
});

test("done 5: an owner-archived matter thread closes the matter; the same key starts a new record with prev, the old thread untouched", async () => {
  const { rt, updates, sends, rec, task } = await world4({ status: "idle", archivedAt: 1 }, 1_000);
  const out = await startTask(rt, "s", start("Ivanov passport", { matter: "Ivanov NIE" }));
  expect(out.ref).not.toBe(task.ref);
  expect(task.matter?.closedAt).toBeTruthy();
  const fresh = rec.tasks.tasks.find((t) => t.ref === out.ref) as Task;
  expect(fresh.matter).toMatchObject({ key: "ivanov nie", prev: ["thr_m1"] });
  expect(sends).toEqual([]);
  expect(updates).toEqual([]);
});

// B-113 (AGT-102): pruned work leaves no hidden thread behind.
test("prune archives the worker thread of pruned work; a routed message's thread stays", async () => {
  const archived: string[] = [];
  const { rt } = await fakeRuntime(
    { archive: async (a: { threadId: string }) => void archived.push(a.threadId) },
    catalog,
  );
  const rec = rt.store.require("s");
  for (let i = 0; i < 23; i++) {
    const t = unnamed(i);
    t.threadId = `thr_w${i}`;
    if (i === 0) Object.assign(t, { route: { threadId: "thr_other" } });
    rec.tasks.tasks.push(t);
  }
  rt.pruneTasks("s");
  await tick();
  expect(rec.tasks.tasks).toHaveLength(20);
  expect(archived).toEqual(["thr_w1", "thr_w2"]);
});
