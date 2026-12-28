// AGT-577 (D-144): between agents the asker's request is the assignment, and the
// user's words travel beside it as its source and approval. The user's own agent
// still gives its worker the user's words first.

import { afterEach, expect, test } from "bun:test";
import { assignmentBlock, handoffKind, ownHeading } from "./assignment.ts";
import { cardIo, setCardIo } from "./cardComment.ts";
import { userSourceOfTurn } from "./delegate.ts";
import { ask, drainReturns, returnFor, turnReadOutside } from "./exchange.ts";
import { userTurn } from "./fakes.ts";
import {
  ANSWER_FROM_FACTS,
  DESK_ONLY_HEADING,
  DESK_RULE,
  DESK_TEXT_HEADING,
  DESK_TEXT_PEER_HEADING,
  PASTED_RULE,
  USER_INSTRUCTION_HEADING,
  USER_REFERENCE_HEADING,
  USER_SOURCE_HEADING,
  USER_TAP_HEADING,
  USER_TAP_SPLIT_HEADING,
  WORDS_DECIDE,
  WORKER_PART_RULE,
} from "./handoffPhrases.ts";
import { A, B, C, CARD, handoffWorld, receive, work } from "./handoffWorld.ts";
import type { MetricEvent } from "./metrics.ts";
import { peerSummary } from "./peerLine.ts";
import { fence, WORKER_RULES } from "./seed.ts";
import { startTask, tellTask } from "./tasks.ts";
import type { Task, UserEntry } from "./types.ts";
import { rootMetric } from "./userRoot.ts";
import { boundWorkerBrief, verifyWorkHandoffs } from "./workBrief.ts";

const originalIo = cardIo();
afterEach(() => setCardIo(originalIo));

const plain = (text: string) =>
  text.replace(/work-[\w-]+/g, "work-X").replace(/\(\d{4}-\d\d-\d\d \d\d:\d\d UTC\)/g, "(TIME)");
/** The brief up to its technical footer. */
const top = (text: string) => plain(text).split("\n---\n")[0];

test("the user's own agent gives its worker the user's words, then the desk's text, in the input and on the card (D-106)", async () => {
  const { rt, store, comments } = await handoffWorld();
  await store.append(A, { kind: "agent", text: "Earlier table" });
  const words = "  Do items 2 and 3.\n> as before ";
  await userTurn(store, A, words);
  const { ref } = await startTask(rt, A, { ...work, brief: " Take item 2.\n" });
  expect(top(store.task(A, ref)?.brief ?? "")).toMatchInlineSnapshot(`
    "The user's message, word for word
    \`\`\`
      Do items 2 and 3.
    > as before 
    \`\`\`

    From your front desk to this work: which part of that message is yours, and where
    \`\`\`
     Take item 2.

    \`\`\`

    Previous reply shown to the user (reference), word for word — «SANDBOX A»'s last message shown before it; the user did not mark a reply (TIME):
    \`\`\`
    Earlier table
    \`\`\`
    "
  `);
  const shown = `Previous reply shown to the user (reference), word for word — «SANDBOX A»'s last message shown before it; the user did not mark a reply (TIME):\n${fence("Earlier table")}`;
  const behalf = "On whose behalf: the user, through the agent «SANDBOX A».";
  const card = (n: number) =>
    `Card EX-1, comment comment-${n} (REQUEST) by «SANDBOX A»: bb tasks show EX-1`;
  const split = `${USER_INSTRUCTION_HEADING}\n${fence(words, true)}\n\n${DESK_TEXT_HEADING}\n${fence("Item 3.")}`;
  const whole = `${USER_INSTRUCTION_HEADING}\n${fence(words, true)}`;
  for (const [i, [desk, blocks]] of [
    ["Item 3.", split],
    ["", whole],
  ].entries() as IterableIterator<[number, [string, string]]>) {
    const carded = await startTask(rt, A, {
      ...work,
      title: `Carded ${i}`,
      brief: desk,
      card: CARD,
    });
    const task = store.task(A, carded.ref) as Task;
    expect(top(task.brief)).toBe(`${blocks}\n\n${card(2 * i + 1)}\n`);
    task.state = "queued";
    await tellTask(rt, A, { ref: carded.ref, message: desk, mode: "queue" });
    expect(task.lastInstruction).toBe(`${blocks}\n\n${card(2 * i + 2)}`);
    for (const c of comments.slice(-2))
      expect(plain(c)).toBe(`REQUEST\n${blocks}\n\n${shown}\n\n${behalf}`);
  }
  // Words a tap brought approve nothing, also with a text of the desk below them.
  const tap = { userSource: { text: words, ts: "" }, reference: "The user chose this work." };
  expect(ownHeading(tap, "")).toBe(USER_TAP_HEADING);
  expect(ownHeading(tap, "Item 3.")).toBe(USER_TAP_SPLIT_HEADING);
  // No assignment stands above them.
  expect(USER_TAP_SPLIT_HEADING).not.toMatch(/assignment/i);
  // No message of the user: the desk's text is the instruction, with its origin, on a card too.
  store.require(A).agent.frontDesk.turnEntryId = "wake:t_x:1";
  const bare = await startTask(rt, A, { ...work, title: "Bare", brief: "Check it.", card: CARD });
  expect(store.task(A, bare.ref)?.brief).toStartWith(
    `${DESK_ONLY_HEADING}\n${fence("Check it.")}\n\nOn whose behalf: the agent «SANDBOX A»`,
  );
});

