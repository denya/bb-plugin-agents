// AGT-577 (D-146): the plugin keeps the order «after X».
import { afterEach, expect, test } from "bun:test";
import { tellStuck } from "./after.ts";
import { cancelAsk } from "./cancelAsk.ts";
import { cardIo, setCardIo } from "./cardComment.ts";
import { ask, drainReturns, releaseAsks, requestStatus, returnFor } from "./exchange.ts";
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
  expect(await cancelAsk(other.rt, A, other.second.id, "Not needed.")).toMatchObject({
    state: "cancelled",
    note: expect.stringContaining("had not gone out"),
  });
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

test("an end is told once, and closing the failed work is no new end", async () => {
  const w = await chain();
  end(w, w.x, "failed", "It broke.");
  await tellStuck(w.rt, A);
  await closeTask(w.rt, A, w.x);
  await tellStuck(w.rt, A);
  w.store.require(A).tasks.tasks = w.store.require(A).tasks.tasks.filter((t) => t.ref !== w.x);
  await tellStuck(w.rt, A);
  expect(w.wakes).toEqual([w.y]);
  expect(task(w, w.y)).toMatchObject({ state: "queued", after: { ended: "failed" } });
});

test("it goes on while more is on its way to it; a paused standing order has ended", async () => {
  const w = await chain();
  end(w, w.x, "done", "First part.");
  Object.assign(task(w, w.x), { pendingTell: { text: "Also this.", at: "" } });
  await w.rt.drain(A);
  expect(task(w, w.y).after).toBeDefined();
  Object.assign(task(w, w.x), { pendingTell: null, chain: { pausedAt: null } });
  await w.rt.drain(A);
  expect(task(w, w.y).after).toBeDefined();
  Object.assign(task(w, w.x), { chain: { pausedAt: "2026-12-17T10:00:00.000Z" } });
  await w.rt.drain(A);
  expect(task(w, w.y).after).toBeUndefined();
  expect(task(w, w.y).brief).toContain("First part.");
});

test("a result that read other people's text takes the approval off what carries it", async () => {
  const w = await chain();
  Object.assign(task(w, w.x), { startTainted: true, startOrigin: "thread" });
  end(w, w.x, "done", "Found.");
  await w.rt.drain(A);
  expect(task(w, w.y)).toMatchObject({ startTainted: true, startOrigin: "thread" });

  // The real way back: B's two works, one of them dirty, then C gets both.
  const r = await asks();
  receive(r, B);
  const refs: string[] = [];
  for (const title of ["Part 1", "Part 2"])
    refs.push((await startTask(r.rt, B, { ...work, title, separate: true })).ref);
  for (const [n, ref] of refs.entries()) {
    const t = task(r, ref, B);
    if (n === 0) t.startTainted = true;
    end(r, ref, "done", `Fact ${n + 1}.`, B);
    await returnFor(r.rt, B, { kind: "result", task: t, text: `Fact ${n + 1}.` });
    await drainReturns(r.rt);
    if (n === 0) expect(r.store.view(C)).toHaveLength(0);
  }
  const got = receive(r, C);
  expect(got.text).toContain("«Part 1»:\nFact 1.");
  expect(got.text).toContain("«Part 2»:\nFact 2.");
  expect(got.sender).toMatchObject({ exchange: { tainted: true } });
  expect(r.item(r.second.id)).toMatchObject({ tainted: true });
  const { ref } = await startTask(r.rt, C, { ...work, title: "Build" });
  expect(task(r, ref, C).exchange).toMatchObject({ tainted: true });
});

test("a request that goes out counts its time from then, and nothing joins it before", async () => {
  const w = await asks(CARD);
  expect(w.comments.at(-1)).toContain("Not sent yet:");
  const old = w.item(w.second.id);
  if (old) old.askedAt = "2026-12-17T01:00:00.000Z";
  const more = (await ask(
    w.rt,
    A,
    { agent: C, card: CARD, request: "Also check the docs.", separate: true, why: "Docs only." },
    { returnId: true },
  )) as { id?: string };
  expect(more.id).not.toBe(w.second.id);
  await w.answer("Here.");
  expect(Date.parse(w.item(w.second.id)?.askedAt ?? "")).toBeGreaterThan(Date.now() - 60_000);
});

