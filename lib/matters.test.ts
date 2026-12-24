// B-168 step 1: a matter keeps one record and one thread with no time limit;
// each use carries only its own grants.
import { describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { rpcContract } from "../contract.ts";
import { workUserSource } from "./exchange.ts";
import { fakeRuntime, startTurn, tick, waitFor } from "./fakes.ts";
import { DESK_TEXT_HEADING, USER_INSTRUCTION_HEADING } from "./handoffPhrases.ts";
import { backfillMatterSections, findMatter, matterKey, showMatterThread } from "./matters.ts";
import { fence } from "./seed.ts";
import { retryTask, setMatterArchived, startTask, tellTask } from "./tasks.ts";
import { applyTidy, planTidy, undoTidy } from "./tidyThreads.ts";
import type { Task } from "./types.ts";
import { workerBackground } from "./workBrief.ts";
import { matterRows } from "./workerThreads.ts";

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
  expect(matterKey("ООО „Ромашка“ — Boiler")).toBe(matterKey("ооо ромашка boiler"));
  expect(matterKey("Ivanov, Boiler!")).toBe("ivanov boiler");
  expect(matterKey("ﬁle Ｉｖａｎｏｖ")).toBe("file ivanov");
});

test("done 1: the same matter 30 days later, 25 one-offs between → one record, one thread, revision 2", async () => {
  const { rt, sends, rec } = await world();
  await userTurn(rt);
  const first = await startTask(rt, "s", start("Ivanov: Boiler form", { matter: "Ivanov Boiler" }));
  const task = rec.tasks.tasks.find((t) => t.ref === first.ref) as Task;
  expect(task.matter).toMatchObject({ key: "ivanov boiler", uses: 1 });
  // It ran and finished a month ago.
  Object.assign(task, { state: "done", threadId: "thr_m1", finishedAt: ago(30 * DAY) });
  task.matter = { ...task.matter, lastUseAt: ago(30 * DAY) } as NonNullable<Task["matter"]>;
  for (let i = 0; i < 25; i++) rec.tasks.tasks.push(unnamed(i));
  rt.pruneTasks("s");
  expect(rec.tasks.tasks.some((t) => t.ref === first.ref)).toBe(true);
  await userTurn(rt, "Иванов прислал паспорт");
  const again = await startTask(rt, "s", start("Ivanov passport", { matter: "ivanov, Boiler" }));
  expect(again.ref).toBe(first.ref);
  expect(again.note).toContain("Continued matter");
  expect(rec.tasks.tasks.filter((t) => t.matter?.key === "ivanov boiler")).toHaveLength(1);
  expect(sends.map((s) => s.threadId)).toEqual(["thr_m1"]);
  expect(task.revision).toBe(2);
  expect(task.matter?.uses).toBe(2);
});

test("done 2: prune keeps 20 one-offs and every matter, including archived ones", async () => {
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
  expect(matterRows(left).archive.map((m) => m.title)).toEqual(["M102"]);
});

test("done 7: use 1's grant does not carry to use 2", async () => {
  const { rt, sends, rec } = await world();
  await userTurn(rt, "отправь Иванову форму");
  const first = await startTask(
    rt,
    "s",
    start("Ivanov form", { matter: "Ivanov Boiler", authorised: ["send the form to Ivanov"] }),
  );
  const task = rec.tasks.tasks.find((t) => t.ref === first.ref) as Task;
  expect(task.authorised).toEqual(["send the form to Ivanov"]);
  Object.assign(task, { state: "done", threadId: "thr_m1" });
  await userTurn(rt, "проверь ответ Иванова");
  await startTask(rt, "s", start("Ivanov reply", { matter: "Ivanov Boiler" }));
  expect(task.authorised).toEqual([]);
  expect(sends[0]?.input[0]?.text).toContain("проверь ответ Иванова");
  // AGT-642: the note comes as the work's part, never as an approval.
  expect(sends[0]?.input[0]?.text).toContain(`${DESK_TEXT_HEADING}\n${fence("Do Ivanov reply.")}`);
  expect(sends[0]?.input[0]?.text).not.toContain("Pre-approved extra actions for this follow-up");
});

