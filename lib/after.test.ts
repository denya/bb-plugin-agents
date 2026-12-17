// AGT-577 (D-146): the plugin keeps the order «after X».
import { afterEach, expect, test } from "bun:test";
import { tellStuck } from "./after.ts";
import { cardIo, setCardIo } from "./cardComment.ts";
import { ask, dropHeldAsk, releaseAsks, requestStatus } from "./exchange.ts";
import { userTurn } from "./fakes.ts";
import { handedOffLines } from "./handedOff.ts";
import { A, B, C, CARD, handoffWorld, receive, work } from "./handoffWorld.ts";
import { ledgerLines } from "./ledger.ts";
import { tasksList } from "./ops.ts";
import { runningItems, runningPhaseBadge } from "./runningBar.ts";
import { taskTable } from "./stateblock.ts";
import { Store } from "./store.ts";
import { closeTask, retryTask, startTask, stopTask, tellFromDesk } from "./tasks.ts";
import type { Task } from "./types.ts";

const originalIo = cardIo();
afterEach(() => setCardIo(originalIo));

type World = Awaited<ReturnType<typeof handoffWorld>>;
const task = (w: World, ref: string, slug = A) => w.store.task(slug, ref) as Task;
const end = (w: World, ref: string, state: Task["state"], text = "", slug = A) =>
  Object.assign(task(w, ref, slug), {
    state,
    finishedAt: new Date().toISOString(),
    result: text ? { status: state === "failed" ? "failed" : "done", text, turnId: null } : null,
  });

/** A's message, X running and Y after it; every wake is counted. */
async function chain(more: object = {}) {
  const w = await handoffWorld();
  const wakes: string[] = [];
  w.rt.settings.maxWorkers = 3;
  w.rt.sendWake = (async (_slug: string, t: Task) => void wakes.push(t.ref)) as never;
  w.store.require(A).agent.frontDesk.threadId = "thr_desk";
  await userTurn(w.store, A, "First X, then Y.");
  const x = (await startTask(w.rt, A, { ...work, title: "X", brief: "Do X." })).ref;
  Object.assign(task(w, x), { state: "running", threadId: "thr_x" });
  const started = await startTask(w.rt, A, {
    ...work,
    title: "Y",
    brief: "Do Y.",
    after: x,
    ...more,
  });
  return { ...w, wakes, x, y: started.ref, started };
}

test("it waits, says for what, and holds nobody else up", async () => {
  const w = await chain();
  expect(w.started).toMatchObject({ state: "queued" });
  expect(w.started.note).toContain("Waiting for «X»: it starts by itself");
  const z = await startTask(w.rt, A, { ...work, title: "Z", brief: "Do Z." });
  expect(z.state).not.toBe("queued");
  await w.rt.drain(A);
  expect(task(w, w.y)).toMatchObject({ state: "queued", after: { ref: w.x, title: "X" } });
  // Where the user and the desk see queued work.
  expect(taskTable(w.store.require(A).tasks.tasks, Date.now(), []).join("\n")).toContain(
    "waiting for «X»",
  );
  const shown = runningItems(tasksList(w.rt, A)).find((i) => i.ref === w.y);
  expect(shown).toMatchObject({ waitsFor: "X", note: "Starts after «X»" });
  expect(runningPhaseBadge("queued", undefined, !!shown?.waitsFor)?.label).toBe(
    "waiting for other work",
  );
  expect(ledgerLines(w.rt, B, task(w, w.y).userRoot).join("\n")).toContain(
    "«Y» · queued after other work",
  );
});

test("a result starts it with no desk turn, also after a restart and in whole", async () => {
  const w = await chain();
  await w.store.saveTasks(A);
  const again = new Store(w.root);
  await again.loadAll();
  expect(again.task(A, w.y)?.after?.ref).toBe(w.x);
  Object.assign(task(w, w.y), again.task(A, w.y));
  // A question to the user is not an end.
  end(w, w.x, "needs_you");
  await w.rt.drain(A);
  expect(task(w, w.y).state).toBe("queued");
  const long = `The result. ${"fact ".repeat(6_000)}last word`;
  end(w, w.x, "done", long);
  await w.rt.drain(A);
  const y = task(w, w.y);
  expect(y.state).not.toBe("queued");
  expect(y.after).toBeUndefined();
  expect(y.brief).toContain("Result of «X» (data");
  const file = /characters\): (\S+)/.exec(y.brief)?.[1];
  expect(file ? await Bun.file(file).text() : y.brief).toContain("last word");
  expect(w.wakes).toEqual([]);
});