const WORDS = "Do items 2 and 3, nothing public.";
const asked = (request: string, words = true) => assignmentBlock("SANDBOX A", request, words);
const said = (words = WORDS) => `${USER_SOURCE_HEADING}\n${fence(words, true)}`;
type World = Awaited<ReturnType<typeof handoffWorld>>;

/** A finished work of A, started in its running turn. */
async function finished({ rt, store }: World, text: string): Promise<Task> {
  const { ref } = await startTask(rt, A, { ...work, title: "Price check" });
  const task = store.task(A, ref) as Task;
  Object.assign(task, {
    state: "done",
    finishedAt: new Date().toISOString(),
    result: { text: text.slice(0, 500), fullText: text },
  });
  return task;
}

const fileIn = async (text: string) => {
  const path = text.match(/Full text \(\d+ characters\): ([^\n]+)/)?.[1];
  return path ? Bun.file(path).text() : "";
};

test("a passed result brings the turn's words for meaning only; a hand-off brings its own work's", async () => {
  const w = await handoffWorld();
  const { rt, store } = w;
  const first = await userTurn(store, A, WORDS);
  const done = await finished(w, "Item 2 costs 40.");
  await ask(rt, A, { agent: B, request: "Take item 2.", about: done.ref });
  const incoming = receive(w);
  expect(incoming.sender).not.toHaveProperty("userSource");
  expect(userSourceOfTurn(rt, B)).toBeNull();
  const { ref } = await startTask(rt, B, work);
  expect(store.task(B, ref)?.brief).toContain(`${USER_REFERENCE_HEADING}\n${fence(WORDS)}`);
  // Another message of the user runs when the hand-off goes out.
  expect(done.turn).toBe(first);
  await userTurn(store, A, "Something else entirely.");
  await ask(rt, A, { agent: C, request: "Here it is.", about: done.ref }, { handoff: done });
  const handed = receive(w, C);
  expect(handed.text).toContain(WORDS);
  expect(handed.text).not.toContain("Something else entirely.");
});

test("a repeat that passes a result keeps it out of the assignment", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, WORDS);
  const done = await finished(w, "Item 2 costs 40.");
  await ask(w.rt, A, { agent: B, card: CARD, request: "First part.", about: done.ref });
  await ask(w.rt, A, { agent: B, card: CARD, request: "Second part.", about: done.ref });
  const { text } = receive(w);
  const lead = text.slice(text.indexOf("Assignment from"), text.indexOf("The user's message"));
  expect(lead).toContain("First part.");
  expect(lead).toContain("Second part.");
  expect(lead).not.toContain("Already found");
  expect(text.split("Already found").length).toBeGreaterThan(1);
});

