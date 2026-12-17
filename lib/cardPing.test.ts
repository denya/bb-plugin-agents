// AGT-295 (D-024): the card is the channel. A card ask is the asker's comment in
// the card plus one ping; a repeat merges into the open request; a result is a
// card comment posted by the plugin and one ping back.
import { afterEach, expect, spyOn, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { type CardIo, setCardIo } from "./cardComment.ts";
import { moreCommands } from "./cliMore.ts";
import { ask, drainReturns, requestTimers, returnFor, setReturnScheduler } from "./exchange.ts";
import { fakeRuntime, userTurn } from "./fakes.ts";
import { Roles } from "./roles.ts";
import { Runtime } from "./runtime.ts";
import { newAgentJson, Store } from "./store.ts";
import { startTask, tellTask } from "./tasks.ts";
import type { EventRowLike } from "./turns.ts";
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
    return { ok: true, detail: "{}", id: `comment-${comments.length}` };
  },
};
afterEach(() => {
  comments.length = 0;
  failComments = false;
});

async function world(
  deskDelivery: "sent" | "queued" = "sent",
  workerHost: Record<string, unknown> = {},
) {
  setCardIo(io);
  const sends: { threadId: string; text: string; mode?: string }[] = [];
  const { rt } = await fakeRuntime({
    send: async (a: { threadId: string; mode?: string; input: { text?: string }[] }) => {
      sends.push({ threadId: a.threadId, text: a.input[0]?.text ?? "", mode: a.mode });
      return { delivery: "sent", messageSequence: 1 };
    },
    update: async () => ({}),
    ...workerHost,
  });
  for (const [slug, name] of [
    [DEV, "Dev Team"],
    [SEC, "Security"],
  ] as const)
    await rt.store.create(newAgentJson({ slug, name }), "Rules.");
  setReturnScheduler(() => undefined);
  let n = 0;
  const installDesk = (rt: Rt) => {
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
  };
  installDesk(rt);
  return { rt, sends, installDesk };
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
    "Card AGT-295, comment comment-5 (REQUEST) by «Dev Team»: bb tasks show AGT-295",
  );
  expect(comments.map((c) => [c.key, c.author])).toEqual(Array(5).fill(["AGT-295", "Dev Team"]));
  expect(comments[4]?.body).toStartWith(
    "REQUEST\nAssignment from «Dev Team» (your part of the work), not the user's words:\n```\nFinal range\n```",
  );
  // AGT-577: the one unread message holds every request it stands for, not the last alone.
  for (const part of ["Review 0.5.17.", "Addendum 1", "Addendum 3", "Final range"])
    expect(inSec[0]?.text).toContain(part);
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
  // AGT-333: a changes result is urgent; the later plain result does not replace it.
  expect(w.inbox?.[0]?.text).toContain("Card AGT-295: «Security» — CHANGES. 1. [major] a.ts:1 — x");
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

test.each([false, true])(
  "the last card result prevents a false return (legacy open item: %s)",
  async (legacy) => {
    const { rt } = await world();
    const x = await cardAsk(rt);
    const first = worker(rt, SEC, "t_first", { exchange: x, state: "done" });
    const last = worker(rt, SEC, "t_last", { exchange: x });
    await rt.store.run(SEC, () =>
      returnFor(rt, SEC, { kind: "result", task: first, text: "VERDICT: info" }),
    );
    await drainReturns(rt);
    const item = () => rt.store.require(DEV).exchanges.items[0];
    expect(item()).toMatchObject({ state: "accepted", results: 1 });
    if (!legacy) last.state = "done";
    await rt.store.run(SEC, () =>
      returnFor(rt, SEC, { kind: "result", task: last, text: "VERDICT: ok" }),
    );
    await drainReturns(rt);
    expect(item()).toMatchObject({ state: legacy ? "accepted" : "resolved", results: 2 });
    last.state = "done";
    await requestTimers(rt, item()?.due);
    await drainReturns(rt);
    expect(item()).toMatchObject({ state: "resolved", resolution: "done", results: 2 });
    expect(users(rt, DEV)).toHaveLength(2);
    expect(rt.store.view(DEV).some((entry) => entry.eventKey === `${x.id}:returned`)).toBe(false);
    expect(comments).toHaveLength(3);
  },
);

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

