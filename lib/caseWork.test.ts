import { expect, test } from "bun:test";
import { internalWork } from "./audience.ts";
import { caseRows } from "./caseBinding.ts";
import { caseDispatch, saveCaseFact } from "./caseDelivery.ts";
import { type CaseWorld, caseWorld, HANDLE, TITLE } from "./caseFakes.ts";
import { STALLED } from "./caseJournal.ts";
import { caseProblem, caseStep } from "./caseSteps.ts";
import { sha256 } from "./ids.ts";
import { newRevision } from "./taskLife.ts";
import type { Task } from "./types.ts";

/** The worker's turn ended: Agents reads the thread, then the case queue looks again. */
async function settleWork(w: CaseWorld, task: Task) {
  await w.rt.processThread("w", task.threadId!);
  w.later();
  await w.drive();
}

test("finished work takes an update as one revision with no earlier permission, one result, one confirmation", async () => {
  const w = await caseWorld();
  const task = w.work("thr_work", {
    authorised: ["send it"],
    authorisedBans: { "send it": [] },
    approvedStep: "send it",
    blockedAnswered: ["host x"],
    exchange: { id: "ex_1", chain: [], asker: "s", depth: 1 } as never,
    turn: "e1",
    tellTurn: "e2",
    wake: true,
    boardCard: "AGT-1",
    handoff: "s",
    lastInstruction: "The earlier order",
  });
  await w.save(["thr_work"]);
  await w.drive();
  expect(task).toMatchObject({
    state: "running",
    revision: 2,
    authorised: [],
    wake: false,
    handoff: null,
    turn: null,
    tellTurn: null,
    startTainted: true,
    instructions: ["The earlier order"],
  });
  for (const k of ["authorisedBans", "approvedStep", "blockedAnswered", "exchange", "boardCard"])
    expect(k in task).toBe(false);
  expect(task.lastInstruction).not.toContain("<case-attempt>");
  // Its thread reports active: the revision is already counted.
  w.rt.onThreadActive({ ...w.threads.get("thr_work")!, status: "active" } as never);
  await w.store.run("w", async () => {});
  expect(task.revision).toBe(2);
  w.restart();
  await w.drive();
  await settleWork(w, task);
  for (let i = 0; i < 3; i++) await settleWork(w, task);
  expect(w.sends).toHaveLength(1);
  expect(w.decisions).toEqual(["proceed"]);
  expect(w.metadata).toEqual([]);
  expect(w.journal((j) => j.claims)).toEqual({});
  expect(w.state()).toMatchObject({ pending: [], done: [expect.any(String)] });
  expect(task).toMatchObject({ state: "done", revision: 2 });
  expect(w.results()).toMatchObject([{ event: "result", audience: "internal" }]);
  // The user's next message in this work is their own again.
  newRevision(task);
  expect(internalWork(task, w.store.require("w"))).toBe(false);
});

test("running, waiting for an answer or no free slot: the update waits with its reason, then goes", async () => {
  for (const [patch, reason] of [
    [{ state: "running" }, "running"],
    [
      {
        state: "needs_you",
        needsYou: { type: "question", text: "Which one?", interactionId: null },
      },
      "answer",
    ],
    [{ pendingTell: { text: "x" } }, "earlier message"],
    [{ recovery: { phase: "waiting" } }, "earlier message"],
    [{}, "slots"],
  ] as const) {
    const w = await caseWorld();
    const task = w.work("thr_work", patch as never);
    const other = w.work("thr_other", { state: "done" });
    if (reason === "slots") {
      w.store.require("w").agent.maxWorkers = 1;
      other.state = "running";
    }
    await w.save(["thr_work"]);
    await w.drive();
    expect(w.sends).toHaveLength(0);
    expect(w.state().wait).toContain(reason);
    expect(caseRows(w.rt, "s")[0]).toMatchObject({ pending: 1, work: task.ref });
    expect(task.revision).toBe(1);
    Object.assign(task, { state: "done", needsYou: null, pendingTell: null, recovery: null });
    other.state = "done";
    w.later();
    await w.drive();
    expect(w.sends).toHaveLength(1);
    expect(w.state().wait).toBeUndefined();
  }
});