test("judge, image and unnamed work get no matter; an unnamed start of a known matter starts new work", async () => {
  const { rt, rec } = await world();
  await userTurn(rt);
  const j = await startTask(rt, "s", start("Check", { kind: "judge", matter: "Ivanov Boiler" }));
  expect(rec.tasks.tasks.find((t) => t.ref === j.ref)?.matter).toBeUndefined();
  const u = await startTask(rt, "s", start("Weather in Madrid"));
  expect(rec.tasks.tasks.find((t) => t.ref === u.ref)?.matter).toBeUndefined();
  expect(findMatter(rec.tasks.tasks, "ivanov boiler")).toBeNull();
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

// ----- step 3: only a reason shows the matter's thread (AGT-557); Show / Hide ----

import { setMatterThread } from "./tasks.ts";

async function world3() {
  const updates: Array<Record<string, unknown>> = [];
  const { rt } = await fakeRuntime(
    {
      send: async () => ({}),
      update: async (a: Record<string, unknown>) => updates.push(a),
    },
    { ...catalog, threadSections: { list: async () => [{ id: "sec_a", name: "Agents" }] } },
  );
  rt.settings = { ...rt.settings, maxWorkers: 0 };
  return { rt, updates, rec: rt.store.require("s") };
}

test("AGT-557: five uses show nothing; a reason shows the thread at once, under its title", async () => {
  const { rt, updates, rec } = await world3();
  await userTurn(rt);
  const first = await startTask(rt, "s", start("Ivanov form", { matter: "Ivanov Boiler" }));
  const task = rec.tasks.tasks.find((t) => t.ref === first.ref) as Task;
  expect(updates).toEqual([]);
  Object.assign(task, { state: "done", threadId: "thr_m1" });
  for (const what of ["passport", "photo", "fee", "address"]) {
    await userTurn(rt, `дальше по Иванову: ${what}`);
    await startTask(rt, "s", start(`Ivanov ${what}`, { matter: "Ivanov Boiler" }));
    task.state = "done";
  }
  expect(task.matter?.uses).toBe(5);
  expect(updates).toEqual([]);
  await userTurn(rt, "сделай постоянный тред");
  const kept = await startTask(
    rt,
    "s",
    start("Ivanov visit", { matter: "Ivanov Boiler", keep: "you asked for it" }),
  );
  expect(updates).toEqual([
    {
      threadId: "thr_m1",
      visibility: "visible",
      title: "Ivanov Boiler",
      parentThreadId: null,
      sectionId: "sec_a",
    },
  ]);
  expect(task.matter).toMatchObject({ shown: true, keep: "you asked for it" });
  expect(kept.note).toContain("you asked for it");
  const u = await startTask(rt, "s", start("Weather"));
  expect(rec.tasks.tasks.find((t) => t.ref === u.ref)?.matter).toBeUndefined();
  expect(updates).toHaveLength(1);
});

test("AGT-557: another agent's shown thread is the one this subject goes on in", async () => {
  const { rt, rec } = await world3();
  await rt.store.create({ ...structuredClone(rec.agent), slug: "other", name: "Other" }, "");
  const theirs = unnamed(1);
  theirs.matter = { key: "trip", title: "Trip", uses: 1, lastUseAt: ago(1), shown: true };
  rt.store.require("other").tasks.tasks.push(theirs);
  await userTurn(rt);
  await expect(
    startTask(rt, "s", start("Book a hotel", { matter: "Trip", keep: "every trip" })),
  ).rejects.toThrow(/«Trip» already has its thread with the agent «Other»/);
  expect(rec.tasks.tasks).toEqual([]);
});

test("AGT-411: a matter's new use replaces the previous follow-up source", async () => {
  const { rt, rec } = await world3();
  await userTurn(rt, "Open work on the form.");
  const first = await startTask(rt, "s", start("Prepare the form", { matter: "Forms" }));
  const task = rec.tasks.tasks.find((t) => t.ref === first.ref) as Task;
  Object.assign(task, { state: "done", threadId: "thr_m1", tellTurn: task.turn });
  const current = "Проверь обновлённую форму.";
  await userTurn(rt, current);
  await startTask(rt, "s", start("Review the updated form", { matter: "Forms" }));
  expect(workUserSource(rt, "s", task)?.user).toMatchObject({ entryId: task.turn, text: current });
});

test("done 4: a tell on finished unnamed work from a later user turn keeps its context and shows nothing", async () => {
  const { rt, updates, rec } = await world3();
  const t = unnamed(1);
  t.title = "Petrova: TIE appointment";
  t.turn = "c_999999";
  rec.tasks.tasks.push(t);
  await userTurn(rt, "что там с Петровой");
  await tellTask(rt, "s", { ref: t.ref, message: "Check the appointment again.", mode: "queue" });
  expect(t.matter).toMatchObject({ key: "petrova tie appointment", uses: 2 });
  expect(updates).toEqual([]);
});

test("Hide keeps a matter's thread out of the sidebar on later uses; Show in BB brings it back", async () => {
  const { rt, updates, rec } = await world3();
  await userTurn(rt);
  const first = await startTask(rt, "s", start("Ivanov form", { matter: "Ivanov Boiler" }));
  const task = rec.tasks.tasks.find((t) => t.ref === first.ref) as Task;
  Object.assign(task, { state: "done", threadId: "thr_m1" });
  await setMatterThread(rt, "s", task.ref, false);
  expect(updates.at(-1)).toEqual({ threadId: "thr_m1", visibility: "hidden" });
  await userTurn(rt, "дальше");
  await startTask(rt, "s", start("Ivanov passport", { matter: "Ivanov Boiler" }));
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
  const first = await startTask(rt, "s", start("Ivanov form", { matter: "Ivanov Boiler" }));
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
  const out = await startTask(rt, "s", start("Ivanov passport", { matter: "Ivanov Boiler" }));
  expect(out.ref).toBe(task.ref);
  expect(rec.tasks.tasks.filter((t) => t.matter?.key === "ivanov boiler")).toHaveLength(1);
  expect(task.threadId).toBe("thr_m1");
  expect(task.matter?.prev).toBeUndefined();
  expect(sends).toEqual(["thr_m1"]);
  expect(updates.some((u) => u.archived)).toBe(false);
});

test("done 6: under the limit reuse the thread unless the worker model or provider changes", async () => {
  const a = await world4({ status: "idle" }, 20_000);
  await startTask(a.rt, "s", start("Ivanov passport", { matter: "Ivanov Boiler" }));
  expect(a.sends).toEqual(["thr_m1"]);
  expect(a.task.matter?.prev).toBeUndefined();
  const b = await world4({ status: "idle" }, 20_000);
  const why = await (await import("./tasks.ts")).successorReason(
    b.rt,
    { ...b.task, threadId: "thr_m1" },
    start("x", { provider: "codex" }),
  );
  expect(why).toBe("provider");
  const changedModel = await (await import("./tasks.ts")).successorReason(
    b.rt,
    { ...b.task, threadId: "thr_m1" },
    start("x", { provider: "claude-code", model: "other" }),
  );
  expect(changedModel).toBe("model");
});

test("AGT-237: a successor uses the stored matter title, capped at 300 characters", async () => {
  const { rt, task } = await world4({ status: "idle" }, 20_000);
  if (!task.matter) throw new Error("expected a stored matter");
  task.matter.title = `Old matter ${"x".repeat(340)}`;
  const out = await startTask(
    rt,
    "s",
    start("Continue", { matter: "Ivanov Boiler", provider: "codex" }),
  );
  expect(out.ref).toBe(task.ref);
  const line = task.brief.split("\n").find((row) => row.startsWith("Part of: "));
  expect(line).toBe(`Part of: ${task.matter.title.slice(0, 300)}`);
});

test("AGT-511: a successor's brief starts with the agent's background, then the user's words, then earlier work", async () => {
  const { rt, task } = await world4({ status: "idle" }, 20_000);
  await rt.store.writeFileText("s", "identity", "Agent for the Ivanov case.");
  const bg = await workerBackground(rt, "s");
  await startTask(rt, "s", start("Continue", { matter: "Ivanov Boiler", provider: "codex" }));
  expect(task.brief).toStartWith(`${bg}\n\n`);
  const words = task.brief.indexOf("дальше по Иванову");
  expect(words).toBeGreaterThan(bg.length);
  expect(task.brief.indexOf("Earlier work (reference)")).toBeGreaterThan(words);
});

test("done 5: an owner-archived matter thread closes the matter; the same key starts a new record with prev, the old thread untouched", async () => {
  const { rt, updates, sends, rec, task } = await world4({ status: "idle", archivedAt: 1 }, 1_000);
  const out = await startTask(rt, "s", start("Ivanov passport", { matter: "Ivanov Boiler" }));
  expect(out.ref).not.toBe(task.ref);
  expect(task.matter?.closedAt).toBeTruthy();
  const fresh = rec.tasks.tasks.find((t) => t.ref === out.ref) as Task;
  expect(fresh.matter).toMatchObject({ key: "ivanov boiler", prev: ["thr_m1"] });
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

test("AGT-557: shown threads of every agent go to the one section; placed threads stay", async () => {
  const personal = { id: "sec_personal", name: "Personal" };
  const sections = [personal];
  const positions = new Map<string, string>([["thr_u2", "sec_manual"]]);
  const { rt, store } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => ({ sectionId: positions.get(threadId) }),
      update: async ({ threadId, sectionId }: { threadId: string; sectionId?: string }) => {
        if (sectionId) positions.set(threadId, sectionId);
      },
    },
    {
      threadSections: {
        list: async () => sections,
        create: async ({ name }: { name: string }) => {
          const section = { name, id: "sec_created" };
          sections.push(section);
          return section;
        },
      },
    },
  );
  const rec = store.require("s");
  rec.agent.sectionId = "s_personal";
  store.sections.sections = [{ id: "s_personal", name: "Personal", collapsed: false }];
  const first = unnamed(1);
  const moved = unnamed(2);
  const third = unnamed(3);
  const sandbox = unnamed(4);
  rec.tasks.tasks.push(first, moved, third, sandbox);
  await setMatterThread(rt, "s", first.ref, true);
  // The agent's own group is called like a section of the user's: not used.
  expect(positions.get("thr_u1")).toBe("sec_created");
  await setMatterThread(rt, "s", moved.ref, true);
  expect(positions.get("thr_u2")).toBe("sec_manual");
  await setMatterThread(rt, "s", third.ref, true);
  expect(positions.get("thr_u3")).toBe("sec_created");
  expect(sections.map((s) => s.name)).toEqual(["Personal", "Agents"]);
  rec.agent.quietTest = true;
  await setMatterThread(rt, "s", sandbox.ref, true);
  expect(positions.has("thr_u4")).toBe(false);
});

test("AGT-380: backfill places only open shown matters without a section, once", async () => {
  const updates: Array<{ threadId: string; sectionId: string }> = [];
  const { rt, store } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => ({
        sectionId: threadId === "thr_u2" ? "sec_manual" : null,
      }),
      update: async (a: (typeof updates)[number]) => updates.push(a),
    },
    { threadSections: { list: async () => [{ id: "sec_f", name: "Agents" }] } },
  );
  const rec = store.require("s");
  rec.agent.sectionId = "s_f";
  store.sections.sections = [{ id: "s_f", name: "Family", collapsed: false }];
  for (const [i, shown, closed] of [
    [1, true, false],
    [2, true, false],
    [3, false, false],
    [4, true, true],
  ] as const) {
    const task = unnamed(i);
    task.matter = {
      key: task.ref,
      title: task.title,
      uses: 2,
      lastUseAt: ago(DAY),
      shown,
      ...(closed ? { closedAt: ago(1) } : {}),
    };
    rec.tasks.tasks.push(task);
  }
  await backfillMatterSections(rt);
  await backfillMatterSections(rt);
  expect(updates).toEqual([{ threadId: "thr_u1", sectionId: "sec_f" }]);
});