// AGT-333: the AGT-330 replay (03.12 12:57:48 comment, 12:58:05 result, verbatim).
const AGT330_COMMENT = `VERDICT: NOT OK — Agents 1b4db166, VM af3603b

1. bb-plugin-agents/lib/hookCleanup.ts:111 · critical · Startup cleanup can permanently delete user-owned data · If settings.json resolves to the legacy backup, startup deletes the active settings file. A directory at an expected file path is also removed recursively. · Preserve the resolved active settings target and unlink only verified legacy files. Preserve unknown directory contents.
2. bb-plugin-vm/vm/broker/src/download.test.ts:9 · critical · The VM release tree retains private school-chat attachment identifiers from 48c7b28, already present at the range base · Public source distribution would expose the private object paths and chat identifiers even with a dummy signature. Remote visibility was not verified. · Use synthetic fixtures and check whether any existing refs exposed the original paths before publishing.`;
const AGT330_RESULT = `CEO запросил полный аудит изменений к 0.5.19 в Agents (\`1b4db166\`) и VM (\`af3603b\`). В AGT-330 опубликован один комментарий **VERDICT: NOT OK**, ID \`01TEST000000000000000000A1\`.

- **Критично, \`lib/hookCleanup.ts:111\`.** Очистка при запуске может удалить действующий файл настроек Claude или рекурсивно удалить пользовательские файлы. Нужно сохранить цель активной ссылки и удалять только подтверждённые файлы старого хука.
- **Критично, \`vm/broker/src/download.test.ts:9\`.** В тестах VM остались идентификаторы вложений приватного школьного чата. Перед публикацией их нужно заменить синтетическими и проверить, какие ветки и теги уже содержат исходные данные.

Публичность VM-репозитория не проверял. Живой сценарий из карточки повторно не запускал.`;

async function cardAsk(rt: Rt, w?: Task) {
  await ask(
    rt,
    DEV,
    { agent: SEC, request: "Audit 0.5.19.", card: "AGT-330" },
    w ? { worker: w } : { direct: true },
  );
  const item = rt.store.require(DEV).exchanges.items[0];
  return { id: item?.id as string, asker: DEV, depth: 1, chain: [DEV, SEC] };
}

test("AGT-333 replay: the worker's own NOT OK comment makes the result blocked; the ping carries the finding", async () => {
  const { rt } = await world("sent");
  const w = worker(rt, DEV, "t_dev1");
  const x = await cardAsk(rt, w);
  const r1 = worker(rt, SEC, "t_audit", {
    exchange: x,
    state: "done",
    threadId: "thr_secaudit",
    startedAt: "2026-12-03T12:52:40.000Z",
  });
  setCardIo({
    ...io,
    comments: async () => [
      {
        id: "01TEST000000000000000000A1",
        kind: "agent",
        authorName: "Security",
        threadId: "thr_secaudit",
        createdAt: "2026-12-03T12:57:48.575Z",
        body: AGT330_COMMENT,
      },
      // Older than the work: not this worker's.
      {
        id: "c_old",
        kind: "agent",
        authorName: "Security",
        threadId: "thr_other",
        createdAt: "2026-12-03T10:00:00.000Z",
        body: "VERDICT: ok",
      },
    ],
  });
  comments.length = 0;
  await rt.store.run(SEC, () =>
    returnFor(rt, SEC, { kind: "result", task: r1, text: AGT330_RESULT }),
  );
  await drainReturns(rt);
  expect(comments).toHaveLength(1);
  expect(comments[0]?.body.split("\n").slice(0, 2)).toEqual([
    "VERDICT: blocked",
    "Worker's own comment: 01TEST000000000000000000A1",
  ]);
  expect(comments[0]?.body).toContain("опубликован один комментарий");
  const line = w.inbox?.[0];
  expect(line?.key.endsWith(":urgent")).toBe(true);
  expect(line?.text).toContain(
    "Card AGT-330: «Security» — BLOCKED. 1. bb-plugin-agents/lib/hookCleanup.ts:111 · critical ·",
  );
  expect(line?.text).toContain("2. bb-plugin-vm/vm/broker/src/download.test.ts:9");
  setCardIo(io);
});