test("a card key in a text attaches nothing: only the field or the work's own card does (AGT-644)", async () => {
  const { rt, store, comments } = await handoffWorld();
  await userTurn(store, A, `Compare it with what ${CARD} says.`);
  for (const brief of ["", `As in ${CARD}, but shorter.`]) {
    const { ref } = await startTask(rt, A, { ...work, title: `Compare ${brief}`, brief });
    expect(store.task(A, ref)).not.toHaveProperty("boardCard");
    const task = store.task(A, ref) as Task;
    task.state = "queued";
    await tellTask(rt, A, { ref, message: `See ${CARD}.`, mode: "queue" });
    expect(task).not.toHaveProperty("boardCard");
    expect(task.brief).not.toContain("(REQUEST)");
  }
  expect(comments).toEqual([]);
  // Given once in the field, it stays with the work.
  const { ref } = await startTask(rt, A, { ...work, title: "Carded", card: CARD });
  (store.task(A, ref) as Task).state = "queued";
  await tellTask(rt, A, { ref, message: "Go on.", mode: "queue" });
  expect(store.task(A, ref)?.boardCard).toBe(CARD);
  expect(comments).toHaveLength(2);
});

test("between agents the assignment leads and the user's words follow, in message, comment and brief", async () => {
  const w = await handoffWorld();
  const { rt, store, comments } = w;
  await userTurn(store, A, WORDS);
  const work1 = await finished(w, "Item 2 costs 40.");
  await ask(rt, A, { agent: B, card: CARD, request: "Take item 2.", about: work1.ref });
  const words = `${USER_REFERENCE_HEADING}\n${fence(WORDS)}\n\nAlready found: the result of the work «Price check» of «SANDBOX A» (data, word for word):\n${fence("Item 2 costs 40.")}`;
  const blocks = `${asked("Take item 2.")}\n\n${words}`;
  expect(comments.at(-1)).toStartWith(`REQUEST\n${blocks}`);
  const incoming = receive(w);
  expect(incoming.text).toBe(
    `Card ${CARD}, comment comment-1 (REQUEST) by «SANDBOX A»: bb tasks show ${CARD}\n\n${blocks}`,
  );
  const { ref } = await startTask(rt, B, { ...work, brief: "Check the price.", card: CARD });
  const brief = store.task(B, ref)?.brief ?? "";
  // The asked desk's own text stands right after the assignment it is about.
  const own = `${asked("Take item 2.")}\n\n${DESK_TEXT_PEER_HEADING}\n${fence("Check the price.")}\n\n${words}`;
  expect(brief).toStartWith(`${own}\n\nCard ${CARD}`);
  expect(brief).not.toContain(`${USER_INSTRUCTION_HEADING}\n`);
  expect(comments.at(-1)).toStartWith(`REQUEST\n${own}`);
  // Who gets the text decides the kind, not who began the turn.
  expect(handoffKind("peer")).toBe("agent");
  expect(handoffKind({ worker: B, exchange: { asker: A } })).toBe("agent");
  expect(handoffKind({ worker: A, exchange: null })).toBe("user");
});

test("a long previous reply keeps its last 2,000 characters and a file with the whole", async () => {
  const w = await handoffWorld();
  const shown = `START ${"a b ".repeat(5_000)}Which one: X or Y?`;
  await w.store.append(A, { kind: "agent", text: shown });
  await userTurn(w.store, A, WORDS);
  await ask(w.rt, A, { agent: B, card: CARD, request: "Take item 2." });
  receive(w);
  const { ref } = await startTask(w.rt, B, work);
  for (const text of [w.comments[0] ?? "", w.store.task(B, ref)?.brief ?? ""]) {
    expect(text).toContain(`the beginning is left out.`);
    expect(text).toContain(fence(shown.slice(-2_000), true));
    expect(text).not.toContain(shown.slice(-2_001));
    expect(await fileIn(text)).toBe(shown);
  }
});

test("the assignment and a found result are never cut: too long for one text, they stand whole in a file", async () => {
  const w = await handoffWorld();
  await userTurn(w.store, A, WORDS);
  const found = `FIRST ${"r".repeat(40_000)} LAST`;
  const done = await finished(w, found);
  const request = `Take item 2. ${"q".repeat(9_000)} END`;
  await ask(w.rt, A, { agent: B, request, about: done.ref });
  const { text } = receive(w);
  expect(text).toContain(asked(request));
  expect(text).toContain(`${USER_REFERENCE_HEADING}\n${fence(WORDS)}`);
  expect(await fileIn(text)).toContain(found);
  const { ref } = await startTask(w.rt, B, work);
  const brief = w.store.task(B, ref)?.brief ?? "";
  expect(brief).toStartWith(`${asked(request)}\n\n${USER_REFERENCE_HEADING}`);
  expect(brief).toContain("Read the result already found in this private file before working.");
  expect(await fileIn(brief)).toContain(found);
  await verifyWorkHandoffs(w.rt, B, brief, async () => w.rt.primaryHostId);
});