test("two facts are two revisions, in order", async () => {
  const w = await caseWorld();
  const task = w.work("thr_work");
  await w.save(["thr_work"]);
  await w.save(["thr_work"]);
  await w.drive();
  // Confirmed by its own turn, but the work has not reported yet: the next one waits.
  await w.drive();
  await w.drive();
  expect(w.sends).toHaveLength(1);
  await settleWork(w, task);
  await settleWork(w, task);
  await settleWork(w, task);
  expect(w.sends.map((s) => s.text.match(/fact-\d/)?.[0])).toEqual(["fact-1", "fact-2"]);
  expect(task.revision).toBe(3);
  expect(w.results()).toHaveLength(2);
  expect(w.state().done).toHaveLength(2);
});

test("a limit: the work recovers once on a new thread, which takes the mark, the steps and the place", async () => {
  const w = await caseWorld();
  const task = w.work("thr_work");
  w.on.send = "limit";
  w.on.blocked = "first";
  await w.save(["thr_work"]);
  await w.drive();
  await w.rt.processThread("w", "thr_work");
  await w.drive();
  expect(w.state().flight).toBeDefined();
  w.rt.limitDecideMs = 0;
  await w.store.run("w", () => w.rt.decideLimits("w", Date.now() + 120_000));
  const next = task.threadId!;
  expect(next).not.toBe("thr_work");
  expect(task.revision).toBe(2);
  expect(w.state().flight?.dest.thread).toBe(next);
  expect(w.sends.at(-1)!.text.match(/<case-attempt>/g)).toHaveLength(1);
  expect(w.decisions).toEqual(["proceed", "proceed"]);
  expect(w.threads.get(next)).toMatchObject({
    sectionId: "sec",
    visibility: "visible",
    parentThreadId: null,
    title: TITLE,
  });
  expect(w.threads.get("thr_work")!.visibility).toBe("hidden");
  await settleWork(w, task);
  expect(w.state()).toMatchObject({ pending: [], done: [expect.any(String)] });
  expect(w.metadata.every((m) => m.metadata.role !== "case-reserve")).toBe(true);
  expect(w.sends).toHaveLength(2);
  // The binding follows the same work to its current thread.
  w.on.send = "answer";
  await w.save([]);
  await settleWork(w, task);
  expect(w.state().root).toBe(next);
  expect(w.sends.at(-1)!.thread).toBe(next);
});

test("a turn without this send's mark confirms nothing; BB's own repeat of it does", async () => {
  for (const repeat of [false, true]) {
    const w = await caseWorld();
    const task = w.work("thr_work");
    w.on.send = repeat ? "limit" : "silent";
    await w.save(["thr_work"]);
    await w.drive();
    w.turn("thr_work", [{ text: repeat ? "Please continue." : "What is new?" }], "answer", "");
    await w.drive();
    expect(w.state().done).toHaveLength(repeat ? 1 : 0);
    if (repeat) continue;
    // The work ended without it: the outcome is unknown, never sent again.
    Object.assign(task, { state: "failed" });
    w.later();
    await w.drive();
    expect(w.state().hold).toContain("Unconfirmed outcome");
    w.later();
    await w.drive();
    expect(w.sends).toHaveLength(1);
  }
});

test("a refused send leaves the work as it was and the fact in the queue", async () => {
  const w = await caseWorld();
  const task = w.work("thr_work", { authorised: ["keep"], state: "review" });
  w.on.send = "refuse";
  await w.save(["thr_work"]);
  await w.drive();
  expect(task).toMatchObject({ state: "review", revision: 1, authorised: ["keep"] });
  expect(task.caseUpdate).toBeUndefined();
  expect(w.state()).toMatchObject({ pending: [{}], wait: expect.stringContaining("refused") });
  expect(w.state().flight).toBeUndefined();
  expect(w.store.view("w").filter((e) => e.kind === "task")).toHaveLength(0);
  w.on.send = "answer";
  w.later();
  await w.drive();
  expect(w.sends).toHaveLength(1);
});

test("checks still owed after the turn: the next revision asks for them alone", async () => {
  const w = await caseWorld();
  const task = w.work("thr_work");
  await w.save(["thr_work"], {
    steps: [{ step: "extract", input: sha256("page"), evidence: "page" }],
  });
  await w.drive();
  expect(w.sends[0]!.text).toContain("Mandatory steps");
  await w.drive();
  expect(w.state()).toMatchObject({ done: [], pending: [{ original: expect.any(String) }] });
  await settleWork(w, task);
  expect(w.sends[1]!.text).toContain("Resume only the missing registered steps");
  expect(task.revision).toBe(3);
});

