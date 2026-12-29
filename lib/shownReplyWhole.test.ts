import { afterEach, expect, test } from "bun:test";
import { cardIo, setCardIo } from "./cardComment.ts";
import { ask, releaseAsks } from "./exchange.ts";
import { userTurn } from "./fakes.ts";
import { A, B, C, CARD, handoffWorld, receive, work } from "./handoffWorld.ts";
import { fence } from "./seed.ts";
import { Store } from "./store.ts";
import { startTask, tellTask } from "./tasks.ts";
import type { ExchangeItem, Task } from "./types.ts";
import { verifyWorkHandoffs } from "./workBrief.ts";

const original = cardIo();
afterEach(() => setCardIo(original));
type World = Awaited<ReturnType<typeof handoffWorld>>;
const request = "Check the second one.";
const words = "Keep both original files.";
const prior = (size: number) => `First line.\n${"p".repeat(size)}\nLast line.`;
function remote(w: World) {
  const plan = w.rt.planWhere.bind(w.rt);
  w.rt.planWhere = async (...args) => {
    const p = await plan(...args);
    if (typeof p === "string" || p.environment?.type !== "host")
      throw new Error("Expected a host plan");
    return { ...p, environment: { ...p.environment, hostId: "remote" } };
  };
}

async function start(w: World, slug: string, brief = "Check the inputs.", card?: string) {
  const { ref } = await startTask(w.rt, slug, { ...work, brief, card });
  return (w.store.task(slug, ref) as Task).brief;
}

async function pruned(size: number, edit: boolean) {
  const w = await handoffWorld();
  const shown = prior(size);
  await w.store.append(A, { kind: "agent", text: shown });
  await userTurn(w.store, A, words);
  await ask(w.rt, A, { agent: B, request });
  const e = receive(w);
  if (edit) {
    await w.store.patch(B, e.id, { held: true, delivery: "queued" });
    expect(await ask(w.rt, A, { agent: B, request: "Include the newer one." })).toMatchObject({
      state: "merged",
    });
  }
  w.store.require(A).exchanges.items = [];
  remote(w);
  const brief = await start(w, B);
  expect(brief).toContain(request);
  expect(brief).toContain(words);
  expect(brief).toContain(shown);
  if (edit) expect(brief).toContain("Include the newer one.");
  return brief;
}

async function dialogue(w: World, parts: string[]) {
  let last = "";
  for (const text of [...parts, words]) {
    const id = await userTurn(w.store, A, text);
    if (last) await w.store.patch(A, id, { replyEntry: last });
    last = id;
  }
}

test("[A] keep a 14000-character prior reply in a pruned request still permits remote work", async () => {
  for (const edit of [false, true])
    expect((await pruned(14000, edit)).length).toBeLessThanOrEqual(30000);
});

test("[A] red a pruned plain request has one previous reply even after a held addition", async () => {
  for (const edit of [false, true]) {
    const brief = await pruned(12500, edit);
    expect(brief.split("Last line.")).toHaveLength(2);
    expect(brief.split("Previous reply shown to the user")).toHaveLength(2);
  }
});

test("[A] red a complete previous reply that fits stays inline on the request, card and worker", async () => {
  for (const card of [undefined, CARD]) {
    const w = await handoffWorld();
    const shown = prior(6000);
    await w.store.append(A, { kind: "agent", text: shown });
    await userTurn(w.store, A, words);
    await ask(w.rt, A, { agent: B, request, card });
    const e = receive(w);
    const brief = await start(w, B);
    for (const text of [card ? (w.comments[0] as string) : e.text, brief]) {
      expect(text).toContain(shown);
      expect(text.split("Last line.")).toHaveLength(2);
    }
    if (card) expect(e.text).not.toContain(shown);
  }
});