test.each([
  ["GOAL v2", "ok"],
  ["**GOAL v2**", "ok"],
  ["CONFLICT", "ok"],
  ["SHIPPED", "ok"],
  ["REVIEW", "changes"],
] as const)("a card marker %s gives the worker result %s", async (marker, verdict) => {
  const { rt } = await world("sent");
  const w = worker(rt, DEV, "t_dev1");
  const x = await cardAsk(rt, w);
  const task = worker(rt, SEC, "t_s1", { exchange: x, state: "done" });
  setCardIo({
    ...io,
    comments: async () => [
      {
        id: "c_marker",
        kind: "agent",
        authorName: "Security",
        threadId: "thr_t_s1",
        createdAt: task.createdAt,
        body: `${marker}\n1. [high] a.ts:1 — risk noted in the card`,
      },
    ],
  });
  comments.length = 0;
  await rt.store.run(SEC, () => returnFor(rt, SEC, { kind: "result", task, text: "VERDICT: ok" }));
  await drainReturns(rt);
  expect(comments).toHaveLength(1);
  expect(comments[0]?.body.split("\n")[0]).toBe(`VERDICT: ${verdict}`);
  expect(w.inbox?.[0]?.text).toContain(verdict === "ok" ? "verdict ok." : "— CHANGES.");
});

test("AGT-333 unreadable comments: the verdict comes from the result alone, a warning, the work goes on", async () => {
  const { rt } = await world("sent");
  const w = worker(rt, DEV, "t_dev1");
  const x = await cardAsk(rt, w);
  const r1 = worker(rt, SEC, "t_s1", { exchange: x, state: "done" });
  const warns: string[] = [];
  const warn = rt.bb.log.warn;
  rt.bb.log.warn = (m: string) => {
    warns.push(m);
  };
  setCardIo({ ...io, comments: async () => null });
  comments.length = 0;
  await rt.store.run(SEC, () =>
    returnFor(rt, SEC, { kind: "result", task: r1, text: AGT330_RESULT }),
  );
  await drainReturns(rt);
  rt.bb.log.warn = warn;
  setCardIo(io);
  expect(warns.some((m) => m.includes("comments not readable"))).toBe(true);
  // Without the comment the Russian «Критично» findings still make it blocked.
  expect(comments[0]?.body.split("\n")[0]).toBe("VERDICT: blocked");
  expect(w.inbox?.[0]?.text).toContain("BLOCKED");
});

test("AGT-333 dedup on the desk: a blocked result replaces an unread info ping; a later info adds only its comment", async () => {
  const { rt } = await world("queued");
  // The asking work has closed: the results go to the asker's front desk.
  const w = worker(rt, DEV, "t_dev1");
  const x = await cardAsk(rt, w);
  w.state = "closed";
  const r1 = worker(rt, SEC, "t_s1", { exchange: x, state: "done" });
  const r2 = worker(rt, SEC, "t_s2", { exchange: x, state: "done" });
  const r3 = worker(rt, SEC, "t_s3", { exchange: x, state: "done" });
  const pings = () =>
    users(rt, DEV).filter(
      (e) => e.sender.kind === "agent" && e.sender.ping?.startsWith(`card:${SEC}>${DEV}#AGT-330`),
    );
  comments.length = 0;
  await rt.store.run(SEC, () =>
    returnFor(rt, SEC, { kind: "result", task: r1, text: "Looks fine." }),
  );
  await drainReturns(rt);
  expect(pings()).toHaveLength(1);
  expect(pings()[0]?.text).toContain("verdict info");
  await rt.store.run(SEC, () =>
    returnFor(rt, SEC, {
      kind: "result",
      task: r2,
      text: "VERDICT: blocked\n1. [critical] a.ts:1 — data loss",
    }),
  );
  await drainReturns(rt);
  expect(pings()).toHaveLength(1);
  const p = pings()[0];
  expect(p?.text).toContain("— BLOCKED. 1. [critical] a.ts:1 — data loss");
  expect(p?.sender.kind === "agent" && p.sender.ping?.endsWith(":urgent")).toBe(true);
  await rt.store.run(SEC, () =>
    returnFor(rt, SEC, { kind: "result", task: r3, text: "VERDICT: info\nNote." }),
  );
  await drainReturns(rt);
  expect(pings()).toHaveLength(1);
  expect(pings()[0]?.text).toContain("BLOCKED");
  expect(comments).toHaveLength(3);
});