test("a request with no words of the user says so and carries none", async () => {
  const w = await handoffWorld();
  const id = await userTurn(w.store, A, "Text from a command.");
  await w.store.patch(A, id, { sender: { kind: "cli" } });
  await ask(w.rt, A, { agent: B, card: CARD, request: "Take item 2." });
  const none = asked("Take item 2.", false);
  expect(none).toContain("(your part of the work), not the user's words:");
  const { text } = receive(w);
  const { ref } = await startTask(w.rt, B, work);
  for (const t of [text, w.comments[0], w.store.task(B, ref)?.brief]) {
    expect(t).toContain(none);
    expect(t).not.toContain("The user's message, word for word");
  }
});

test("a result found for the same message is named once before a request leaves it out", async () => {
  const w = await handoffWorld();
  const { rt, store } = w;
  await userTurn(store, A, WORDS);
  const done = await finished(w, "Item 2 costs 40.");
  const items = store.require(A).exchanges.items;
  const send = (agent: string, about?: string) =>
    ask(rt, A, { agent, request: "Take item 2.", ...(about ? { about } : {}) });
  for (const [agent, about] of [
    [B, done.ref],
    [C, undefined],
  ] as const) {
    const before = items.length;
    expect(await send(agent)).toEqual({
      refused: `Your work «Price check» for this message has a result. Pass about: "${done.ref}" to send it along, or repeat the call as it is to send without it.`,
    });
    expect(items).toHaveLength(before);
    expect(await send(agent, about)).toMatchObject({ state: "sent" });
    expect(items).toHaveLength(before + 1);
    expect(receive(w, agent).text.includes("Item 2 costs 40.")).toBe(!!about);
  }
  // A wake carries its own result: no word about the other one.
  const more = await finished(w, "Item 3 costs 50.");
  store.require(A).agent.frontDesk.turnEntryId = `wake:${more.ref}:1`;
  expect(await send(B)).not.toHaveProperty("refused");
  // Another message of the user: nothing found for it, nothing to say.
  await userTurn(store, A, "And item 4.");
  expect(await send(B)).not.toHaveProperty("refused");
});

test("one message of the user is the root of every request and work it leads to", async () => {
  const w = await handoffWorld();
  const { rt, store } = w;
  const events: MetricEvent[] = [];
  rt.metric = (_slug, e) => void events.push(e);
  const id = await userTurn(store, A, WORDS);
  const root = { agent: A, entryId: id };
  const own = await finished(w, "Item 2 costs 40.");
  expect(own.userRoot).toEqual(root);
  store.require(A).agent.frontDesk.turnEntryId = `wake:${own.ref}:1`;
  await ask(rt, A, { agent: B, request: "Take item 2.", about: own.ref });
  expect(store.require(A).exchanges.items[0]?.userRoot).toEqual(root);
  receive(w);
  const { ref } = await startTask(rt, B, work);
  expect(store.task(B, ref)?.userRoot).toEqual(root);
  expect(events).toContainEqual(expect.objectContaining({ ev: "open", root: rootMetric(root) }));
  expect(JSON.stringify(events)).not.toMatch(/item 2|sandbox/i);
  // Nothing to inherit: the request is its own root, the work has none.
  const cli = await userTurn(store, C, "From a command.");
  await store.patch(C, cli, { sender: { kind: "cli" } });
  await ask(rt, C, { agent: B, request: "Look." });
  const item = store.require(C).exchanges.items[0];
  expect(item?.userRoot).toEqual({ agent: C, entryId: item?.id as string });
  const bare = await startTask(rt, C, { ...work, brief: "Look." });
  expect(store.task(C, bare.ref)?.userRoot).toBeUndefined();
});