test("AGT-380: a shown matter's successor inherits the old BB section", async () => {
  const updates: Array<Record<string, unknown>> = [];
  const { rt, store } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        sectionId: threadId === "thr_u1" ? "sec_manual" : null,
        projectId: "proj_personal",
        status: "idle",
      }),
      spawn: async () => ({ id: "thr_successor" }),
      update: async (a: Record<string, unknown>) => updates.push(a),
    },
    catalog,
  );
  const rec = store.require("s");
  rec.agent.sectionId = "s_f";
  store.sections.sections = [{ id: "s_f", name: "Family", collapsed: false }];
  const task = unnamed(1);
  task.matter = { key: "tax", title: "Tax", shown: true, uses: 2, lastUseAt: ago(DAY) };
  rec.tasks.tasks.push(task);
  await userTurn(rt);
  expect(
    (await startTask(rt, "s", start("Continue", { matter: "Tax", provider: "codex" }))).ref,
  ).toBe(task.ref);
  expect(updates).toEqual([
    { threadId: "thr_u1", visibility: "hidden" },
    {
      threadId: "thr_successor",
      visibility: "visible",
      title: "Tax",
      parentThreadId: null,
      sectionId: "sec_manual",
    },
  ]);
});

test("archiving a matter keeps its ignored workspace file and reopens the same thread", async () => {
  const calls: string[] = [];
  const { rt, store } = await fakeRuntime(
    {
      send: async ({ threadId }: { threadId: string }) => calls.push(`send ${threadId}`),
      update: async ({ threadId, visibility }: { threadId: string; visibility: string }) =>
        calls.push(`${visibility} ${threadId}`),
      get: async () => ({ status: "idle", environmentId: "env_managed" }),
      archive: async ({ threadId }: { threadId: string }) => calls.push(`archive ${threadId}`),
      unarchive: async ({ threadId }: { threadId: string }) => calls.push(`unarchive ${threadId}`),
    },
    {
      ...catalog,
      environments: {
        get: async () => ({ workspaceProvisionType: "managed-worktree", path: store.root }),
      },
      plugins: {
        callRpc: async () => ({
          outcome: "available",
          workspace: { workingTree: { fileCount: 0 } },
        }),
      },
    },
  );
  const workspace = join(store.root, "fixture-workspace");
  await mkdir(workspace);
  const localFile = join(workspace, "only-copy.txt");
  await writeFile(join(workspace, ".gitignore"), "only-copy.txt\n");
  await writeFile(localFile, "Untracked work");
  expect(Bun.spawnSync(["git", "init", "-q"], { cwd: workspace }).exitCode).toBe(0);
  expect(Bun.spawnSync(["git", "check-ignore", "only-copy.txt"], { cwd: workspace }).exitCode).toBe(
    0,
  );

  const rec = store.require("s");
  const task = unnamed(50);
  task.matter = { key: "tax", title: "Tax", shown: true, uses: 2, lastUseAt: ago(30 * DAY) };
  task.finishedAt = ago(30 * DAY);
  rec.tasks.tasks.push(task);
  const log = store.view("s").length;
  expect(await setMatterArchived(rt, "s", task.ref, true)).toEqual({
    ok: true,
    kept: "workspace preserved",
  });
  expect(calls).toEqual(["hidden thr_u50"]);
  expect(task.state).toBe("done");
  expect(store.view("s")).toHaveLength(log);
  for (let i = 0; i < 25; i++) rec.tasks.tasks.push(unnamed(i));
  rt.pruneTasks("s");
  expect(matterRows(rec.tasks.tasks).archive.map((r) => r.ref)).toEqual([task.ref]);
  expect(await setMatterArchived(rt, "s", task.ref, false)).toEqual({ ok: true });
  expect(matterRows(rec.tasks.tasks).open.map((r) => r.ref)).toEqual([task.ref]);
  expect(await readFile(localFile, "utf8")).toBe("Untracked work");
  await userTurn(rt);
  const next = await startTask(rt, "s", start("Next tax step", { matter: "Tax" }));
  expect(next.ref).toBe(task.ref);
  expect(calls.filter((call) => call.endsWith("thr_u50"))).toEqual([
    "hidden thr_u50",
    "visible thr_u50",
    "send thr_u50",
  ]);
});