test("AGT-333 dedup in a worker's inbox: an urgent line is never replaced by a note", async () => {
  const { rt } = await world("sent");
  const w = worker(rt, DEV, "t_dev1");
  const x = await cardAsk(rt, w);
  const r1 = worker(rt, SEC, "t_s1", { exchange: x, state: "done" });
  const r2 = worker(rt, SEC, "t_s2", { exchange: x, state: "done" });
  const r3 = worker(rt, SEC, "t_s3", { exchange: x, state: "done" });
  await rt.store.run(SEC, () => returnFor(rt, SEC, { kind: "result", task: r1, text: "Fine." }));
  await rt.store.run(SEC, () =>
    returnFor(rt, SEC, {
      kind: "result",
      task: r2,
      text: "VERDICT: changes\n1. [high] b.ts:2 — x",
    }),
  );
  await rt.store.run(SEC, () =>
    returnFor(rt, SEC, { kind: "result", task: r3, text: "Fine again." }),
  );
  await drainReturns(rt);
  expect(w.inbox).toHaveLength(1);
  expect(w.inbox?.[0]?.key.endsWith(":urgent")).toBe(true);
  expect(w.inbox?.[0]?.text).toContain("— CHANGES. 1. [high] b.ts:2 — x");
});

test("AGT-333 the worker brief: the final text starts with the VERDICT line", async () => {
  const { WORKER_RULES } = await import("./seed.ts");
  expect(WORKER_RULES.replace(/\s+/g, " ")).toContain(
    "Your final text starts with the VERDICT line even when you already posted a comment yourself.",
  );
});