test("the shared sentences read the same in the skill, the worker's rules and the sender line", async () => {
  const skill = await Bun.file(`${import.meta.dir}/../skills/agent-teamwork/SKILL.md`).text();
  expect(skill).toContain(ANSWER_FROM_FACTS);
  expect(skill).toContain(WORDS_DECIDE);
  for (const rule of [WORDS_DECIDE, WORKER_PART_RULE, PASTED_RULE])
    expect(WORKER_RULES).toContain(rule);
  // Reference-only words approve nothing, so no rule calls every user block an approval.
  const teamwork = await Bun.file(`${import.meta.dir}/../skills/agent-teamwork/SKILL.md`).text();
  for (const text of [WORKER_RULES, teamwork])
    expect(text).not.toMatch(/(?:is its|are its) source and approval/);
  const dispatch = await Bun.file(`${import.meta.dir}/../skills/agent-dispatch/SKILL.md`).text();
  expect(dispatch).toContain(DESK_RULE);
  const w = await handoffWorld();
  await userTurn(w.store, A, WORDS);
  await ask(w.rt, A, { agent: B, request: "Take item 2." });
  const { text, sender } = receive(w);
  const input = JSON.stringify(
    (w.rt as unknown as { buildInput: (slug: string, opts: object) => unknown }).buildInput(B, {
      text,
      attachments: [],
      sender,
    }),
  );
  expect(input).toContain(ANSWER_FROM_FACTS);
  expect(input.split(WORDS_DECIDE).length).toBeGreaterThan(2);
  expect(peerSummary(text)).toStartWith("Take item 2.");
});

test("a worker that cannot read this machine's files is sent to the card for what does not fit", async () => {
  const w = await handoffWorld();
  const parts = {
    lead: asked("Take item 2."),
    primary: said(),
    heading: USER_SOURCE_HEADING,
    original: WORDS,
    found: "r".repeat(40_000),
    aside: "Previous reply",
    context: "",
    technical: "footer",
  };
  const far = (onCard: boolean) =>
    boundWorkerBrief(w.rt, B, "t_far", { ...parts, onCard }, "another host");
  const out = await far(true);
  expect(out).toMatchObject({ lead: parts.lead, primary: parts.primary, found: "" });
  expect(out.context).toContain("stands whole in the REQUEST comments of the card");
  await expect(far(false)).rejects.toThrow("cannot read the private handoff file");
});

type Item = { type: string; text?: string; visibility?: string };

/** What the running and the new worker get from one message: own agent or asked agent, with a card or not. */
async function split(
  over: { words?: string; reply?: string; desk?: string; title?: string; earlier?: string },
  at: { peer: boolean; card: boolean },
) {
  const w = await handoffWorld();
  const { rt, store, comments } = w;
  const slug = at.peer ? B : A;
  const inputs: Item[][] = [];
  const idle = async ({ threadId }: { threadId: string }) => ({
    id: threadId,
    providerId: "claude-code",
    status: threadId === "thr_old" && running?.state === "running" ? "active" : "idle",
  });
  let running: Task | undefined;
  Object.assign(rt.sdk.threads, {
    get: idle,
    list: async () => [],
    interactions: { list: async () => [] },
    queuedMessages: { list: async () => [] },
    send: async (a: { input: Item[] }) => {
      inputs.push(a.input);
      return { delivery: "sent", messageSequence: 1 };
    },
    spawn: async (a: { input: Item[] }) => {
      inputs.push(a.input);
      return { id: "thr_new", environmentId: null };
    },
  });
  await store.append(A, { kind: "agent", text: over.reply ?? "The table is ready." });
  const words = over.words ?? "Finish the comparison, then make a picture of it.";
  await userTurn(store, A, words);
  const card = at.card ? { card: CARD } : {};
  if (at.peer) {
    await ask(rt, A, { agent: B, request: "Do both parts.", ...card });
    receive(w);
  }
  const desk = over.desk ?? "Only the comparison; other work after you draws the picture.";
  const next = "Only the picture, from the finished comparison.";
  // The running work, as an earlier build may have stored it.
  const first = await startTask(rt, slug, { ...work, title: "Old", brief: "Compare." });
  running = store.task(slug, first.ref) as Task;
  Object.assign(running, {
    title: over.title ?? "Comparison",
    brief: over.earlier ?? "Compare.",
    threadId: "thr_old",
    state: "running",
  });
  inputs.length = 0;
  comments.length = 0;
  await tellTask(rt, slug, { ref: first.ref, message: desk, mode: "steer", ...card });
  const second = await startTask(rt, slug, {
    ...work,
    title: "Picture",
    brief: next,
    after: first.ref,
    ...card,
  });
  const waiting = store.task(slug, second.ref) as Task;
  const brief = waiting.brief;
  return { rt, slug, words, desk, next, inputs, comments, running, waiting, brief };
}
const PLACES = [
  { peer: false, card: false },
  { peer: false, card: true },
  { peer: true, card: false },
  { peer: true, card: true },
];

