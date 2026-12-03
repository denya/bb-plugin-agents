// AGT-295 (D-024): the card is the channel. A card ask is the asker's comment in
// the card plus one ping; a repeat merges into the open request; a result is a
// card comment posted by the plugin and one ping back.
import { afterEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { type CardIo, setCardIo } from "./cardComment.ts";
import { moreCommands } from "./cliMore.ts";
import { ask, drainReturns, requestTimers, returnFor, setReturnScheduler } from "./exchange.ts";
import { fakeRuntime } from "./fakes.ts";
import { newAgentJson } from "./store.ts";
import type { Task, UserEntry } from "./types.ts";
import { flushInbox } from "./workerInbox.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
const DEV = "dev-cp";
const SEC = "security-cp";

const comments: { key: string; body: string; author: string }[] = [];
let failComments = false;
const io: CardIo = {
  known: async (k) => k !== "AGT-999",
  comment: async (key, body, author) => {
    if (failComments || key === "AGT-404") return { ok: false, detail: "no such card" };
    comments.push({ key, body, author });
    return { ok: true, detail: "{}" };
  },
};
afterEach(() => {
  comments.length = 0;
  failComments = false;
});

async function world(deskDelivery: "sent" | "queued" = "sent") {
  setCardIo(io);
  const sends: { threadId: string; text: string; mode?: string }[] = [];
  const { rt } = await fakeRuntime({
    send: async (a: { threadId: string; mode?: string; input: { text?: string }[] }) => {
      sends.push({ threadId: a.threadId, text: a.input[0]?.text ?? "", mode: a.mode });
      return { delivery: "sent", messageSequence: 1 };
    },
    update: async () => ({}),
  });
  for (const [slug, name] of [
    [DEV, "Dev Team"],
    [SEC, "Security"],
  ] as const)
    await rt.store.create(newAgentJson({ slug, name }), "Rules.");
  setReturnScheduler(() => undefined);
  let n = 0;
  rt.chatSend = (async (
    slug: string,
    input: { text: string; sender: UserEntry["sender"]; clientKey: string },
  ) =>
    rt.store.run(slug, async () => {
      const same = rt.store
        .view(slug)
        .find((e) => e.kind === "user" && e.clientKey === input.clientKey);
      if (same) return same;
      return rt.store.append(slug, {
        kind: "user",
        text: input.text,
        clientKey: input.clientKey,
        sender: input.sender,
        replyTo: null,
        attachments: [],
        // A busy desk: the message waits in the plugin's outbox (unread).
        delivery: deskDelivery,
        ...(deskDelivery === "queued" ? { held: true } : {}),
        queuedMessageId: deskDelivery === "queued" ? `q_${++n}` : null,
        messageSequence: 1,
        intentSeq: 0,
        stateRange: null,
        historyFor: null,
        tasksHash: null,
      });
    })) as unknown as Rt["chatSend"];
  return { rt, sends };
}

function worker(rt: Rt, owner: string, ref: string, extra: Partial<Task> = {}): Task {
  const task = {
    ref,
    revision: 1,
    title: `Work ${ref}`,
    kind: "code",
    state: "running",
    threadId: `thr_${ref}`,
    environmentId: "env_x",
    eventCursor: 0,
    wake: false,
    brief: "b",
    model: "m",
    modelLabel: "M",
    provider: "p",
    reasoning: null,
    authorised: [],
    needsYou: null,
    result: null,
    createdAt: new Date().toISOString(),
    ...extra,
  } as unknown as Task;
  rt.store.require(owner).tasks.tasks.push(task);
  return task;
}

const users = (rt: Rt, slug: string) =>
  rt.store.view(slug).filter((e): e is UserEntry => e.kind === "user");

test("5 card asks while Security's desk is busy: 1 request, 1 queued ping, 5 comments, all go on", async () => {
  const { rt, sends } = await world("queued");
  const w = worker(rt, DEV, "t_dev1");
  const outs = [];
  for (const text of ["Review 0.5.17.", "Addendum 1", "Addendum 2", "Addendum 3", "Final range"])
    outs.push(await ask(rt, DEV, { agent: SEC, request: text, card: "agt-295" }, { worker: w }));
  expect(outs.map((o) => ("state" in o ? o.state : "refused"))).toEqual([
    "sent",
    "merged",
    "merged",
    "merged",
    "merged",
  ]);
  expect(rt.store.require(DEV).exchanges.items).toHaveLength(1);
  expect(rt.store.require(DEV).exchanges.items[0]?.boardCard).toBe("AGT-295");
  const inSec = users(rt, SEC);
  expect(inSec).toHaveLength(1);
  expect(inSec[0]?.text).toContain(
    "Card AGT-295 changed (by «Dev Team»), look: bb tasks show AGT-295",
  );
  expect(comments.map((c) => [c.key, c.author])).toEqual(Array(5).fill(["AGT-295", "Dev Team"]));
  expect(comments[4]?.body).toBe("Final range");
  expect(rt.store.require(SEC).tasks.tasks).toHaveLength(0);
  expect(sends.filter((s) => s.mode === "steer-if-active")).toHaveLength(0);
});

test("a read ping: the next card ask sends one new ping", async () => {
  const { rt } = await world("sent");
  const w = worker(rt, DEV, "t_dev1");
  await ask(rt, DEV, { agent: SEC, request: "Review.", card: "AGT-295" }, { worker: w });
  await ask(rt, DEV, { agent: SEC, request: "More.", card: "AGT-295" }, { worker: w });
  expect(users(rt, SEC)).toHaveLength(2);
  expect(rt.store.require(DEV).exchanges.items).toHaveLength(1);
});

test("two Dev Team tasks on one card share a request; other cards and no card stay apart", async () => {
  const { rt } = await world("queued");
  const a = worker(rt, DEV, "t_a");
  const b = worker(rt, DEV, "t_b");
  await ask(rt, DEV, { agent: SEC, request: "A", card: "AGT-295" }, { worker: a });
  const same = await ask(rt, DEV, { agent: SEC, request: "B", card: "AGT-295" }, { worker: b });
  expect("state" in same && same.state).toBe("merged");
  await ask(rt, DEV, { agent: SEC, request: "C", card: "AGT-296" }, { worker: b });
  expect(rt.store.require(DEV).exchanges.items.map((i) => i.boardCard)).toEqual([
    "AGT-295",
    "AGT-296",
  ]);
});

test("an unknown card is no card, with one notice line", async () => {
  const { rt } = await world();
  const w = worker(rt, DEV, "t_dev1");
  const r = await ask(rt, DEV, { agent: SEC, request: "Hi", card: "AGT-999" }, { worker: w });
  expect(r).toMatchObject({ state: "sent" });
  expect("note" in r && r.note).toContain("not a card bb tasks knows");
  expect(rt.store.require(DEV).exchanges.items[0]?.boardCard).toBeUndefined();
  expect(comments).toHaveLength(0);
});

test("Security's work on the card runs: 3 more pings make 1 held note, the desk gets none; read → a new one", async () => {
  const { rt, sends } = await world("sent");
  const w = worker(rt, DEV, "t_dev1");
  await ask(rt, DEV, { agent: SEC, request: "Review.", card: "AGT-295" }, { worker: w });
  const item = rt.store.require(DEV).exchanges.items[0];
  const sec = worker(rt, SEC, "t_sec1", {
    exchange: { id: item?.id as string, asker: DEV, depth: 1, chain: [DEV, SEC] },
  });
  for (const t of ["x", "y", "z"])
    await ask(rt, DEV, { agent: SEC, request: t, card: "AGT-295" }, { worker: w });
  expect(users(rt, SEC)).toHaveLength(1);
  expect(sec.inbox).toHaveLength(1);
  expect(sends.filter((s) => s.threadId === sec.threadId)).toHaveLength(0);
  // The turn ends: one digest; a later ping while busy again is one new held note.
  sec.state = "done";
  await rt.store.run(SEC, () => flushInbox(rt, SEC, sec));
  expect(sends.filter((s) => s.threadId === sec.threadId)).toHaveLength(1);
  sec.state = "running";
  await ask(rt, DEV, { agent: SEC, request: "w", card: "AGT-295" }, { worker: w });
  expect(sec.inbox).toHaveLength(1);
});

test("2 results before the asker reads: 2 comments in §3.5 format, 1 ping; a replay adds none", async () => {
  const { rt, sends } = await world("sent");
  const w = worker(rt, DEV, "t_dev1");
  await ask(rt, DEV, { agent: SEC, request: "Review.", card: "AGT-295" }, { worker: w });
  const item = rt.store.require(DEV).exchanges.items[0];
  const x = { id: item?.id as string, asker: DEV, depth: 1, chain: [DEV, SEC] };
  const r1 = worker(rt, SEC, "t_s1", { exchange: x, state: "done" });
  const r2 = worker(rt, SEC, "t_s2", { exchange: x, state: "running" });
  comments.length = 0;
  await rt.store.run(SEC, () =>
    returnFor(rt, SEC, {
      kind: "result",
      task: r1,
      text: "VERDICT: changes\n1. [major] a.ts:1 — x",
    }),
  );
  await rt.store.run(SEC, () =>
    returnFor(rt, SEC, { kind: "result", task: r2, text: "Looks fine." }),
  );
  await drainReturns(rt);
  expect(comments).toHaveLength(2);
  expect(comments[0]?.author).toBe("Security");
  expect(comments[0]?.body.split("\n")[0]).toBe("VERDICT: changes");
  expect(comments[0]?.body).toMatch(/\nref: x_[^/]+\/t_s1\/1$/);
  expect(comments[1]?.body.split("\n")[0]).toBe("VERDICT: info");
  expect(w.inbox).toHaveLength(1);
  expect(w.inbox?.[0]?.text).toContain("Card AGT-295: comment by «Security»");
  // A replay of the first return posts nothing new.
  await rt.store.run(SEC, () =>
    returnFor(rt, SEC, {
      kind: "result",
      task: r1,
      text: "VERDICT: changes\n1. [major] a.ts:1 — x",
    }),
  );
  await drainReturns(rt);
  expect(comments).toHaveLength(2);
  w.state = "done";
  await rt.store.run(DEV, () => flushInbox(rt, DEV, w));
  expect(sends.filter((s) => s.threadId === w.threadId)).toHaveLength(1);
});

test("a comment that cannot be posted: one retry, then the whole result with the reason", async () => {
  const { rt } = await world("sent");
  const w = worker(rt, DEV, "t_dev1", { state: "done" });
  await ask(rt, DEV, { agent: SEC, request: "", card: "AGT-295" }, { worker: w });
  const item = rt.store.require(DEV).exchanges.items[0];
  const r1 = worker(rt, SEC, "t_s1", {
    exchange: { id: item?.id as string, asker: DEV, depth: 1, chain: [DEV, SEC] },
    state: "done",
  });
  failComments = true;
  let calls = 0;
  setCardIo({
    known: io.known,
    comment: async () => {
      calls++;
      return { ok: false, detail: "card gone" };
    },
  });
  await rt.store.run(SEC, () =>
    returnFor(rt, SEC, { kind: "result", task: r1, text: "Full verdict text." }),
  );
  await drainReturns(rt);
  expect(calls).toBe(2);
  const reply = rt.store.require(DEV).exchanges.items[0]?.replies?.at(-1);
  expect(reply?.text).toContain("Full verdict text.");
  expect(reply?.text).toContain("(not posted to the card AGT-295: card gone)");
  expect(rt.store.require(DEV).exchanges.items[0]?.state).toBe("resolved");
});

// ----- §3.6 asks without a card, §3.7 caps ----------------------------------------

test("5 asks without a card from one task: 1 request, 1 message with the original and 4 updates", async () => {
  const { rt } = await world("queued");
  const w = worker(rt, DEV, "t_dev1");
  const states = [];
  for (const t of ["Review 0.5.17.", "Addendum 1", "Addendum 2", "Addendum 3", "Final range"])
    states.push(
      (await ask(rt, DEV, { agent: SEC, request: t }, { worker: w })) as { state: string },
    );
  expect(states.map((x) => x.state)).toEqual(["sent", "merged", "merged", "merged", "merged"]);
  expect(rt.store.require(DEV).exchanges.items).toHaveLength(1);
  const inSec = users(rt, SEC);
  expect(inSec).toHaveLength(1);
  expect(inSec[0]?.text).toContain("Review 0.5.17.");
  expect(inSec[0]?.text).toContain("Updates since (newest last):");
  expect(inSec[0]?.text).toContain("«Final range»");
  expect(rt.store.require(SEC).tasks.tasks).toHaveLength(0);
});

test("asks without a card from different tasks stay separate requests", async () => {
  const { rt } = await world("queued");
  const a = worker(rt, DEV, "t_a");
  const b = worker(rt, DEV, "t_b");
  await ask(rt, DEV, { agent: SEC, request: "A" }, { worker: a });
  await ask(rt, DEV, { agent: SEC, request: "B" }, { worker: b });
  expect(rt.store.require(DEV).exchanges.items).toHaveLength(2);
});

test("a read request: the update goes as one short message; to running work as one held note", async () => {
  const { rt } = await world("sent");
  const w = worker(rt, DEV, "t_dev1");
  await ask(rt, DEV, { agent: SEC, request: "Check X." }, { worker: w });
  await ask(rt, DEV, { agent: SEC, request: "Also Y." }, { worker: w });
  expect(users(rt, SEC).at(-1)?.text).toContain("Update from «Dev Team»");
  const id = rt.store.require(DEV).exchanges.items[0]?.id as string;
  const sec = worker(rt, SEC, "t_s1", {
    exchange: { id, asker: DEV, depth: 1, chain: [DEV, SEC] },
  });
  await ask(rt, DEV, { agent: SEC, request: "And Z." }, { worker: w });
  await ask(rt, DEV, { agent: SEC, request: "And W." }, { worker: w });
  expect(users(rt, SEC)).toHaveLength(2);
  expect(sec.inbox).toHaveLength(1);
  expect(sec.inbox?.[0]?.text).toContain("«And W.»");
});

test("hour cap: a new target waits and goes out by itself, exit 0; an open request takes a merge", async () => {
  const { rt } = await world("sent");
  rt.settings.agentAsksPerHour = 2;
  await rt.store.create(newAgentJson({ slug: "pr-cp", name: "PR" }), "Rules.");
  const w = worker(rt, DEV, "t_dev1");
  const w2 = worker(rt, DEV, "t_dev2");
  const t0 = Date.now();
  await ask(rt, DEV, { agent: SEC, request: "1" }, { worker: w, now: t0 });
  await ask(rt, DEV, { agent: SEC, request: "2" }, { worker: w2, now: t0 });
  // A CLI ask from a third task to PR: over the hour cap, no open request to PR.
  const w3 = worker(rt, DEV, "t_dev3");
  const { defineCli } = await import("@get-bb/plugin-sdk");
  const cli = defineCli({ name: "agents", summary: "t", commands: moreCommands(rt, (x) => x) });
  const res = await cli.run(["ask", "pr-cp", "Notes", "please"], {
    signal: new AbortController().signal,
    threadId: w3.threadId as string,
  });
  expect(res.exitCode).toBe(0);
  expect(res.stdout).toContain("Queued (hour 2/2");
  expect(users(rt, "pr-cp")).toHaveLength(0);
  const notices = rt.store.view(DEV).filter((e) => e.kind === "notice");
  expect(notices).toHaveLength(1);
  // Another ask to Security from a new task merges into the newest open request.
  const w4 = worker(rt, DEV, "t_dev4");
  expect(await ask(rt, DEV, { agent: SEC, request: "3" }, { worker: w4, now: t0 })).toMatchObject({
    state: "merged",
    note: expect.stringContaining("hour 3/2"), // the waiting one counts
  });
  // An hour later the waiting request goes out by itself, once.
  await requestTimers(rt, t0 + 3_600_000 + 1000);
  await requestTimers(rt, t0 + 3_600_000 + 2000);
  expect(users(rt, "pr-cp")).toHaveLength(1);
  const toPr = rt.store.require(DEV).exchanges.items.find((i) => i.to === "pr-cp");
  expect(toPr?.deferred).toBeUndefined();
  expect(toPr?.state).toBe("sent");
});

test("no cap text tells an agent to stop", async () => {
  const src = await readFile(new URL("./exchange.ts", import.meta.url), "utf8");
  expect(src).not.toContain("Then stop.");
  expect(src).not.toContain("capRefusal");
});