test("repeat reviews use the request of each revision, including held work and replay", async () => {
  for (const overlap of [false, true]) {
    const rows: EventRowLike[] = [];
    let busy = false;
    let loseSendReply = false;
    let input: unknown[] = [];
    const fixture = await world("sent", {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: busy ? "active" : "idle",
        projectId: "proj_personal",
        environmentId: null,
      }),
      events: {
        list: async ({ afterSeq }: { afterSeq?: string }) =>
          rows.filter((row) => row.seq > Number(afterSeq ?? 0)),
      },
      send: async (request: { input: unknown[] }) => {
        input = request.input;
        if (loseSendReply) throw new Error("Send response lost");
        return { delivery: "sent", messageSequence: 10 };
      },
    });
    let { rt } = fixture;
    const restart = async () => {
      const restored = new Store(rt.store.root);
      await restored.loadAll();
      const roles = new Roles();
      for (const slug of restored.slugs()) {
        const { agent, tasks } = restored.require(slug);
        roles.addAgent(agent, tasks.tasks);
      }
      rt = new Runtime(rt.bb, restored, roles, rt.settings);
      fixture.installDesk(rt);
    };
    const card = "AGT-330";
    const requests = () => rt.store.require(DEV).exchanges.items;
    const request = async (label: string, key = card) => {
      await userTurn(rt.store, DEV, `Review this fixture: ${label}`);
      expect(
        await ask(rt, DEV, { agent: SEC, request: `Review ${label}`, card: key }),
      ).toMatchObject({ state: "sent" });
      rt.store.require(SEC).agent.frontDesk.turnEntryId = users(rt, SEC).at(-1)?.id ?? null;
      return requests().at(-1)?.id as string;
    };
    const thread = "thr_card_repeat";
    const appendTurn = (id: string, answer: string, from: unknown[] = []) => {
      const scope = { kind: "turn", turnId: id } as const;
      const add = (type: string, data: unknown) =>
        rows.push({ type, data, scope, seq: rows.length + 1 });
      if (from.length) add("client/turn/requested", { originPluginId: "agents", input: from });
      add("turn/started", {});
      add("item/completed", { item: { type: "agentMessage", text: answer } });
      add("turn/completed", { status: "completed" });
    };
    const receipt = async () => {
      await rt.store.run(SEC, () =>
        returnFor(rt, SEC, { kind: "answer", text: "Taken.", turnId: "desk" }),
      );
      await drainReturns(rt);
    };
    const first = await request("first");
    rt.settings = { ...rt.settings, maxWorkers: 0 };
    const started = await startTask(rt, SEC, {
      title: "Review fixture",
      brief: "Review the first version.",
      kind: "text",
      where: { mode: "scratch" },
      matter: "Repeat fixture",
      authorised: ["Fixture scope for R1"],
    });
    const ref = started.ref;
    const current = () => rt.store.task(SEC, ref) as Task;
    const readRequest = (id: string) => requests().find((item) => item.id === id);
    // Initial spawn is simulated by BB's attached thread. Its request binding came from startTask.
    current().threadId = thread;
    current().state = "running";
    rt.roles.set(thread, { slug: SEC, role: "worker", ref });
    rt.settings = { ...rt.settings, maxWorkers: 1 };
    await rt.store.saveTasks(SEC);
    expect(current().exchange?.id).toBe(first);
    await receipt();
    expect(readRequest(first)?.state).toBe("accepted");

    const finishFirst = async () => {
      busy = false;
      appendTurn("review-1", "STATUS: done\nVERDICT: ok\nFirst full result.");
      await rt.store.run(SEC, () => rt.processThread(SEC, thread));
      await drainReturns(rt);
      expect(readRequest(first)).toMatchObject({ state: "resolved", results: 1 });
    };
    if (!overlap) await finishFirst();
    busy = overlap;
    const second = await request("second");
    expect(second).not.toBe(first);
    if (overlap) {
      // A held request survives a process restart and a lost worker-send response.
      loseSendReply = true;
      const used = await startTask(rt, SEC, {
        title: "Review fixture",
        brief: "Review the second version.",
        kind: "text",
        where: { mode: "scratch" },
        matter: "Repeat fixture",
      });
      expect(used.ref).toBe(ref);
      expect(current()).toMatchObject({
        revision: 1,
        exchange: { id: first },
        authorised: ["Fixture scope for R1"],
      });
      await receipt();
      expect(readRequest(second)?.state).toBe("accepted");
      await restart();
      await finishFirst();
      expect(current().pendingTell?.instruction?.review?.id).toBe(second);
      expect(current().pendingTell?.submitted).toBeDefined();
      await restart();
      loseSendReply = false;
    } else {
      await tellTask(rt, SEC, { ref, message: "Review the second version.", mode: "queue" });
      await receipt();
      expect(readRequest(second)?.state).toBe("accepted");
      expect(current()).toMatchObject({ revision: 2, exchange: { id: second }, authorised: [] });
      await tellTask(rt, SEC, { ref, message: "Review the second version.", mode: "queue" });
      expect(current().revision).toBe(2);
    }
    appendTurn("late-old-worker-turn", "STATUS: done\nVERDICT: changes\nUnbound stale result.");
    appendTurn("review-2", "STATUS: done\nVERDICT: ok\nSecond full result.", input);
    await rt.store.run(SEC, () => rt.processThread(SEC, thread));
    expect(current()).toMatchObject({
      ref,
      threadId: thread,
      revision: 2,
      exchange: { id: second },
      authorised: [],
    });
    expect(current().result?.text).toContain("Second full result.");
    const outbox = rt.store.require(SEC).exchanges.outbox ?? [];
    expect(outbox.some((r) => r.key === `${second}:result:${ref}:2`)).toBe(true);
    await restart();

    // Simulate a process dying after the card accepts the comment, before its local marker is written.
    setCardIo({
      ...io,
      comments: async (key) =>
        comments.flatMap((c, i) =>
          c.key === key
            ? [
                {
                  id: `comment-${i + 1}`,
                  kind: "agent",
                  authorName: c.author,
                  threadId: null,
                  createdAt: new Date().toISOString(),
                  body: c.body,
                },
              ]
            : [],
        ),
    });
    const store = rt.store;
    const save = store.saveExchanges.bind(store);
    const broken = spyOn(store, "saveExchanges").mockImplementation(async (slug) => {
      if (
        slug === DEV &&
        readRequest(second)?.delivered?.some((key) =>
          key.startsWith(`${second}:result:${ref}:2#card:`),
        )
      )
        throw new Error("Simulated restart before saving the card marker");
      await save(slug);
    });
    await drainReturns(rt);
    broken.mockRestore();
    await restart();
    await drainReturns(rt);
    await rt.store.run(SEC, () => rt.processThread(SEC, thread));
    await drainReturns(rt);
    for (const [exchange, rev, text] of [
      [first, 1, "First"],
      [second, 2, "Second"],
    ] as const) {
      expect(readRequest(exchange)).toMatchObject({ state: "resolved", results: 1 });
      const key = `${exchange}:result:${ref}:${rev}`;
      const delivered = readRequest(exchange)?.delivered?.filter(
        (item) => item === key || item.startsWith(`${key}#`),
      );
      expect(delivered?.filter((item) => !item.includes("#card:"))).toEqual([key]);
      const posted = comments.filter((c) => c.body.endsWith(`ref: ${exchange}/${ref}/${rev}`));
      expect(posted).toHaveLength(1);
      expect(posted[0]?.body).toContain(`${text} full result.`);
      expect(posted[0]?.body).not.toContain("Unbound stale result.");
    }
    await request("different card", "AGT-331");
    await expect(tellTask(rt, SEC, { ref, message: "Wrong card.", mode: "queue" })).rejects.toThrow(
      "different card",
    );
    expect(current().exchange?.id).toBe(second);
    await userTurn(rt.store, "s", "Another requester wants a different review of this card.");
    expect(
      await ask(rt, "s", { agent: SEC, request: "Another agent's review.", card }),
    ).toMatchObject({ state: "sent" });
    rt.store.require(SEC).agent.frontDesk.turnEntryId = users(rt, SEC).at(-1)?.id ?? null;
    await expect(
      tellTask(rt, SEC, { ref, message: "Other owner.", mode: "queue" }),
    ).rejects.toThrow("Another agent requested");
    expect(current().exchange?.id).toBe(second);
    comments.length = 0;
  }
});

