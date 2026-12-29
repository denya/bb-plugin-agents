import { expect, test } from "bun:test";
import { bindCase, caseRows } from "./caseBinding.ts";
import { caseDispatch } from "./caseDelivery.ts";
import { caseWorld } from "./caseFakes.ts";
import { AMBIGUOUS, keyFor } from "./caseJournal.ts";

test("[S1] red an imported root and a busy worker wait for the worker's next revision", async () => {
  for (const state of ["running", "needs_you"] as const) {
    const w = await caseWorld();
    w.add("thr_old", { originPluginId: "session-history" });
    const task = w.work("thr_worker", { state });
    await w.save(["thr_old", "thr_worker", "thr_worker"]);
    await w.drive();
    expect(w.sends).toEqual([]);
    expect(caseRows(w.rt, "s")[0]).toMatchObject({
      thread: "thr_worker",
      work: task.ref,
      pending: 1,
      reason:
        state === "running" ? "The work is running." : "The work waits for the user's answer.",
    });
    task.state = "done";
    w.later();
    await w.drive();
    await w.drive();
    expect(w.sends.map((s) => s.thread)).toEqual(["thr_worker"]);
    expect(task.revision).toBe(2);
    expect(w.state().done).toHaveLength(1);
  }
});

test("[S1] red a new work takes an existing manual binding and its queue in order", async () => {
  const w = await caseWorld();
  w.add("thr_old");
  await w.save(["thr_old"]);
  const key = w.key();
  const task = w.work("thr_worker", { state: "running" });
  await w.save(["thr_worker"]);
  const ids = w.state().pending.map((f) => f.id);
  expect(w.journal((j) => j.roots)).toEqual({ [keyFor("project", "thr_worker")]: key });
  await w.drive();
  expect(w.sends).toEqual([]);
  task.state = "done";
  for (let i = 0; i < 5; i++) {
    w.later();
    await w.drive();
    await w.rt.processThread("w", "thr_worker");
  }
  expect(w.sends.map((s) => s.thread)).toEqual(["thr_worker", "thr_worker"]);
  expect(w.sends[0]!.text).toContain("fact-1");
  expect(w.sends[1]!.text).toContain("fact-2");
  expect(w.state()).toMatchObject({ pending: [], done: ids });
});

test("[S1] red a saved mixed binding is checked on restart even after an empty handover", async () => {
  for (const refresh of [false, true]) {
    const w = await caseWorld();
    w.add("thr_old");
    await w.save(["thr_old"]);
    const task = w.work("thr_worker", { state: "running" });
    const key = w.key();
    w.journal((j) => {
      j.cases[key]!.candidates = ["thr_old", "thr_worker"];
    });
    if (refresh) await w.save([]);
    w.restart();
    await w.drive();
    expect(w.sends).toEqual([]);
    expect(w.state()).toMatchObject({ root: "thr_worker", work: { slug: "w", ref: task.ref } });
    expect(w.state().pending).toHaveLength(refresh ? 2 : 1);
  }
});

test("[S1] red two current works hold even with a manual root until an explicit work choice", async () => {
  for (const bound of [false, true]) {
    const w = await caseWorld();
    w.add("thr_old");
    if (bound) await w.save(["thr_old"]);
    w.work("thr_left");
    w.work("thr_right");
    expect((await w.save(["thr_left", "thr_old", "thr_right"])).state).toBe("review");
    w.later();
    await w.drive();
    expect(w.sends).toEqual([]);
    expect(w.state().hold).toBe(AMBIGUOUS);
    expect(caseRows(w.rt, "s")[0]?.reason).toBe(
      "Several threads fit. Choose one with routine case-bind.",
    );
    await bindCase(w.rt, "s", { caseKey: "case-0001", thread: "thr_right" });
    await w.drive();
    expect(w.sends.map((s) => s.thread)).toEqual(["thr_right"]);
  }
});

test("[S1] red a queued manual send cannot start after a handover identifies work", async () => {
  const w = await caseWorld();
  const thread = w.add("thr_old");
  w.on.send = "silent";
  await w.save(["thr_old"]);
  await w.drive();
  const flight = w.state().flight!;
  expect(flight.phase).toBe("queued");
  w.work("thr_worker", { state: "running" });
  await w.save(["thr_worker"]);
  const dispatch = (plugin: boolean) =>
    caseDispatch(w.rt, {
      originPluginId: plugin ? "agents" : null,
      queuedMessages: plugin ? [{ originPluginId: "agents" }] : [],
      input: { text: w.sends[0]!.text, blocks: [] },
      attempt: "start-turn",
      thread,
      environment: null,
      requestedExecution: { permissionMode: "auto", providerId: "first", model: "one" },
    } as never);
  expect(await dispatch(false)).toBeNull();
  expect((await dispatch(true))?.action).toBe("reject");
  expect(w.state()).toMatchObject({ root: "thr_old", flight, pending: [{}, {}] });
  expect(w.sends).toHaveLength(1);
});

test("[S1] keep unrelated, ineligible and already claimed work cannot take a manual case", async () => {
  const w = await caseWorld();
  w.add("thr_old");
  w.work("thr_unlisted", { state: "running" });
  w.work("thr_ended", { state: "stopped" });
  w.work("thr_away", {}, { sectionId: "other" });
  w.work("thr_taken");
  await w.save(["thr_taken"], { caseKey: "case-0002" });
  await w.save(["thr_old", "thr_ended", "thr_away", "thr_taken"]);
  const row = caseRows(w.rt, "s").find((r) => r.caseKey === "case-0001")!;
  expect(row).toMatchObject({ thread: "thr_old", work: null, pending: 1 });
  expect(w.journal((j) => j.roots[keyFor("project", "thr_old")])).toBe(row.key);
});

test("[S1] keep a bound work follows its reference through replacement without a new handover", async () => {
  const w = await caseWorld();
  const task = w.work("thr_worker");
  await w.save(["thr_worker"]);
  w.add("thr_old");
  task.threadId = null;
  await w.save(["thr_old"]);
  await w.drive();
  expect(w.sends).toEqual([]);
  expect(w.state().wait).toBe("The work is getting a new thread.");
  task.threadId = "thr_next";
  w.rt.roles.set("thr_next", { slug: "w", ref: task.ref, role: "worker" });
  w.add("thr_next", { originPluginId: "agents" });
  w.later();
  await w.drive();
  expect(w.sends.map((s) => s.thread)).toEqual(["thr_next"]);
});

test("[S1] red an explicit manual bind cannot bypass the current work after an empty handover", async () => {
  const w = await caseWorld();
  w.add("thr_old");
  w.work("thr_worker", { state: "running" });
  await w.save(["thr_worker"]);
  await w.save([]);
  const before = w.state();
  await expect(bindCase(w.rt, "s", { caseKey: "case-0001", thread: "thr_old" })).rejects.toThrow(
    "Not bound: current work owns this case.",
  );
  expect(w.state()).toEqual(before);
});

test("[S1] red another running candidate blocks delivery to an idle bound work", async () => {
  const w = await caseWorld();
  w.work("thr_left");
  await w.save(["thr_left"]);
  const other = w.work("thr_right", { state: "running" });
  await w.save(["thr_left", "thr_right"]);
  await w.drive();
  expect(w.sends).toHaveLength(0);
  expect(caseRows(w.rt, "s")[0]?.reason).toBe("Another work thread is active for this case.");
  other.state = "done";
  w.later();
  await w.drive();
  expect(w.sends.map((s) => s.thread)).toEqual(["thr_left"]);
});