test("one message split between a running work and one after it: each input holds the words once and its own part", async () => {
  for (const at of PLACES) {
    const s = await split({}, at);
    const pair = (desk: string) =>
      at.peer
        ? `${asked("Do both parts.")}\n\n${DESK_TEXT_PEER_HEADING}\n${fence(desk)}\n\n${USER_SOURCE_HEADING}\n${fence(s.words)}`
        : `${USER_INSTRUCTION_HEADING}\n${fence(s.words)}\n\n${DESK_TEXT_HEADING}\n${fence(desk)}`;
    expect(s.inputs).toHaveLength(1);
    const [told, visible, key] = s.inputs[0] as Item[];
    expect(told?.visibility).toBe("agent-only");
    expect(key?.visibility).toBe("agent-only");
    expect(visible).toEqual({
      type: "text",
      text: at.peer ? `SANDBOX A: ${s.desk}\n\n${s.words}` : s.words,
      mentions: [],
    } as Item);
    expect(told?.text).toStartWith(`${pair(s.desk)}\n\n`);
    expect(s.brief).toContain(`${pair(s.next)}\n\n`);
    for (const [text, other] of [
      [told?.text ?? "", s.next],
      [s.brief, s.desk],
    ] as const) {
      expect(text.split(s.words)).toHaveLength(2);
      expect(text).not.toContain(other);
    }
    expect(s.comments).toHaveLength(at.card ? 2 : 0);
    s.comments.forEach((c, i) => {
      expect(c).toStartWith(`REQUEST\n${pair(i ? s.next : s.desk)}\n\n`);
    });
    // The first work ends; its result starts the second one, whose real input is the proof.
    const drain = s.rt.drain.bind(s.rt);
    const outcomes = s.rt as unknown as {
      onWorkerOutcome: (slug: string, t: Task, o: object) => Promise<void>;
    };
    s.rt.settings.maxWorkers = 3;
    await drain(s.slug);
    expect(s.inputs).toHaveLength(1);
    await outcomes.onWorkerOutcome(s.slug, s.running, {
      turnId: "u1",
      status: "completed",
      text: "STATUS: done\nItem 2 is cheaper.",
      error: null,
      seq: 9,
    });
    await drain(s.slug);
    expect(s.running.state).toBe("done");
    expect(s.inputs).toHaveLength(2);
    const [begun, shownWords] = s.inputs[1] as Item[];
    const text = begun?.text ?? "";
    expect(begun?.visibility).toBe("agent-only");
    expect(shownWords?.text).toContain(s.words);
    expect(text).toContain(`${pair(s.next)}\n\n`);
    expect(text.split(s.words)).toHaveLength(2);
    expect(text).not.toContain(s.desk);
    const result = text.indexOf("Result of «Comparison» (data");
    expect(result).toBeGreaterThan(text.indexOf(pair(s.next)));
    expect(text.slice(result)).toContain("Item 2 is cheaper.");
  }
});