test("queued review X2 does not drop finishing review X1 even when X2 already requested its turn (AGT-430)", async () => {
  const rows: EventRowLike[] = [];
  let sendCount = 0;
  let queuedMode = false;
  const capturedInputs: unknown[][] = [];
  const workerStatus: "idle" | "active" = "idle";
  const thread = "thr_card_queue_race";
  const fixture = await world("sent", {
    get: async ({ threadId }: { threadId: string }) => ({
      id: threadId,
      status: workerStatus,
      projectId: "proj_personal",
      environmentId: null,
    }),
    events: {
      list: async ({ afterSeq }: { afterSeq?: string }) =>
        rows.filter((row) => row.seq > Number(afterSeq ?? 0)),
    },
    send: async (request: { input: unknown[] }) => {
      sendCount += 1;
      capturedInputs.push(request.input);
      if (queuedMode && sendCount === 1) {
        return { delivery: "queued", queuedMessage: { id: "q_r2" } };
      }
      rows.push({
        seq: rows.length + 1,
        type: "client/turn/requested",
        scope: { kind: "turn", turnId: `r-${sendCount}` },
        data: { originPluginId: "agents", input: request.input },
      });
      return { delivery: "sent", messageSequence: rows.length };
    },
  });
  const { rt } = fixture;
  setCardIo(io);
  const requests = () => rt.store.require(DEV).exchanges.items;
  const askCard = async (label: string) => {
    await userTurn(rt.store, DEV, `Ask ${label}`);
    await ask(rt, DEV, { agent: SEC, request: `Review ${label}`, card: "AGT-330" });
    rt.store.require(SEC).agent.frontDesk.turnEntryId = users(rt, SEC).at(-1)?.id ?? null;
    return requests().at(-1)?.id as string;
  };
  const first = await askCard("first");
  const started = await startTask(rt, SEC, {
    title: "Race fixture",
    brief: "Review v1.",
    kind: "text",
    where: { mode: "scratch" },
    matter: "Race fixture",
  });
  const ref = started.ref;
  const current = () => rt.store.task(SEC, ref) as Task;
  const r1Input = [{ type: "text", text: "Review v1." }];
  current().threadId = thread;
  current().state = "done";
  rt.roles.set(thread, { slug: SEC, role: "worker", ref });
  rows.push({
    seq: rows.length + 1,
    type: "client/turn/requested",
    scope: { kind: "turn", turnId: "r-1" },
    data: { originPluginId: "agents", input: r1Input },
  });
  await rt.store.saveTasks(SEC);

  // Queue X2 while BB returns { delivery: "queued" }, leaving pendingTell.submitted.
  queuedMode = true;
  const second = await askCard("second");
  await tellTask(rt, SEC, { ref, message: "Review v2.", mode: "queue" });
  expect(current().pendingTell?.submitted).toBeDefined();

  // R1 finishes AND X2 has already dequeued (client/turn/requested for r-2 is in events) before processThread runs!
  for (const row of [
    {
      type: "turn/started",
      scope: { kind: "turn" as const, turnId: "r-1" },
      data: {},
    },
    {
      type: "item/completed",
      scope: { kind: "turn" as const, turnId: "r-1" },
      data: {
        item: { type: "agentMessage", text: "STATUS: done\nVERDICT: ok\nFirst race result." },
      },
    },
    {
      type: "turn/completed",
      scope: { kind: "turn" as const, turnId: "r-1" },
      data: { status: "completed" },
    },
    {
      type: "client/turn/requested",
      scope: { kind: "turn" as const, turnId: "r-2" },
      data: { originPluginId: "agents", input: capturedInputs[0] ?? [] },
    },
  ])
    rows.push({ ...row, seq: rows.length + 1 });
  rt.onThreadActive({ id: thread } as never);
  await rt.store.run(SEC, async () => {});
  await drainReturns(rt);
  expect(requests().find((x) => x.id === first)).toMatchObject({ state: "resolved", results: 1 });
  expect(comments.find((c) => c.body.includes("First race result."))).toBeDefined();
  expect(current().exchange?.id).toBe(second);
  expect(current().reviewInput).toBeDefined();

  // Finish X2 as well.
  for (const row of [
    {
      type: "turn/started",
      scope: { kind: "turn" as const, turnId: "r-2" },
      data: {},
    },
    {
      type: "item/completed",
      scope: { kind: "turn" as const, turnId: "r-2" },
      data: {
        item: { type: "agentMessage", text: "STATUS: done\nVERDICT: ok\nSecond race result." },
      },
    },
    {
      type: "turn/completed",
      scope: { kind: "turn" as const, turnId: "r-2" },
      data: { status: "completed" },
    },
  ])
    rows.push({ ...row, seq: rows.length + 1 });
  await rt.store.run(SEC, () => rt.processThread(SEC, thread));
  await drainReturns(rt);
  expect(requests().find((x) => x.id === second)).toMatchObject({ state: "resolved", results: 1 });
  expect(comments.find((c) => c.body.includes("Second race result."))).toBeDefined();
});