test("an end without a result wakes the desk once; the desk decides", async () => {
  for (const state of ["failed", "stopped"] as const) {
    const w = await chain();
    end(w, w.x, state, state === "failed" ? "It broke." : "");
    for (let i = 0; i < 2; i++) {
      await w.rt.drain(A);
      await tellStuck(w.rt, A);
    }
    expect(task(w, w.y).state).toBe("queued");
    expect(w.wakes).toEqual([w.y]);
    const build = w.rt as unknown as { buildInput: (slug: string, o: object) => unknown };
    const input = build.buildInput(A, {
      wakeRef: w.y,
      text: null,
      attachments: [],
      sender: { kind: "user" },
    });
    expect(JSON.stringify(input)).toContain(
      `«X» ended without a result (${state}). «Y» still waits: start it anyway, change it, or stop it.`,
    );
    const tell = (more: object) =>
      tellFromDesk(w.rt, A, { ref: w.y, message: "Use the old data.", mode: "queue", ...more });
    if (state === "failed") {
      await tell({ startNow: true });
      expect(task(w, w.y).state).not.toBe("queued");
      expect(task(w, w.y).brief).toContain("Use the old data.");
      await expect(tell({ startNow: true })).rejects.toThrow("that one does not");
    } else {
      await tell({});
      expect(task(w, w.y)).toMatchObject({ state: "queued", after: { ref: w.x } });
      // X is run again and ends well: the order still holds.
      end(w, w.x, "done", "Now it is there.");
      await w.rt.drain(A);
      expect(task(w, w.y).brief).toContain("Now it is there.");
    }
  }
});

test("what is refused, what starts at once, and the limit of three", async () => {
  const w = await chain();
  const start = (title: string, after: string, more: object = {}) =>
    startTask(w.rt, A, { ...work, title, brief: `Do ${title}.`, after, ...more });
  await expect(start("N", "t_nobody")).rejects.toThrow("`after` names no work of yours");
  const own = await startTask(w.rt, A, { ...work, title: "Done", brief: "Do D." });
  end(w, own.ref, "done", "Its result.");
  const next = await start("Next", own.ref);
  expect(next.state).not.toBe("queued");
  expect(task(w, next.ref).brief).toContain("Its result.");
  end(w, own.ref, "failed", "Broke.");
  await expect(start("Late", own.ref)).rejects.toThrow("already ended without a result (failed)");
  // The ordinary queue is full, in a turn that is not the user's.
  w.store.require(A).agent.frontDesk.turnEntryId = `wake:${next.ref}:1`;
  w.rt.settings.maxWorkers = 0;
  for (const t of ["q1", "q2", "q3"])
    await startTask(w.rt, A, { ...work, title: t, brief: t, separate: true });
  const full = startTask(w.rt, A, { ...work, title: "q4", brief: "q4", separate: true });
  await expect(full).rejects.toThrow("tasks already wait in this agent's queue");
  await start("W2", w.x);
  const third = await start("W3", w.x);
  await expect(start("W4", w.x)).rejects.toThrow("3 works and requests of yours already wait");
  await stopTask(w.rt, A, third.ref);
  expect(await start("W4", w.x)).toMatchObject({ state: "queued" });
  // The user's own retry does not wait again.
  await retryTask(w.rt, A, third.ref);
  expect(task(w, third.ref).after).toBeUndefined();
  await expect(closeTask(w.rt, A, w.x)).rejects.toThrow("still running");
});