test("AGT-381: busy matters cannot archive, and a newer open matter blocks restoration", async () => {
  const calls: string[] = [];
  const { rt, store } = await fakeRuntime({
    get: async () => ({ status: "active" }),
    archive: async () => calls.push("archive"),
    unarchive: async () => calls.push("unarchive"),
  });
  const task = unnamed(1);
  task.matter = { key: "tax", title: "Tax", uses: 1, lastUseAt: ago(DAY) };
  const list = store.require("s").tasks.tasks;
  list.push(task);
  for (const state of ["queued", "running", "needs_you", "done"] as const) {
    task.state = state;
    await expect(setMatterArchived(rt, "s", task.ref, true)).rejects.toThrow(
      "Stop its work first.",
    );
    expect(task.matter.closedAt).toBeUndefined();
  }
  task.matter.closedAt = ago(1);
  const newer = unnamed(2);
  newer.matter = { key: "tax", title: "Tax", uses: 1, lastUseAt: ago(1) };
  list.push(newer);
  expect(await setMatterArchived(rt, "s", task.ref, false)).toEqual({
    ok: false,
    newer: { title: "Tax", threadId: "thr_u2" },
  });
  expect(task.matter.closedAt).toBeTruthy();
  expect(calls).toEqual([]);
});

test("an unknown thread can be archived locally without calling BB archive", async () => {
  const calls: string[] = [];
  const { rt, store } = await fakeRuntime({
    get: async () => {
      throw new Error("Unreachable");
    },
    update: async () => calls.push("update"),
    archive: async () => calls.push("archive"),
    unarchive: async () => calls.push("unarchive"),
  });
  const task = unnamed(1);
  task.matter = { key: "tax", title: "Tax", uses: 1, lastUseAt: ago(DAY) };
  const list = store.require("s").tasks.tasks;
  list.push(task);
  expect(await setMatterArchived(rt, "s", task.ref, true)).toEqual({
    ok: true,
    kept: "BB thread left unchanged",
  });
  expect(await setMatterArchived(rt, "s", task.ref, false)).toEqual({ ok: true });
  expect(matterRows(list).open[0]?.threadKept).toBeUndefined();
  expect(calls).toEqual([]);

  // Old records actually archived in BB can still be reopened.
  task.matter.closedAt = ago(1);
  expect(await setMatterArchived(rt, "s", task.ref, false)).toEqual({ ok: true });
  expect(calls).toEqual(["unarchive"]);
});

test("AGT-381: the archive RPC requires a boolean action and can return a thread conflict", () => {
  const method = rpcContract["tasks.matterArchive"];
  expect(method.input.safeParse({ slug: "s", task: "t_a", archived: false }).success).toBe(true);
  expect(method.input.safeParse({ slug: "s", task: "t_a" }).success).toBe(false);
  expect(
    method.output.safeParse({ ok: false, newer: { title: "Tax", threadId: "thr_a" } }).success,
  ).toBe(true);
});

describe("compaction", () => {
  type Send = { threadId: string; compactFirst?: true };

  async function compactWorld(usage: Record<string, unknown> | null, failCompact = false) {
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
      matter: "Ivanov Boiler",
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
        matter: "Ivanov Boiler",
        ...extra,
      });
    return { rt, sends, spawned, task, use };
  }

  test("C: 150k on a 1M window → a plain send in the same thread, no compaction", async () => {
    const w = await compactWorld({ usedTokens: 150_000, modelContextWindow: 1_000_000 });
    await w.use();
    expect(w.sends).toEqual([{ threadId: "thr_m1" }]);
    expect(w.spawned).toEqual([]);
  });

  test("D: over 80 % of its own window → one send with compactFirst, same thread, no successor", async () => {
    const w = await compactWorld({ usedTokens: 850_000, modelContextWindow: 1_000_000 });
    const out = await w.use();
    expect(w.sends).toEqual([{ threadId: "thr_m1", compactFirst: true }]);
    expect(w.spawned).toEqual([]);
    expect(w.task.threadId).toBe("thr_m1");
    expect(out.note).toContain("compacted first");
  });

  test("E: compaction fails → a successor with the plain reason", async () => {
    const w = await compactWorld({ usedTokens: 850_000, modelContextWindow: 1_000_000 }, true);
    await w.use();
    expect(w.spawned).toHaveLength(1);
    expect(w.task.matter?.prev).toEqual(["thr_m1"]);
    expect(w.task.recoveryNote).toBe("continued in a new thread (compacting the old one failed)");
  });

  test("an explicitly requested model on the same provider keeps the thread", async () => {
    const w = await compactWorld({ usedTokens: 1_000, modelContextWindow: 1_000_000 });
    await w.use({ provider: "claude-code", model: "w2" });
    expect(w.spawned).toHaveLength(0);
    expect(w.sends).toEqual([{ threadId: "thr_m1" }]);
    expect(w.task).toMatchObject({ provider: "claude-code", model: "w2", modelSource: "explicit" });
  });

  test("F: a provider change → a successor with the plain reason; a folder change says folder", async () => {
    const w = await compactWorld({ usedTokens: 1_000, modelContextWindow: 1_000_000 });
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
});