test("non-card matterUse ask on a finished card task replaces task.exchange instead of posting to old card (AGT-430)", async () => {
  const { rt } = await world("sent");
  await rt.store.create(newAgentJson({ slug: "other", name: "Other" }), "Rules.");
  setCardIo(io);
  await userTurn(rt.store, DEV, "Card request");
  await ask(rt, DEV, { agent: SEC, request: "Check AGT-330", card: "AGT-330" });
  rt.store.require(SEC).agent.frontDesk.turnEntryId = users(rt, SEC).at(-1)?.id ?? null;
  const started = await startTask(rt, SEC, {
    title: "Mixed fixture",
    brief: "Initial card.",
    kind: "text",
    where: { mode: "scratch" },
    matter: "Mixed fixture",
  });
  const task = rt.store.task(SEC, started.ref) as Task;
  task.state = "done";
  task.threadId = "thr_mixed";
  task.finishedAt = new Date().toISOString();

  await userTurn(rt.store, "other", "Direct non-card ask");
  await ask(rt, "other", { agent: SEC, request: "Check non-card followup" });
  const otherAskId = rt.store.require("other").exchanges.items.at(-1)?.id;
  rt.store.require(SEC).agent.frontDesk.turnEntryId = users(rt, SEC).at(-1)?.id ?? null;
  await startTask(rt, SEC, {
    title: "Mixed fixture",
    brief: "Non-card followup.",
    kind: "text",
    where: { mode: "scratch" },
    matter: "Mixed fixture",
  });
  expect(task.exchange).toMatchObject({ asker: "other", id: otherAskId });
  expect(task.boardCard).toBeUndefined();
});