test("[A] red overflow sends the entire reply once in a readable file without a repeated tail", async () => {
  const w = await handoffWorld();
  const shown = prior(32000);
  await w.store.append(A, { kind: "agent", text: shown });
  await userTurn(w.store, A, words);
  await ask(w.rt, A, { agent: B, request });
  const e = receive(w);
  const brief = await start(w, B);
  for (const text of [e.text, brief]) {
    expect(text).toContain(words);
    expect(text).toContain(request);
    expect(text).not.toContain("Last line.");
    expect(text).toContain("reply shown to the user");
    const path = text.match(/Full text \(\d+ characters\): ([^\n]+)/)?.[1];
    expect(await Bun.file(path as string).text()).toContain(shown);
  }
  await verifyWorkHandoffs(w.rt, B, brief, async () => w.rt.primaryHostId);
});

const items = (w: World) => w.store.require(A).exchanges.items;
const added = "Include the newer one.";
const result = "Found both versions.";
async function reopen(w: World) {
  await w.store.saveExchanges(A);
  const reopened = new Store(w.root);
  await reopened.loadAll();
  w.store.require(A).exchanges = reopened.require(A).exchanges;
}

async function afterWithAddition(beforeRelease: boolean, shown: string) {
  const w = await handoffWorld();
  await w.store.append(A, { kind: "agent", text: shown });
  await userTurn(w.store, A, words);
  await ask(w.rt, A, { agent: B, request: "Find the data." });
  const prerequisite = items(w)[0] as ExchangeItem;
  if (beforeRelease) w.rt.settings.agentAsksPerHour = 1;
  expect(await ask(w.rt, A, { agent: C, request, after: prerequisite.id })).toMatchObject({
    state: "deferred",
  });
  Object.assign(prerequisite, {
    state: "resolved",
    resolution: "answered",
    replies: [
      {
        key: "one",
        kind: "answer",
        title: null,
        from: B,
        text: result,
        at: new Date().toISOString(),
      },
    ],
  });
  await reopen(w);
  await releaseAsks(w.rt);
  if (beforeRelease) expect(w.store.view(C)).toHaveLength(0);
  else {
    const e = receive(w, C);
    expect(e.text).toContain(result);
    await w.store.patch(C, e.id, { held: true, delivery: "queued" });
    w.rt.settings.agentAsksPerHour = 1;
  }
  await reopen(w);
  expect(await ask(w.rt, A, { agent: C, request: added })).toMatchObject({ state: "merged" });
  await reopen(w);
  if (beforeRelease) {
    const until = items(w)[1]?.deferred?.until;
    if (!until) throw new Error("Missing volume wait");
    await releaseAsks(w.rt, until + 10);
  }
  expect(w.store.view(C).filter((e) => e.kind === "user")).toHaveLength(1);
  const e = receive(w, C);
  for (const part of [request, added, words, result]) expect(e.text.split(part)).toHaveLength(2);
  return { w, e };
}

test("[A] keep X3 a cap edit after release keeps the previous reply in the held request", async () => {
  const shown = prior(80);
  const { e } = await afterWithAddition(false, shown);
  expect(e.text.split(shown)).toHaveLength(2);
});

test("[A] keep X14 an edit between the result and cap release keeps the reply across reload", async () => {
  const shown = prior(80);
  const { e } = await afterWithAddition(true, shown);
  expect(e.text.split(shown)).toHaveLength(2);
});

test("[A] red a released prior reply in a file survives a held addition without a second tail", async () => {
  const shown = prior(29500);
  const { w, e } = await afterWithAddition(false, shown);
  expect(e.text).not.toContain("Last line.");
  const files = [...e.text.matchAll(/Full text \(\d+ characters\): ([^\n]+)/g)];
  expect(files).toHaveLength(1);
  expect(await Bun.file(files[0]?.[1] as string).text()).toContain(shown);
  items(w).length = 0;
  const brief = await start(w, C);
  const copies = await Promise.all(
    [...brief.matchAll(/Full text \(\d+ characters\): ([^\n]+)/g)].map((m) =>
      Bun.file(m[1] as string).text(),
    ),
  );
  expect([brief, ...copies].some((body) => body.includes(shown))).toBe(true);
});