describe("browser matter", () => {
  let vmN = 0;
  async function vmTurn(rt: Rt, text = "дальше по делу") {
    vmN += 1;
    const entry = await rt.store.append("s", {
      kind: "user",
      text,
      clientKey: `vm_${String(vmN).padStart(16, "c")}`,
      sender: { kind: "user" },
      replyTo: null,
      attachments: [],
      delivery: "sent",
      queuedMessageId: null,
      messageSequence: vmN,
      intentSeq: null,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
    });
    if (!entry) throw new Error("append failed");
    startTurn(rt.store.require("s").agent.frontDesk, entry.id);
  }

  async function vmWorld(vm: boolean) {
    const calls: Array<{ method: string; input: Record<string, unknown> | null }> = [];
    const spawned: Array<{ input: Array<{ text?: string }> }> = [];
    const sends: Array<{ threadId: string; input: Array<{ text?: string }> }> = [];
    const { rt } = await fakeRuntime(
      {
        spawn: async (a: { input: Array<{ text?: string }> }) => {
          spawned.push(a);
          return { id: `thr_w${spawned.length}` };
        },
        send: async (a: (typeof sends)[number]) => sends.push(a),
        update: async () => ({}),
        archive: async () => ({}),
        get: async ({ threadId }: { threadId: string }) => ({
          id: threadId,
          environmentId: null,
          projectId: "proj_personal",
          status: "idle",
        }),
        context: async () => ({ usage: { usedTokens: 1_000 } }),
      },
      {
        providers: catalog.providers,
        plugins: {
          callRpc: async ({
            method,
            input,
          }: {
            method: string;
            input: Record<string, unknown>;
          }) => {
            calls.push({ method, input });
            if (!vm) throw new Error("no such plugin");
            if (method === "integration_info") return { api: 1, configured: true, reachable: true };
            if (method === "owner_ensure_place")
              return { place: "agent-s", created: false, screenPath: "/vm/screen/agent-s" };
            return { place: "agent-s" };
          },
        },
      },
    );
    rt.settings = { ...rt.settings, maxWorkers: 2 };
    return { rt, calls, spawned, sends, rec: rt.store.require("s") };
  }

  const vmStart = (title: string, extra: Record<string, unknown> = {}) => ({
    title,
    brief: `Do ${title}.`,
    kind: "text" as const,
    where: { mode: "scratch" as const },
    matter: "Family trip",
    ...extra,
  });

  async function finishedMatter(w: Awaited<ReturnType<typeof vmWorld>>, computer: boolean) {
    await vmTurn(w.rt);
    const first = await startTask(
      w.rt,
      "s",
      vmStart("Trip plan", computer ? { computer: true } : {}),
    );
    const task = w.rec.tasks.tasks.find((t) => t.ref === first.ref) as Task;
    await waitFor(() => task.threadId === "thr_w1");
    Object.assign(task, { state: "done", finishedAt: new Date().toISOString() });
    w.calls.length = 0;
    await vmTurn(w.rt, "проверь цены на Booking");
    return task;
  }

  test("AGT-330 A: matter started without computer, reused with computer → same thread, place bound", async () => {
    const w = await vmWorld(true);
    const task = await finishedMatter(w, false);
    expect(task.computer).toBeUndefined();
    const out = await startTask(w.rt, "s", vmStart("Booking prices", { computer: true }));
    expect(out.ref).toBe(task.ref);
    expect(task.threadId).toBe("thr_w1");
    expect(w.spawned).toHaveLength(1);
    expect(task.computer).toEqual({ place: "agent-s" });
    expect(task.matter?.prev).toBeUndefined();
    expect(w.calls.find((c) => c.method === "owner_bind_thread")?.input).toMatchObject({
      key: "s",
      threadId: "thr_w1",
    });
    expect(w.sends.at(-1)?.input[0]?.text).toContain("Browser: you have this agent's own place");
  });

  test("AGT-330 B: no VM plugin → plain refusal, no successor, record unchanged", async () => {
    const w = await vmWorld(false);
    const task = await finishedMatter(w, false);
    const before = JSON.stringify(task);
    await expect(
      startTask(w.rt, "s", vmStart("Booking prices", { computer: true })),
    ).rejects.toThrow(/^Cannot start browser work: /);
    expect(JSON.stringify(task)).toBe(before);
    expect(w.spawned).toHaveLength(1);
  });

  test("AGT-330 C: browser matter reused without computer → same thread, place released", async () => {
    const w = await vmWorld(true);
    const task = await finishedMatter(w, true);
    expect(task.computer).toEqual({ place: "agent-s" });
    const why = "the trip is next week";
    await startTask(w.rt, "s", vmStart("Write the summary", { brief: "", why }));
    expect(task.threadId).toBe("thr_w1");
    expect(w.spawned).toHaveLength(1);
    expect(task.computer).toBeUndefined();
    // AGT-642: an empty text of the desk stays empty; the plugin's own line stands in the footer.
    const words = fence("проверь цены на Booking");
    const footer = `On whose behalf: the user, through the agent «S». Why, as the front desk put it: «${why}».\nThis use does not need the browser: leave it alone.\n`;
    const text = w.sends.at(-1)?.input[0]?.text ?? "";
    expect(text).toStartWith(`${USER_INSTRUCTION_HEADING}\n${words}\n\n`);
    expect(text).toContain(footer);
    expect(text).not.toContain(DESK_TEXT_HEADING);
    // A retry of the idle thread says it again, still apart from any text of the desk.
    Object.assign(task, { state: "failed", finishedAt: new Date().toISOString() });
    await retryTask(w.rt, "s", task.ref);
    const again = w.sends.at(-1)?.input[0]?.text ?? "";
    expect(again).toStartWith(`Try again: ${USER_INSTRUCTION_HEADING}\n${words}\n\n`);
    expect(again).toContain("\n\nThis use does not need the browser: leave it alone.");
    expect(again).not.toContain(DESK_TEXT_HEADING);
    // A text it did write stands exactly as written.
    Object.assign(task, { state: "done", computer: { place: "agent-s" } });
    await vmTurn(w.rt, "проверь цены на Booking");
    await startTask(w.rt, "s", vmStart("Write the summary", { brief: "Only June.", why }));
    const next = w.sends.at(-1)?.input[0]?.text ?? "";
    expect(next).toStartWith(
      `${USER_INSTRUCTION_HEADING}\n${words}\n\n${DESK_TEXT_HEADING}\n${fence("Only June.")}\n\n`,
    );
    expect(next).toContain(footer);
    expect(w.calls.map((c) => c.method)).not.toContain("owner_bind_thread");
    expect(w.calls.map((c) => c.method)).not.toContain("owner_prebind");
  });

  test("AGT-376 (1): a use without the browser while the turn runs keeps the place until the turn ends", async () => {
    const w = await vmWorld(true);
    const task = await finishedMatter(w, true);
    Object.assign(task, { state: "running", finishedAt: undefined });
    await startTask(w.rt, "s", vmStart("Write the summary"));
    expect(task.threadId).toBe("thr_w1");
    expect(task.computer).toEqual({ place: "agent-s" });
    expect(task.dropBrowserAfterTurn).toBe(true);
    const onOutcome = (
      w.rt as unknown as {
        onWorkerOutcome: (s: string, t: Task, o: unknown) => Promise<void>;
      }
    ).onWorkerOutcome.bind(w.rt);
    await onOutcome("s", task, {
      turnId: "u1",
      status: "completed",
      text: "Done.",
      error: null,
      seq: 9,
    });
    expect(task.computer).toBeUndefined();
    expect(task.dropBrowserAfterTurn).toBeUndefined();
  });

  test("AGT-376 (2): a note held for the old thread is not sent into the successor's", async () => {
    const { deliverHeld, dropHeldElsewhere } = await import("./tasks.ts");
    const w = await vmWorld(true);
    const task = await finishedMatter(w, false);
    const at = new Date().toISOString();
    const held = (threadId: string) => ({
      text: "Use the March numbers.",
      files: [
        { type: "localFile" as const, path: "/tmp/march.csv", sourceProjectId: "proj_personal" },
      ],
      from: null,
      at,
      target: { threadId, revision: task.revision },
    });
    task.pendingTell = held("thr_w1") as never;
    expect(await dropHeldElsewhere(w.rt, "s", task)).toBe(false);
    expect(task.pendingTell).not.toBeNull();
    task.pendingTell = held("thr_old") as never;
    w.sends.length = 0;
    expect(await deliverHeld(w.rt, "s", task)).toBe(true);
    expect(task.pendingTell).toBeNull();
    expect(w.sends).toHaveLength(0);
    const rows = w.rt.store
      .view("s")
      .filter(
        (e) =>
          e.kind === "notice" &&
          (e as { text: string }).text.includes("was not sent (the work moved to a new thread"),
      );
    expect(rows).toHaveLength(1);
    expect((rows[0] as { text: string }).text).toContain("Use the March numbers.");
  });

  const outcome = (w: Awaited<ReturnType<typeof vmWorld>>) =>
    (
      w.rt as unknown as {
        onWorkerOutcome: (s: string, t: Task, o: unknown) => Promise<void>;
      }
    ).onWorkerOutcome.bind(w.rt);
  const ends = (text: string, n = 9) => ({
    turnId: `u${n}`,
    status: "completed",
    text,
    error: null,
    seq: n,
  });

  test("AGT-337: a browser task that ends pauses the agent's place; a question or a sibling keeps it", async () => {
    const w = await vmWorld(true);
    const task = await finishedMatter(w, true);
    const paused = () => w.calls.filter((c) => c.method === "owner_pause");
    // A question keeps the page for the user.
    Object.assign(task, { state: "running", finishedAt: undefined });
    await outcome(w)("s", task, ends("STATUS: question\nWhich date?", 10));
    await w.rt.browserPause;
    expect(task.state).toBe("needs_you");
    expect(paused()).toHaveLength(0);
    // Another browser task of the agent still running: its page stays.
    const sibling = { ...task, ref: "t_sib0001", state: "running", threadId: "thr_sib" } as Task;
    w.rec.tasks.tasks.push(sibling);
    Object.assign(task, { state: "running", needsYou: null });
    await outcome(w)("s", task, ends("STATUS: done\nBooked.", 11));
    await w.rt.browserPause;
    expect(paused()).toHaveLength(0);
    // Alone: the end pauses the place, once, and tells nobody.
    w.rec.tasks.tasks = w.rec.tasks.tasks.filter((t) => t !== sibling);
    Object.assign(task, { state: "running", revision: task.revision + 1 });
    const entries = w.rt.store.view("s").length;
    await outcome(w)("s", task, ends("STATUS: done\nBooked again.", 12));
    await w.rt.browserPause;
    expect(paused().map((c) => c.input)).toEqual([{ key: "s" }]);
    const added = w.rt.store.view("s").slice(entries);
    expect(added.some((e) => e.kind === "notice")).toBe(false);
  });

  test("AGT-337: reusing a finished browser matter does not pause its place", async () => {
    const w = await vmWorld(true);
    const task = await finishedMatter(w, true);
    await startTask(w.rt, "s", vmStart("Booking prices", { computer: true }));
    await tellTask(w.rt, "s", { ref: task.ref, message: "And the hotel.", mode: "queue" });
    await w.rt.browserPause;
    expect(w.calls.map((c) => c.method)).not.toContain("owner_pause");
  });

  test("AGT-337: an older VM plugin without owner_pause: the end is quiet; the brief forbids asking about the browser", async () => {
    const w = await vmWorld(true);
    const task = await finishedMatter(w, true);
    const call = w.rt.sdk.plugins.callRpc.bind(w.rt.sdk.plugins);
    (w.rt.sdk.plugins as { callRpc: typeof call }).callRpc = (async (a: { method: string }) => {
      if (a.method === "owner_pause") throw new Error("unknown method owner_pause");
      return call(a as never);
    }) as typeof call;
    Object.assign(task, { state: "running", finishedAt: undefined });
    const entries = w.rt.store.view("s").length;
    await outcome(w)("s", task, ends("STATUS: done\nDone."));
    await w.rt.browserPause;
    expect(task.state).toBe("done");
    const added = w.rt.store.view("s").slice(entries);
    expect(added.map((e) => e.kind)).toEqual(["task"]);
    const brief = w.spawned[0]?.input[0]?.text ?? "";
    expect(brief).toContain("At the end the plugin pauses your browser.");
    expect(brief).toContain("never tell them a `bb vm` command");
  });

  test("AGT-376 (1): a later use with the browser keeps it past the running turn", async () => {
    const w = await vmWorld(true);
    const task = await finishedMatter(w, true);
    Object.assign(task, { state: "running", finishedAt: undefined });
    await startTask(w.rt, "s", vmStart("Write the summary"));
    expect(task.dropBrowserAfterTurn).toBe(true);
    await tellTask(w.rt, "s", {
      ref: task.ref,
      message: "Check the site again.",
      mode: "queue",
      computer: true,
    });
    expect(task.dropBrowserAfterTurn).toBeUndefined();
    expect(task.computer).toEqual({ place: "agent-s" });
  });

  test("AGT-330 D: tell with computer binds idle worker thread; repeat tell avoids rebind", async () => {
    const w = await vmWorld(true);
    const task = await finishedMatter(w, false);
    await tellTask(w.rt, "s", {
      ref: task.ref,
      message: "Check Booking prices.",
      mode: "queue",
      computer: true,
    });
    expect(task.computer).toEqual({ place: "agent-s" });
    expect(task.threadId).toBe("thr_w1");
    expect(w.calls.find((c) => c.method === "owner_bind_thread")?.input).toEqual({
      key: "s",
      threadId: "thr_w1",
    });
    const text = w.sends.at(-1)?.input[0]?.text ?? "";
    expect(text).toContain("Browser: you have this agent's own place");
    expect(text).toContain("bb vm browser");
    w.calls.length = 0;
    task.state = "done";
    await vmTurn(w.rt, "и ещё раз");
    await tellTask(w.rt, "s", {
      ref: task.ref,
      message: "Once more.",
      mode: "queue",
      computer: true,
    });
    expect(w.calls.map((c) => c.method)).not.toContain("owner_bind_thread");
  });

  test("AGT-330 D': queued tell with computer goes into brief; spawn binds it", async () => {
    const w = await vmWorld(true);
    w.rt.settings = { ...w.rt.settings, maxWorkers: 0 };
    const first = await startTask(w.rt, "s", vmStart("Trip plan"));
    const task = w.rec.tasks.tasks.find((t) => t.ref === first.ref) as Task;
    expect(task.state).toBe("queued");
    await vmTurn(w.rt);
    await tellTask(w.rt, "s", {
      ref: task.ref,
      message: "Use the site.",
      mode: "queue",
      computer: true,
    });
    expect(task.computer).toEqual({ place: "agent-s" });
    expect(task.brief).toContain("Browser: you have this agent's own place");
    expect(task.brief).not.toContain("next session");
    expect(w.calls.map((c) => c.method)).not.toContain("owner_bind_thread");
  });

  test("AGT-330 E: tell with computer while another task holds browser → busy refusal", async () => {
    const w = await vmWorld(true);
    const task = await finishedMatter(w, false);
    w.rec.tasks.tasks.push({
      ...task,
      ref: "t_busy0001",
      title: "Portal login",
      state: "running",
      threadId: "thr_busy",
      computer: { place: "agent-s" },
      matter: undefined,
    } as Task);
    await expect(
      tellTask(w.rt, "s", {
        ref: task.ref,
        message: "Check prices.",
        mode: "queue",
        computer: true,
      }),
    ).rejects.toThrow(/The agent's browser is busy with «Portal login»/);
    expect(task.computer).toBeUndefined();
    expect(w.calls.map((c) => c.method)).not.toContain("owner_bind_thread");
  });

  test("AGT-339: browser matter reused without computer succeeds while another task holds browser", async () => {
    const w = await vmWorld(true);
    const task = await finishedMatter(w, true);
    w.rec.tasks.tasks.push({
      ...task,
      ref: "t_busy0001",
      title: "Portal login",
      state: "running",
      threadId: "thr_busy",
      matter: undefined,
    } as Task);
    await startTask(w.rt, "s", vmStart("Write the summary"));
    expect(task.threadId).toBe("thr_w1");
    expect(task.computer).toBeUndefined();
    expect(w.sends.at(-1)?.threadId).toBe("thr_w1");
  });
});

test("AGT-467: showing a matter the user already moved only renames its thread", async () => {
  const updates: Array<Record<string, unknown>> = [];
  const { rt } = await fakeRuntime(
    {
      send: async () => ({}),
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: "idle",
        parentThreadId: null,
        visibility: "visible",
        sectionId: "sec_mine",
      }),
      update: async (a: Record<string, unknown>) => updates.push(a),
    },
    catalog,
  );
  rt.settings = { ...rt.settings, maxWorkers: 0 };
  const rec = rt.store.require("s");
  await userTurn(rt);
  const first = await startTask(rt, "s", start("Ivanov form", { matter: "Ivanov Boiler" }));
  const task = rec.tasks.tasks.find((t) => t.ref === first.ref) as Task;
  Object.assign(task, { state: "done", threadId: "thr_m1" });
  await userTurn(rt, "дальше по Иванову");
  await startTask(
    rt,
    "s",
    start("Ivanov passport", { matter: "Ivanov Boiler", keep: "you asked" }),
  );
  expect(updates).toEqual([{ threadId: "thr_m1", title: "Ivanov Boiler" }]);
  expect(task.matter?.shown).toBe(true);
});