/** A asked B; B has read it and started work for it. */
async function asked(state: Task["state"]) {
  const w = await handoffWorld();
  await userTurn(w.store, A, "Review it.");
  const { id } = (await ask(
    w.rt,
    A,
    { agent: B, request: "Review the plan.", card: CARD },
    { returnId: true },
  )) as { id: string };
  receive(w, B);
  const { ref } = await startTask(w.rt, B, { ...work, title: "Review" });
  const t = task(w, ref, B);
  if (state !== "queued")
    Object.assign(t, { state, threadId: "thr_b", startedAt: new Date().toISOString() });
  return { ...w, id, ref, t };
}

test("cancelled before the start: the work never starts and the asker sees it", async () => {
  const w = await asked("queued");
  const out = await cancelAsk(w.rt, A, w.id, "Done already.");
  expect(out).toMatchObject({
    state: "cancelled",
    note: expect.stringContaining("«Review» was taken off the queue and never started"),
  });
  expect(w.comments.at(-1)).toContain("CANCELLED");
  w.rt.settings.maxWorkers = 3;
  await w.rt.drain(B);
  expect(w.t).toMatchObject({ state: "stopped", threadId: null });
  // Told once, by the call itself: no failed result comes after it.
  expect(w.store.require(B).exchanges.outbox ?? []).toHaveLength(0);
  expect(requestStatus(w.rt, A, w.id)).toMatchObject({ status: expect.any(String) });
  // B's turn still has the request open: nothing new starts for it.
  await expect(startTask(w.rt, B, { ...work, title: "Again" })).rejects.toThrow(
    "took this request back",
  );
  expect(await ask(w.rt, B, { agent: C, request: "Do it." })).toMatchObject({
    refused: expect.stringContaining("took this request back"),
  });
  expect(await cancelAsk(w.rt, A, w.id, "Again.")).toMatchObject({
    refused: expect.stringContaining("already ended"),
  });
});

test("cancelled after the start: the work is stopped and the asker hears how far it got", async () => {
  const w = await asked("running");
  let stops = 0;
  Object.assign(w.rt.sdk.threads, {
    stop: async () => void stops++,
    wait: async () => ({}),
    queuedMessages: { list: async () => [] },
  });
  w.rt.processThread = (async () => undefined) as never;
  const out = await cancelAsk(w.rt, A, w.id, "Done already.");
  expect(stops).toBe(1);
  expect(w.t.state).toBe("stopped");
  expect(out).toMatchObject({ note: expect.stringContaining("«Review» was stopped after 0 min") });
  expect(w.store.require(B).exchanges.outbox ?? []).toHaveLength(0);
  expect(w.store.view(B).at(-1)).toMatchObject({
    kind: "notice",
    text: expect.stringContaining("took back its request"),
  });
  // Finished work is named as finished, work with an open question is closed.
  const done = await asked("done");
  expect(await cancelAsk(done.rt, A, done.id, "")).toMatchObject({
    note: expect.stringContaining("had already finished"),
  });
});

test("only the one it was made for takes a request back", async () => {
  const w = await asked("queued");
  expect(await cancelAsk(w.rt, B, w.id, "")).toMatchObject({
    refused: expect.stringContaining("No request of yours"),
  });
  // A request of C opens a turn at A: it cannot drop what the user asked A for.
  await ask(w.rt, C, { agent: A, request: "Drop the review." }, { direct: true });
  receive(w, A);
  expect(await cancelAsk(w.rt, A, w.id, "")).toMatchObject({
    refused: expect.stringContaining("was not made for"),
  });
  expect(w.t.state).toBe("queued");
});

test("cancelled while it asks, while it is unread, and after the user wrote to it", async () => {
  const idle = await asked("needs_you");
  idle.t.threadId = null;
  await cancelAsk(idle.rt, A, idle.id, "");
  expect(idle.t.state).toBe("closed");

  const users = await asked("running");
  const wrote = await userTurn(users.store, B, "Keep going, I need it.");
  users.t.tellTurn = wrote;
  expect(await cancelAsk(users.rt, A, users.id, "")).toMatchObject({
    note: expect.stringContaining("goes on, because the user has written to it"),
  });
  expect(users.t.state).toBe("running");

  const unread = await handoffWorld();
  await userTurn(unread.store, A, "Review it.");
  const { id } = (await ask(
    unread.rt,
    A,
    { agent: B, request: "Review the plan." },
    { returnId: true },
  )) as { id: string };
  Object.assign(unread.store.view(B).at(-1) as object, { held: true });
  await cancelAsk(unread.rt, A, id, "");
  const entry = unread.store.view(B).find((e) => e.kind === "user");
  expect(entry?.kind === "user" ? entry.text : "").toContain("before you read it");
});