test("stopped or closed work stops the case; the next fitting thread takes it over", async () => {
  for (const state of ["stopped", "closed"] as const) {
    const w = await caseWorld();
    const task = w.work("thr_work");
    await w.save(["thr_work"]);
    task.state = state;
    await w.drive();
    expect(w.state().stop?.code).toBe("closed");
    expect(w.sends).toHaveLength(0);
    w.work("thr_next");
    await w.save(["thr_work", "thr_next"]);
    await w.drive();
    expect(w.sends.map((s) => s.thread)).toEqual(["thr_next"]);
    expect(task.state).toBe(state);
  }
});

test("a replaced thread without the case's place is waited for, not stopped", async () => {
  const w = await caseWorld();
  const task = w.work("thr_work");
  await w.save(["thr_work"]);
  task.threadId = null;
  await w.drive();
  expect(w.state()).toMatchObject({ wait: expect.stringContaining("new thread") });
  task.threadId = "thr_late";
  w.rt.roles.delete("thr_work");
  w.rt.roles.set("thr_late", { slug: "w", role: "worker", ref: task.ref });
  w.add("thr_late", { originPluginId: "agents", visibility: "hidden" });
  w.later();
  await w.drive();
  expect(w.state().hold).toBeUndefined();
  expect(w.state().wait).toContain("place");
  w.threads.get("thr_late")!.visibility = "visible";
  w.later();
  await w.drive();
  expect(w.sends.map((s) => s.thread)).toEqual(["thr_late"]);
});

test("the dispatch hook lets through only this revision of this work, with the routine still approved", async () => {
  const w = await caseWorld();
  const task = w.work("thr_work");
  w.add("thr_else");
  w.on.send = "silent";
  await w.save(["thr_work"]);
  await w.drive();
  const ask = async (thread = "thr_work") =>
    (
      await caseDispatch(w.rt, {
        originPluginId: "agents",
        queuedMessages: [],
        input: { text: w.sends[0]!.text, blocks: [] },
        attempt: "start-turn",
        thread: w.threads.get(thread)!,
        environment: null,
        requestedExecution: {},
      } as never)
    )?.action ?? "proceed";
  expect(await ask()).toBe("proceed");
  expect(await ask("thr_else")).toBe("reject");
  w.routine.paused = { by: "user" } as never;
  expect(await ask()).toBe("wait");
  w.routine.paused = null;
  task.revision++;
  expect(await ask()).toBe("reject");
  expect(TITLE).toContain(HANDLE);
});

/** AGT-585: a case thread of its own, or a piece of Agents' work; `go` lets every send end. */
async function oneText(kind: "root" | "work") {
  const w = await caseWorld();
  const id = `thr_${kind}`;
  const task = kind === "work" ? w.work(id) : null;
  if (!task) w.add(id);
  const go = async (rounds = 8) => {
    for (let i = 0; i < rounds; i++) {
      if (task) await w.rt.processThread("w", task.threadId!);
      w.later();
      await w.drive();
    }
  };
  const text = "[Case update] The client sent their papers";
  const save = (over: Record<string, unknown> = {}) => w.save([id], { text, ...over });
  // The update itself, not the one line a work's thread shows above a request for its checks.
  const full = () => w.sends.filter((s) => s.text.includes(`\n\n${text}`));
  return { ...w, id, text, go, save, full };
}
const check = (page: string) => [{ step: "extract", input: sha256(page), evidence: page }];

