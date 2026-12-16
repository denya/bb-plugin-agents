import { expect, test } from "bun:test";
import { internalWork } from "./audience.ts";
import { caseRows } from "./caseBinding.ts";
import { caseDispatch } from "./caseDelivery.ts";
import { type CaseWorld, caseWorld, HANDLE, TITLE } from "./caseFakes.ts";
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
  const { sha256 } = await import("./ids.ts");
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