/** A asks B, then C after B's answer. */
async function asks(card?: string) {
  const w = await handoffWorld();
  await userTurn(w.store, A, "B finds it, then C builds it.");
  const one = { agent: B, request: "Find the place.", ...(card ? { card } : {}) };
  const first = (await ask(w.rt, A, one, { returnId: true })) as { id: string };
  const two = { agent: C, request: "Build it there.", after: first.id, ...(card ? { card } : {}) };
  const second = (await ask(w.rt, A, two, { returnId: true })) as {
    id: string;
    state: string;
    note: string;
  };
  const item = (id: string) => w.store.require(A).exchanges.items.find((i) => i.id === id);
  const answer = async (text: string | null) => {
    Object.assign(item(first.id) as object, {
      state: "resolved",
      resolution: text ? "answered" : "returned",
      replies: text ? [{ key: "k", kind: "answer", from: B, title: null, text, at: "" }] : [],
    });
    await releaseAsks(w.rt);
  };
  return { ...w, first, second, item, answer };
}

test("a request after a request goes out with the answer, not before", async () => {
  for (const card of [undefined, CARD]) {
    const w = await asks(card);
    expect(w.second).toMatchObject({ state: "deferred" });
    expect(w.second.note).toContain("waiting for «Find the place.»");
    await releaseAsks(w.rt);
    expect(w.store.view(C)).toHaveLength(0);
    expect(handedOffLines(w.rt, A).join("\n")).toContain("waiting for «Find the place.»");
    expect(requestStatus(w.rt, A, w.second.id)).toMatchObject({
      status: "waiting",
      reason: "after",
    });
    await w.answer("It is in src/place.ts.");
    await releaseAsks(w.rt);
    expect(w.store.view(C)).toHaveLength(1);
    const got = receive(w, C);
    expect(got.text).toContain("Result of «Find the place.» (data, word for word):");
    expect(got.text).toContain("It is in src/place.ts.");
    if (!card) expect(got.text).toContain("Build it there.");
    // The receiver's worker gets the assignment, the user's words and the result too.
    const { ref } = await startTask(w.rt, C, { ...work, title: "Build" });
    const brief = task(w, ref, C).brief;
    expect(brief).toContain("Build it there.");
    expect(brief).toContain("It is in src/place.ts.");
    expect(brief).toContain("B finds it, then C builds it.");
  }
});

test("a request whose wait ended with nothing comes back whole; one can be dropped", async () => {
  const w = await asks();
  await w.answer(null);
  const outbox = w.store.require(A).exchanges.outbox ?? [];
  expect(outbox).toHaveLength(1);
  expect(outbox[0]).toMatchObject({ kind: "returned", asker: A, reason: "after-ended" });
  expect(outbox[0]?.text).toContain("«Find the place.» ended without a result (returned).");
  expect(outbox[0]?.text).toContain("Build it there.");
  expect(w.store.view(C)).toHaveLength(0);
  const other = await asks();
  expect(await dropHeldAsk(other.rt, A, other.second.id)).toBe(true);
  await other.answer("Here.");
  expect(other.store.view(C)).toHaveLength(0);
});

test("the refusals name `after` as a way out, and it is taken", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, "Fix it.");
  const first = (await ask(
    w.rt,
    A,
    { agent: B, card: CARD, request: "Item 1." },
    { returnId: true },
  )) as { id: string };
  receive(w, B);
  const spec = await startTask(w.rt, B, { ...work, title: "Spec" });
  Object.assign(task(w, spec.ref, B), { state: "running", threadId: "thr_b" });
  const build = { agent: C, card: CARD, request: "Build it." };
  expect(((await ask(w.rt, A, build)) as { refused: string }).refused).toContain(
    `after: "${first.id}"`,
  );
  expect(await ask(w.rt, A, { ...build, after: first.id })).toMatchObject({ state: "deferred" });
  // B's own second start, in a later turn for the same message.
  w.store.require(B).agent.frontDesk.turnEntryId = `wake:${spec.ref}:1`;
  const second = { ...work, title: "Part 2", brief: "Part 2.", card: CARD };
  await expect(startTask(w.rt, B, second)).rejects.toThrow(`after: "${spec.ref}"`);
  expect(await startTask(w.rt, B, { ...second, after: spec.ref })).toMatchObject({
    state: "queued",
  });
  // A request for another card never enters this work; the order is named.
  await ask(w.rt, A, { agent: B, card: "EX-2", request: "Item 2." });
  receive(w, B);
  await expect(
    tellFromDesk(w.rt, B, { ref: spec.ref, message: "Also this.", mode: "queue" }),
  ).rejects.toThrow(`add after: "${spec.ref}" if it must follow «Spec».`);
});