for (const kind of ["root", "work"] as const) {
  test(`AGT-585: four events of one run with one text are one turn, all delivered (${kind})`, async () => {
    const w = await oneText(kind);
    for (let i = 0; i < 4; i++) await w.save();
    const ids = w.state().pending.map((f) => f.id);
    // The case thread owns them: the run that handed them over is not held (AGT-596).
    expect(ids).toHaveLength(4);
    expect(w.state().done ?? []).toEqual([]);
    expect(caseProblem(w.rt, "s", w.run)).toBeNull();
    await w.go();
    expect(w.sends).toHaveLength(1);
    expect(w.state()).toMatchObject({ pending: [], done: ids });
    expect(new Set(ids).size).toBe(4);
    expect(caseProblem(w.rt, "s", w.run)).toBeNull();
    // Told again, they are known as delivered.
    expect(await w.save({ event: "10|1" })).toMatchObject({ state: "confirmed" });
  });

  test(`AGT-585: other words, another source or another run are turns of their own (${kind})`, async () => {
    const w = await oneText(kind);
    await w.save();
    await w.save({ text: `${w.text}.` });
    await w.save({ source: "mail" });
    const second = { ...w.run, ref: "t_run002", threadId: "thr_run2" } as Task;
    second.routine = { ...w.run.routine!, run: "run2" };
    w.store.require("s").tasks.tasks.push(second);
    w.rt.roles.set("thr_run2", { slug: "s", role: "worker", ref: second.ref });
    w.add("thr_run2", { originPluginId: "agents", title: "Run", sectionId: null });
    await saveCaseFact(w.rt, "s", second, w.fact([w.id], { text: w.text }));
    await w.go(12);
    expect(w.full()).toHaveLength(4);
    expect(w.state()).toMatchObject({ pending: [], done: { length: 4 } });
  });

  test(`AGT-585: a check of a later event is asked for alone, the text is not sent twice (${kind})`, async () => {
    const w = await oneText(kind);
    await w.save();
    await w.save({ steps: check("page two") });
    await w.save();
    await w.save({ steps: check("page four") });
    const [a, b, c, d] = w.state().pending;
    // The first text and one resume: a second turn without progress would hold the queue (AGT-598).
    await w.go(4);
    expect(w.full()).toHaveLength(1);
    expect(w.sends[1]!.text).toContain("Resume only the missing registered steps");
    expect(w.sends[1]!.text).toContain(b!.steps![0]!);
    expect(w.state().done).toEqual([a!.id, c!.id]);
    expect(w.state().pending).toMatchObject([
      { id: b!.id, steps: b!.steps, original: w.text },
      { id: d!.id, steps: d!.steps, original: w.text },
    ]);
    expect(caseProblem(w.rt, "s", w.run)).toBeNull();
    w.journal((j) => {
      for (const s of Object.values(j.steps!))
        s.receipt = { input: s.input, at: Date.now() } as never;
    });
    await w.go();
    expect(w.full()).toHaveLength(1);
    expect(w.state()).toMatchObject({ pending: [], done: { length: 4 } });
    expect(caseProblem(w.rt, "s", w.run)).toBeNull();
  });

  test(`AGT-585: the first event's own check does not send the others' text again (${kind})`, async () => {
    const w = await oneText(kind);
    await w.save({ steps: check("page one") });
    await w.save();
    const [a, b] = w.state().pending;
    await w.go();
    expect(w.full()).toHaveLength(1);
    expect(w.state()).toMatchObject({ pending: [{ id: a!.id, steps: a!.steps }], done: [b!.id] });
  });
}

test("AGT-585: a limit closes none of them; after it the text goes once", async () => {
  const w = await oneText("root");
  w.on.send = "limit";
  for (let i = 0; i < 3; i++) await w.save();
  await w.drive();
  w.on.blocked = "first";
  await w.drive();
  expect(w.state()).toMatchObject({ pending: { length: 3 }, done: [] });
  expect(w.state().pending.every((f) => f.text === w.text)).toBe(true);
  w.on.send = "answer";
  const before = w.full().length;
  await w.go();
  expect(w.full()).toHaveLength(before + 1);
  expect(w.state()).toMatchObject({ pending: [], done: { length: 3 } });
});

test("AGT-585: an unknown outcome closes none of them", async () => {
  const w = await oneText("root");
  w.on.send = "silent";
  await w.save();
  await w.save();
  await w.go(3);
  expect(w.state()).toMatchObject({
    hold: expect.stringContaining("Unconfirmed outcome"),
    pending: [{ text: w.text }, { text: w.text }],
    done: [],
  });
  expect(w.sends).toHaveLength(1);
});