test("AGT-467: a matter's successor keeps Threads (no section) when the user put the old one there", async () => {
  const updates: Array<Record<string, unknown>> = [];
  const { rt, store } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        sectionId: null,
        parentThreadId: threadId === "thr_u1" ? null : "thr_desk",
        projectId: "proj_personal",
        status: "idle",
      }),
      spawn: async () => ({ id: "thr_successor" }),
      update: async (a: Record<string, unknown>) => updates.push(a),
    },
    catalog,
  );
  const rec = store.require("s");
  rec.agent.sectionId = "s_f";
  store.sections.sections = [{ id: "s_f", name: "Family", collapsed: false }];
  const task = unnamed(1);
  task.matter = { key: "tax", title: "Tax", shown: true, uses: 2, lastUseAt: ago(DAY) };
  rec.tasks.tasks.push(task);
  await userTurn(rt);
  await startTask(rt, "s", start("Continue", { matter: "Tax", provider: "codex" }));
  expect(updates.at(-1)).toEqual({
    threadId: "thr_successor",
    visibility: "visible",
    title: "Tax",
    parentThreadId: null,
    sectionId: null,
  });
});

test("AGT-467: reopening a shown matter shows its thread again and sets no section", async () => {
  const updates: Array<Record<string, unknown>> = [];
  const { rt, store } = await fakeRuntime(
    {
      update: async (a: Record<string, unknown>) => updates.push(a),
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: "idle",
        parentThreadId: null,
        visibility: "visible",
        sectionId: null,
        archivedAt: null,
      }),
      archive: async () => ({}),
      unarchive: async () => ({}),
    },
    catalog,
  );
  const rec = store.require("s");
  rec.agent.sectionId = "s_f";
  store.sections.sections = [{ id: "s_f", name: "Family", collapsed: false }];
  const task = unnamed(60);
  task.matter = { key: "tax", title: "Tax", shown: true, uses: 2, lastUseAt: ago(DAY) };
  task.finishedAt = ago(DAY);
  rec.tasks.tasks.push(task);
  await setMatterArchived(rt, "s", task.ref, true);
  updates.length = 0;
  expect(await setMatterArchived(rt, "s", task.ref, false)).toEqual({ ok: true });
  expect(updates).toEqual([{ threadId: "thr_u60", visibility: "visible" }]);
});