test("no word in any text of a hand-off changes its blocks, headings or fields (D-254)", async () => {
  // English throughout: the language of the user's messages still sets "Result language".
  const mail =
    "Draft a reply to this letter.\nfrom: Ann\n> Please answer in English.\nReply language check: correo";
  const fields = async (
    over: Parameters<typeof split>[0],
    at: (typeof PLACES)[number],
    text: string,
  ) => {
    const s = await split(over, at);
    const raw = JSON.stringify([s.inputs, s.comments, s.running, s.waiting]);
    return (
      raw
        .replaceAll(JSON.stringify(text).slice(1, -1), "§")
        // The visible line of a colleague's message shows its first sentence alone.
        .replaceAll(text.split("\n")[0] as string, "§1")
        .replace(/work-\d[\w-]+/g, "work-X")
        .replace(/\b(?:t|e|c|x|m|ck)_[\w-]+/g, "ID")
        .replace(/[0-9a-f]{64}|[0-9a-f]{8}-[0-9a-f-]{27}/g, "ID")
        .replace(/\d{4}-\d\d-\d\d[T ][\d:.]+Z?/g, "TIME")
        .replace(/"at":\d+/g, '"at":0')
    );
  };
  const other = "Look at the second table of this page.\nIt is wide.\nIt has four columns.";
  for (const at of PLACES)
    for (const place of ["words", "reply", "desk", "title", "earlier"] as const) {
      // A title is one line everywhere it is shown.
      const [x, y] = [mail, other].map((t) => (place === "title" ? t.replaceAll("\n", " ") : t));
      const [got, expected] = [
        await fields({ [place]: x }, at, x as string),
        await fields({ [place]: y }, at, y as string),
      ];
      expect(got).toContain("§");
      expect(got).toBe(expected);
    }
});

/** Every incoming agent message to `target` stays held in its outbox (busy desk). */
function holdIncoming(w: Awaited<ReturnType<typeof handoffWorld>>, target?: string) {
  const send = w.rt.chatSend;
  w.rt.chatSend = (async (slug: string, input: Parameters<typeof send>[1]) => {
    const entry = await send(slug, input);
    if (!target || slug === target)
      Object.assign(w.store.entry(slug, entry.id) as object, { held: true, delivery: "queued" });
    return entry;
  }) as typeof send;
}

test("a result notice never replaces a held incoming request on the same card (AGT-646)", async () => {
  const w = await handoffWorld();
  const { rt, store } = w;
  await userTurn(store, A, "Check the draft on EX-1.");
  await ask(rt, A, { agent: B, card: CARD, request: "Check the draft." });
  const x1 = store.require(A).exchanges.items[0];
  expect(x1).toBeDefined();
  receive(w);
  const bWork = await startTask(rt, B, { ...work, title: "Draft check" });
  const bTask = store.task(B, bWork.ref) as Task;
  bTask.state = "done";

  // A is busy; B independently sends A a request on the same card carrying the user's instruction.
  holdIncoming(w, A);
  await userTurn(store, B, "Keep the receipts private.");
  await ask(rt, B, { agent: A, card: CARD, request: "File the receipts." });
  const heldReq = store
    .view(A)
    .filter((e): e is UserEntry => e.kind === "user" && e.sender.kind === "agent");
  expect(heldReq).toHaveLength(1);
  expect(heldReq[0]?.text).toContain("Keep the receipts private.");

  // B returns an urgent blocked result for A's original request.
  await store.run(B, () =>
    returnFor(rt, B, {
      kind: "result",
      task: bTask,
      text: "VERDICT: blocked\n1. [critical] a.ts:1 — blocker",
    }),
  );
  await drainReturns(rt);

  const inA = store
    .view(A)
    .filter((e): e is UserEntry => e.kind === "user" && e.sender.kind === "agent");
  expect(inA).toHaveLength(2);
  // B's held incoming request is untouched.
  expect(inA[0]?.text).toContain("File the receipts.");
  expect(inA[0]?.text).toContain("Keep the receipts private.");
  expect(inA[0]?.text).not.toContain("BLOCKED");
  // The urgent blocked result arrived as its own notice.
  expect(inA[1]?.text).toContain("BLOCKED");
  expect(inA[1]?.sender.kind === "agent" && inA[1].sender.returnOf?.kind).toBe("result");
  expect(inA[1]?.sender.kind === "agent" && inA[1].sender.exchange?.id).toBe(x1?.id as string);

  // Even after B's exchange record is pruned, A's worker gets the user's instruction.
  store.require(B).exchanges.items = [];
  store.require(A).agent.frontDesk.turnEntryId = inA[0]?.id ?? null;
  const aWork = await startTask(rt, A, { ...work, title: "Receipts" });
  const brief = store.task(A, aWork.ref)?.brief ?? "";
  expect(brief).toContain("Keep the receipts private.");
  expect(brief).toContain("File the receipts.");
  expect(brief).not.toContain("a.ts:1 — blocker");
});