test("a refused plan restores the case step and delivers once storage returns", async () => {
  const w = await caseWorld();
  const task = w.work("thr_work", { authorised: ["keep"], state: "done" });
  const uploads = new Map<string, Uint8Array>();
  let down = true;
  Object.assign(w.rt.sdk.projects, {
    attachments: {
      upload: async (a: { projectId: string; filename: string; clientFile: Uint8Array }) => {
        if (down) throw new Error("down");
        uploads.set(a.filename, new Uint8Array(a.clientFile));
        return {
          type: "localFile",
          name: a.filename,
          path: a.filename,
          sourceProjectId: a.projectId,
          sizeBytes: a.clientFile.length,
        };
      },
      read: async (a: { path: string }) => ({ bytes: uploads.get(a.path) }),
    },
  });
  await w.save(["thr_work"]);
  const big = `Case update ${"x".repeat(120_000)}`;
  w.journal((j) => {
    for (const c of Object.values(j.cases)) if (c.pending[0]) c.pending[0].text = big;
  });
  await w.drive();
  expect(w.sends).toHaveLength(0);
  expect(task).toMatchObject({ state: "done", revision: 1, authorised: ["keep"] });
  expect(task.caseUpdate).toBeUndefined();
  expect(w.state().flight).toBeUndefined();
  expect(w.state().pending).toHaveLength(1);
  expect(w.state().wait).toContain("could not save");
  down = false;
  w.later();
  await w.drive();
  expect(w.sends).toHaveLength(1);
  expect(w.state().wait).toBeUndefined();
  expect([...uploads.values()].map((b) => new TextDecoder().decode(b))[0]).toContain(big);
});

/** AGT-598: one delivery turn of the case; `during` is what the thread does in it. */
async function stalledTurn(w: CaseWorld, during?: () => Promise<unknown>) {
  const before = w.sends.length;
  w.later();
  await w.drive();
  expect(w.sends).toHaveLength(before + 1);
  await during?.();
  await w.drive();
}

test("AGT-598: a case held without progress fails neither the run that handed it over nor one that meets it again", async () => {
  const w = await caseWorld();
  w.add("thr_root");
  const steps = check("page one");
  await w.save(["thr_root"], { steps });
  await stalledTurn(w);
  await stalledTurn(w);
  expect(w.state().hold).toBe(STALLED);
  const later = async (n: number, over: Record<string, unknown>) => {
    const t = { ...w.run, ref: `t_run00${n}`, threadId: `thr_run${n}` } as Task;
    t.routine = { ...w.run.routine!, run: `run${n}` };
    w.store.require("s").tasks.tasks.push(t);
    w.rt.roles.set(t.threadId!, { slug: "s", role: "worker", ref: t.ref });
    w.add(t.threadId!, { originPluginId: "agents", title: "Run", sectionId: null });
    await saveCaseFact(w.rt, "s", t, w.fact(["thr_root"], over));
    return caseProblem(w.rt, "s", t);
  };
  expect(caseProblem(w.rt, "s", w.run)).toBeNull();
  expect(await later(2, { event: "10|1", steps })).toBeNull();
  expect(w.state().pending).toHaveLength(1);
  // An update of its own behind the hold: the run answers for it, as behind any firm hold.
  expect(await later(3, {})).toBe("Case thread has not confirmed processing.");
  expect(w.state().pending).toHaveLength(2);
});

test("AGT-598: a check with an unknown outcome spends no turn while it is asked for, and does once it is not", async () => {
  const w = await caseWorld();
  w.add("thr_root");
  await w.save(["thr_root"], { steps: check("page one") });
  const id = w.state().pending[0]!.steps![0]!;
  const ask = () =>
    caseStep(w.rt, "thr_root", undefined, { id, phase: "run" }, async () => ({
      outage: "connection lost",
      model: "one",
      ms: 1,
    }));
  await stalledTurn(w);
  for (let i = 0; i < 3; i++) {
    await stalledTurn(w, async () => expect(await ask()).toMatchObject({ state: "pending" }));
    expect(w.journal((j) => j.steps![id]!.ticket)).toBeDefined();
    expect(w.state().hold).toBeUndefined();
  }
  // The next send goes out when the check is due again; this time nobody asks for it.
  w.journal((j) => {
    j.steps![id]!.due = Date.now() - 1;
  });
  await stalledTurn(w);
  expect(w.state().hold).toBe(STALLED);
});