test("[A] keep linked dialogue retains the six-message and 4000-character boundaries", async () => {
  const parts = Array.from({ length: 7 }, (_, i) => `linked item ${i}.`);
  for (const [chain, kept] of [
    [parts, parts.slice(1)],
    [
      ["earlier.", "x".repeat(3990), "0123456789"],
      ["x".repeat(3990), "0123456789"],
    ],
    [["x".repeat(4001)], []],
  ] as const) {
    const w = await handoffWorld();
    await dialogue(w, [...chain]);
    const brief = await start(w, A);
    for (const text of chain) expect(brief.includes(text)).toBe(kept.some((k) => k === text));
    if (kept.length)
      expect(brief).toContain(
        `Recent dialogue (reference):\n${kept.map((t) => fence(t, true)).join("\n\n")}`,
      );
    else expect(brief).not.toContain("Recent dialogue (reference):");
    expect(brief).not.toContain("Left out here:");
  }
});

test("[A] keep X7 a queued remote follow-up preserves both instructions with long linked history", async () => {
  const w = await handoffWorld();
  const linked = ["a".repeat(12000), "b".repeat(9000)];
  await dialogue(w, linked);
  remote(w);
  const { ref } = await startTask(w.rt, A, { ...work, brief: "Go on." });
  const t = w.store.task(A, ref) as Task;
  t.state = "queued";
  t.where = { mode: "edit", projectId: "proj_x" };
  const next = `NEW ${"c".repeat(9000)}`;
  await userTurn(w.store, A, next);
  await tellTask(w.rt, A, { ref, message: "Also this.", mode: "queue" });
  for (const part of [words, "Go on.", next, "Also this."]) expect(t.brief).toContain(part);
  for (const part of linked) expect(t.brief).not.toContain(part);
  expect(t.brief).not.toContain("Left out here:");
  expect(t).not.toHaveProperty("dialogueSpan");
});

test("[A] keep Z2 a desk example quoting the dialogue heading survives a queued follow-up verbatim", async () => {
  const w = await handoffWorld();
  const text = "a".repeat(7000);
  await dialogue(w, [text]);
  const note = `Work from this copy:\nRecent dialogue (reference):\n${fence(text, true)}\nThen report.`;
  const { ref } = await startTask(w.rt, A, { ...work, brief: note });
  const t = w.store.task(A, ref) as Task;
  t.state = "queued";
  t.where = { mode: "edit", projectId: "proj_x" };
  await userTurn(w.store, A, `NEW ${"c".repeat(16000)}`);
  await tellTask(w.rt, A, { ref, message: "Also this.", mode: "queue" });
  expect(t.brief).toContain(note);
  expect(t.brief.split(text)).toHaveLength(2);
});

test("[A] keep Z1 an oversized follow-up cannot erase the rebuilt matter's instruction", async () => {
  const { promoteToMatter } = await import("./matters.ts");
  const w = await handoffWorld();
  w.rt.planWhere = async () => ({
    projectId: "proj_x",
    environment: { type: "host", hostId: "remote", workspace: { type: "personal" } },
  });
  await dialogue(w, ["a".repeat(4500), "b".repeat(4500)]);
  const { ref } = await startTask(w.rt, A, { ...work, brief: "Go on." });
  const t = w.store.task(A, ref) as Task;
  t.where = { mode: "edit", projectId: "proj_x" };
  Object.assign(t, {
    state: "done",
    threadId: "thr_old",
    result: { status: "done", text: "Finished." },
  });
  promoteToMatter(t);
  Object.assign(w.rt.sdk.threads, {
    get: async () => {
      throw Object.assign(new Error("gone"), { status: 404 });
    },
  });
  w.store.require(A).agent.frontDesk.turnEntryId = "wake:t_aaaaaa:1";
  const instruction = `SECOND ${"s".repeat(7000)} Keep this private.`;
  expect(
    await startTask(w.rt, A, {
      ...work,
      where: t.where,
      matter: t.matter?.title,
      brief: instruction,
    }),
  ).toMatchObject({ ref, state: "queued" });
  expect(t.brief).toContain(instruction);
  const before = t.brief;
  await userTurn(w.store, A, `THIRD ${"t".repeat(22000)}`);
  await expect(tellTask(w.rt, A, { ref, message: "Also this.", mode: "queue" })).rejects.toThrow(
    "Cannot deliver earlier work",
  );
  expect(t.brief).toBe(before);
});