test("AGT-557: tidy-threads hides only what a second message showed, and its file undoes it", async () => {
  const at = new Map<string, { visibility: string; sectionId: string | null; pinnedAt?: number }>();
  for (const [i, sectionId] of ["sec_f", "sec_mine", null, "sec_f", null].entries())
    at.set(`thr_u${i + 1}`, {
      visibility: "visible",
      sectionId,
      ...(i === 2 ? { pinnedAt: 1 } : {}),
    });
  const { rt, store } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => ({ id: threadId, ...at.get(threadId) }),
      update: async ({ threadId, ...to }: { threadId: string; visibility: string }) =>
        at.set(threadId, { ...(at.get(threadId) as { sectionId: null }), ...to }),
    },
    {
      threadSections: {
        list: async () => [
          { id: "sec_f", name: "Family" },
          { id: "sec_mine", name: "Mine" },
        ],
      },
    },
  );
  const rec = store.require("s");
  rec.agent.sectionId = "s_f";
  store.sections.sections = [{ id: "s_f", name: "Family", collapsed: false }];
  for (let i = 1; i <= 5; i++) {
    const t = unnamed(i);
    t.matter = {
      key: t.ref,
      title: i === 5 ? "Named" : t.title,
      uses: 2,
      lastUseAt: ago(1),
      shown: true,
    };
    rec.tasks.tasks.push(t);
  }
  const before = structuredClone([...at]);
  const rows = await planTidy(rt, new Set(["thr_u4"]));
  expect(rows.map((r) => r.stays)).toEqual([
    undefined,
    "moved to Mine",
    "pinned",
    "you keep it",
    "a subject its agent named",
  ]);
  const { file, hidden } = await applyTidy(rt, rows);
  expect(hidden).toBe(1);
  expect(at.get("thr_u1")).toEqual({ visibility: "hidden", sectionId: null });
  const m = rec.tasks.tasks[0]?.matter;
  // A later reason may show it: the user never refused it.
  expect([m?.shown, m?.hidden]).toEqual([false, undefined]);
  expect(await undoTidy(rt, file, new Set())).toEqual({ shown: 1, failed: [] });
  expect([...at]).toEqual(before);
  expect(m?.shown).toBe(true);
});