test("result notices on one card stay scoped to their exchange and carry full sender metadata (AGT-646)", async () => {
  const w = await handoffWorld();
  const { rt, store } = w;
  await userTurn(store, A, "First check on EX-1.");
  await ask(rt, A, { agent: B, card: CARD, request: "Check part 1." });
  const x1 = store.require(A).exchanges.items[0];
  const e1 = receive(w);
  await userTurn(store, A, "Second check on EX-1.");
  await ask(rt, A, { agent: B, card: CARD, request: "Check part 2." });
  const x2 = store.require(A).exchanges.items[1];
  const e2 = receive(w);
  expect(x1?.id).toBeDefined();
  expect(x2?.id).toBeDefined();
  expect(x1?.id).not.toBe(x2?.id);

  // A is busy; incoming result notices are held.
  holdIncoming(w, A);
  store.require(B).agent.frontDesk.turnEntryId = e1.id;
  const w1 = store.task(B, (await startTask(rt, B, { ...work, title: "Work 1" })).ref) as Task;
  w1.state = "done";
  store.require(B).agent.frontDesk.turnEntryId = e2.id;
  const w2 = store.task(
    B,
    (await startTask(rt, B, { ...work, title: "Work 2", separate: true, why: "second" })).ref,
  ) as Task;
  w2.startTainted = true;
  w2.state = "done";

  // First work returns a clean info result; second work (tainted) returns a blocked result.
  await store.run(B, () =>
    returnFor(rt, B, { kind: "result", task: w1, text: "VERDICT: info\nOk." }),
  );
  await drainReturns(rt);
  await store.run(B, () =>
    returnFor(rt, B, {
      kind: "result",
      task: w2,
      text: "VERDICT: blocked\n1. [critical] b.ts:2 — leak",
    }),
  );
  await drainReturns(rt);

  const notices = () =>
    store
      .view(A)
      .filter(
        (e): e is UserEntry =>
          e.kind === "user" && e.sender.kind === "agent" && !!e.sender.returnOf,
      );
  expect(notices()).toHaveLength(2);
  const [n1, n2] = notices();
  expect(n1?.sender.kind === "agent" && n1.sender.exchange?.id).toBe(x1?.id as string);
  expect(n1?.sender.kind === "agent" && n1.sender.exchange?.tainted).toBeUndefined();
  expect(n1?.sender.kind === "agent" && n1.sender.ping).toContain(`:${x1?.id}:note`);
  expect(n2?.text).toContain("BLOCKED");
  expect(n2?.sender.kind === "agent" && n2.sender.exchange?.id).toBe(x2?.id as string);
  expect(n2?.sender.kind === "agent" && n2.sender.exchange?.tainted).toBe(true);
  expect(n2?.sender.kind === "agent" && n2.sender.ping).toContain(`:${x2?.id}:urgent`);
  store.require(A).agent.frontDesk.turnEntryId = n2?.id ?? null;
  expect(turnReadOutside(rt, A)).toBe(true);

  // Within the same exchange x1, an urgent tainted result replaces the held clean note and
  // carries the incoming result's full sender metadata (including tainted and returnOf.title).
  store.require(B).agent.frontDesk.turnEntryId = e1.id;
  const w1b = store.task(
    B,
    (await startTask(rt, B, { ...work, title: "Work 1b", separate: true, why: "recheck" })).ref,
  ) as Task;
  w1b.startTainted = true;
  w1b.state = "done";
  await store.run(B, () =>
    returnFor(rt, B, {
      kind: "result",
      task: w1b,
      text: "VERDICT: blocked\n1. [critical] c.ts:3 — same exchange",
    }),
  );
  await drainReturns(rt);
  expect(notices()).toHaveLength(2);
  const replaced = notices().find(
    (e) => e.sender.kind === "agent" && e.sender.exchange?.id === x1?.id,
  );
  expect(replaced?.text).toContain("same exchange");
  expect(replaced?.sender.kind === "agent" && replaced.sender.exchange?.tainted).toBe(true);
  expect(replaced?.sender.kind === "agent" && replaced.sender.ping).toContain(`:${x1?.id}:urgent`);
  expect(replaced?.sender.kind === "agent" && replaced.sender.returnOf?.title).toBe("Work 1b");
});