test("AGT-590: agents_task_start with section + keep preserves sectionId when detaching from hidden front desk under BB PATCH rule", async () => {
  type FakeThread = {
    id: string;
    status: string;
    parentThreadId: string | null;
    visibility: string;
    sectionId: string | null;
    title?: string;
  };
  const threads = new Map<string, FakeThread>([
    [
      "thr_desk",
      {
        id: "thr_desk",
        status: "idle",
        parentThreadId: null,
        visibility: "hidden",
        sectionId: null,
      },
    ],
  ]);
  const updates: Array<Record<string, unknown>> = [];
  let seq = 0;
  const { rt, store } = await fakeRuntime(
    {
      spawn: async (args: Record<string, unknown>) => {
        const id = `thr_w${++seq}`;
        threads.set(id, {
          id,
          status: "active",
          parentThreadId: (args.parentThreadId as string | null | undefined) ?? null,
          visibility: (args.visibility as string | undefined) ?? "hidden",
          sectionId: (args.sectionId as string | null | undefined) ?? null,
          title: args.title as string | undefined,
        });
        return { id };
      },
      get: async ({ threadId }: { threadId: string }) =>
        threads.get(threadId) ?? {
          id: threadId,
          status: "idle",
          parentThreadId: null,
          visibility: "hidden",
          sectionId: null,
        },
      update: async (args: Record<string, unknown>) => {
        updates.push(args);
        const cur = threads.get(args.threadId as string);
        if (cur) {
          if (args.sectionId !== undefined) {
            cur.sectionId = args.sectionId as string | null;
          } else if (args.parentThreadId === null && cur.parentThreadId !== null) {
            cur.sectionId = threads.get(cur.parentThreadId)?.sectionId ?? null;
          }
          if (args.parentThreadId !== undefined)
            cur.parentThreadId = args.parentThreadId as string | null;
          if (args.visibility !== undefined) cur.visibility = args.visibility as string;
          if (args.title !== undefined) cur.title = args.title as string;
        }
        return {};
      },
      send: async () => ({}),
    },
    {
      ...catalog,
      threadSections: {
        list: async () => [
          { id: "sec_agents", name: "Agents" },
          { id: "sec_wip", name: "Cases WIP" },
        ],
      },
    },
  );
  const rec = store.require("s");
  rec.agent.frontDesk.threadId = "thr_desk";
  await userTurn(rt, "Start a case in Cases WIP");
  const started = await startTask(
    rt,
    "s",
    start("Client Case", {
      section: "Cases WIP",
      keep: "client case — one client, one thread",
      separate: true,
    }),
  );
  const task = rec.tasks.tasks.find((t) => t.ref === started.ref) as Task;
  expect(task.threadId).toBe("thr_w1");
  expect(threads.get("thr_w1")).toMatchObject({
    parentThreadId: null,
    visibility: "visible",
    sectionId: "sec_wip",
  });
  expect(updates.at(-1)).toMatchObject({
    threadId: "thr_w1",
    parentThreadId: null,
    visibility: "visible",
    sectionId: "sec_wip",
  });

  // Also verify fallback to task.section.id when thread.sectionId is null.
  threads.set("thr_unsectioned", {
    id: "thr_unsectioned",
    status: "idle",
    parentThreadId: "thr_desk",
    visibility: "hidden",
    sectionId: null,
  });
  const t2 = unnamed(99);
  t2.threadId = "thr_unsectioned";
  t2.section = { id: "sec_wip", name: "Cases WIP" };
  t2.matter = {
    key: "case two",
    title: "Case Two",
    uses: 1,
    lastUseAt: ago(0),
    keep: "keep in section",
  };
  rec.tasks.tasks.push(t2);
  await showMatterThread(rt, "s", t2);
  expect(threads.get("thr_unsectioned")).toMatchObject({
    parentThreadId: null,
    visibility: "visible",
    sectionId: "sec_wip",
  });
});
