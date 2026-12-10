// AGT-496 (D-097): the user answers and consents with a button in the Agents chat.
//
// A choice card is a question shown with 2–4 option buttons. It lives in the
// exchanges of the agent whose chat shows it (`exchanges.choices`) and is drawn
// from a `choice` view on one chat entry: a desk's own message (agents_choice),
// a worker's question card in the owner's chat, or a message the plugin posts
// in the chat of the agent that holds another agent's question.
//
// A tap reaches the plugin only through the local HTTP route (never RPC, never
// an agents_* tool). It is a compare-and-set on the record: one tap per card.
// It answers exactly that card's question by id: a desk card becomes the
// user's own message in that chat (a desk turn of origin user); a worker's
// question gets the user's answer directly, with no model deciding what the
// tap covers. A consent option approves exactly the stored action (see
// choiceConsent), once for a rights-widening step.
//
// Locking (lib/exchange.ts rule): nothing inside store.run(x) calls store.run(y).

import { randomBytes } from "node:crypto";
import { z } from "zod";
import { deliverUserAnswer } from "./questionRoute.ts";
import { QUESTION_ID_RE } from "./questions.ts";
import type { Runtime } from "./runtime.ts";
import type { Choice, ChoiceOption, ChoiceView, Task } from "./types.ts";

export const CHOICE_ID_RE = /^c_[0-9a-z]{10}$/;
/** Open cards kept per agent; the oldest open one closes past this. */
export const CHOICE_OPEN_MAX = 50;
/** Settled cards are dropped after this. */
const CHOICE_KEEP_MS = 30 * 86_400_000;
/** A consent tap approves a step for this long. */
export const CHOICE_CONSENT_MS = 24 * 3_600_000;

export function newChoiceId(): string {
  const abc = "0123456789abcdefghijklmnopqrstuvwxyz";
  const b = randomBytes(10);
  let id = "c_";
  for (const x of b) id += abc[x % abc.length];
  return id;
}

/** How two action texts are compared: case, width and whitespace do not count. */
export function normAction(s: string): string {
  return s
    .normalize("NFKC")
    .replace(/[«»"“”„'`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!]+$/, "")
    .toLowerCase();
}

export function choiceView(c: Choice): ChoiceView {
  return {
    id: c.id,
    question: c.question,
    options: c.options,
    ...(c.action ? { action: c.action } : {}),
    state: c.state,
    ...(c.chosen ? { chosen: { option: c.chosen.option, at: c.chosen.at } } : {}),
  };
}

const list = (rt: Runtime, slug: string): Choice[] => {
  const ex = rt.store.require(slug).exchanges;
  if (!ex.choices) ex.choices = [];
  return ex.choices;
};

/** The card record, a read. */
export function choiceOf(rt: Runtime, slug: string, id: string): Choice | undefined {
  return (rt.store.get(slug)?.exchanges.choices ?? []).find((c) => c.id === id);
}

async function setState(
  rt: Runtime,
  slug: string,
  c: Choice,
  state: Choice["state"],
): Promise<void> {
  c.state = state;
  await rt.store.saveExchanges(slug);
  await rt.store.patch(slug, c.entryId, { choice: choiceView(c) });
  rt.signal(slug, "user");
}

/** agents_choice's parameters: one question, 2–4 short options. */
export const choiceParams = z.object({
  question: z
    .string()
    .min(3)
    .max(600)
    .describe("One question to the user, shown word for word above the buttons"),
  options: z
    .array(z.string().min(1).max(60))
    .min(2)
    .max(4)
    .describe("2–4 short answers, each a button (the user can also type something else)"),
  consent: z
    .number()
    .int()
    .min(0)
    .max(3)
    .optional()
    .describe(
      "Index of the option that approves `action` (e.g. 0 for «Да»), only for an outside action",
    ),
  about: z
    .string()
    .regex(QUESTION_ID_RE)
    .optional()
    .describe(
      "The id (q_…) of a question of another agent's work you hold that only the user answers: the tap then goes to that work by itself",
    ),
  action: z
    .string()
    .min(3)
    .max(300)
    .optional()
    .describe(
      "With consent: the exact outside action the user approves, shown on the card; pass the same text in `authorised` later",
    ),
});

/** More than one question in one call: two cards are two calls (D-093). */
function questionCount(text: string): number {
  return (text.match(/\?(\s|$)/g) ?? []).length;
}

/**
 * Posts a card. Inside `slug`'s queue. A card for a worker's question attaches
 * to `attachTo` (its question entry); otherwise the plugin posts a message of
 * this agent with the card.
 */
export async function postChoice(
  rt: Runtime,
  slug: string,
  input: {
    question: string;
    options: ChoiceOption[];
    action?: string | undefined;
    from: Choice["from"];
    attachTo?: string | undefined;
    eventKey?: string | undefined;
  },
): Promise<Choice> {
  const all = list(rt, slug);
  const same = (c: Choice) =>
    (input.from.kind === "task" &&
      c.from.kind === "task" &&
      c.from.questionId === input.from.questionId) ||
    (input.from.kind === "held" && c.from.kind === "held" && c.from.held === input.from.held);
  const existing = all.find(same);
  if (existing) return existing;
  const now = new Date();
  const c: Choice = {
    id: newChoiceId(),
    at: now.toISOString(),
    question: input.question.trim().slice(0, 600),
    options: input.options.slice(0, 4),
    ...(input.action && input.options.some((o) => o.consent)
      ? { action: input.action.trim().slice(0, 300) }
      : {}),
    from: input.from,
    entryId: input.attachTo ?? "",
    state: "open",
  };
  if (input.attachTo) {
    await rt.store.patch(slug, input.attachTo, { choice: choiceView(c) });
  } else {
    const added = await rt.store.append(slug, {
      kind: "agent",
      text: c.question,
      choice: choiceView(c),
      ...(input.eventKey ? { eventKey: input.eventKey } : {}),
    });
    if (!added) throw new Error("The card could not be posted.");
    c.entryId = added.id;
  }
  // Keep the file small: settled cards go after 30 days; past 50 open, the oldest closes.
  const keep = all.filter(
    (x) => x.state === "open" || now.getTime() - Date.parse(x.at) < CHOICE_KEEP_MS,
  );
  keep.push(c);
  const open = keep.filter((x) => x.state === "open");
  for (const old of open.slice(0, Math.max(0, open.length - CHOICE_OPEN_MAX))) {
    old.state = "closed";
    await rt.store.patch(slug, old.entryId, { choice: choiceView(old) });
  }
  rt.store.require(slug).exchanges.choices = keep;
  await rt.store.saveExchanges(slug);
  rt.signal(slug, "user");
  return c;
}

/** agents_choice. Inside the desk's queue. */
export async function askChoice(
  rt: Runtime,
  slug: string,
  args: z.output<typeof choiceParams>,
): Promise<{ id: string; note: string }> {
  if (questionCount(args.question) > 1)
    throw new Error("One question per card: call agents_choice once for each question.");
  const labels = [...new Set(args.options.map((o) => o.trim()).filter(Boolean))];
  if (labels.length < 2) throw new Error("Give 2–4 different options.");
  if (args.consent !== undefined && (args.consent >= labels.length || !args.action?.trim()))
    throw new Error("consent names one of the options and needs the exact action.");
  if (args.action && args.consent === undefined)
    throw new Error("An action needs the consent option that approves it.");
  let from: Choice["from"] = { kind: "desk" };
  if (args.about) {
    const h = (rt.store.require(slug).exchanges.questions ?? []).find(
      (x) => x.id === args.about && !x.edit && (x.state === "open" || x.state === "passed"),
    );
    if (!h) throw new Error(`You hold no open question ${args.about}.`);
    from = { kind: "held", held: h.id, owner: h.owner, task: h.task };
  }
  const c = await postChoice(rt, slug, {
    question: args.question,
    options: labels.map((label, i) => (i === args.consent ? { label, consent: true } : { label })),
    action: args.action,
    from,
  });
  if (c.from.kind === "held")
    return {
      id: c.id,
      note: "The card is in the chat. End your turn: the user's tap goes to that work by itself; do not answer the question yourself.",
    };
  return {
    id: c.id,
    note: "The card is in the chat. End your turn: the user's tap comes back as their message, a reply to this question.",
  };
}

/**
 * The text a tap stands for wherever the user's message is quoted (the desk's
 * input, a relayed userSource): the label, the question, and the exact action a
 * consent approves. Null for an entry that is not a tap.
 */
export function tappedText(
  rt: Pick<Runtime, "store">,
  slug: string,
  e: { choice?: string | undefined },
): string | null {
  if (!e.choice) return null;
  const c = (rt.store.get(slug)?.exchanges.choices ?? []).find((x) => x.id === e.choice);
  return c?.chosen ? tapText(c, c.chosen.option) : null;
}

/** The user's answer as the waiting work reads it. */
function tapText(c: Choice, option: number): string {
  const o = c.options[option];
  const lines = [`«${o?.label ?? ""}» — tapped in the chat as the answer to: «${c.question}»`];
  if (o?.consent && c.action) lines.push(`This approves exactly: «${c.action}»`);
  return lines.join("\n");
}

/** The task still waits on this question id. */
function waitsOnQuestion(task: Task | undefined, questionId: string): task is Task {
  return (
    !!task &&
    task.state === "needs_you" &&
    !!task.needsYou &&
    !task.needsYou.dismissedAt &&
    task.needsYou.questionId === questionId &&
    (task.needsYou.type === "question" || task.needsYou.type === "native-question")
  );
}

export type TapOutcome =
  | { ok: true; state: Choice["state"] }
  | { ok: false; status: 404 | 409; state?: Choice["state"]; error: string };

/**
 * The user's tap. Outside the queues: takes `slug`'s, then (for another
 * agent's work) the owner's, one after the other.
 */
export async function tapChoice(
  rt: Runtime,
  slug: string,
  choiceId: string,
  option: number,
): Promise<TapOutcome> {
  if (!CHOICE_ID_RE.test(choiceId) || !rt.store.get(slug))
    return { ok: false, status: 404, error: "No such card." };
  // 1. Compare-and-set: one tap per card, on any device.
  const won = await rt.store.run(slug, async () => {
    const c = choiceOf(rt, slug, choiceId);
    if (!c) return { ok: false as const, status: 404 as const, error: "No such card." };
    if (c.state !== "open")
      return {
        ok: false as const,
        status: 409 as const,
        state: c.state,
        error: "This card is already answered.",
      };
    if (!Number.isInteger(option) || option < 0 || option >= c.options.length)
      return { ok: false as const, status: 409 as const, state: c.state, error: "No such option." };
    c.chosen = { option, at: new Date().toISOString() };
    await setState(rt, slug, c, "chosen");
    return { ok: true as const, c: structuredClone(c) };
  });
  if (!won.ok) return won;
  const c = won.c;
  try {
    await deliver(rt, slug, c, option);
  } catch (err) {
    rt.bb.log.warn(
      `choice deliver failed ${slug}/${c.id}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return { ok: true, state: "chosen" };
}

async function deliver(rt: Runtime, slug: string, c: Choice, option: number): Promise<void> {
  if (c.from.kind === "desk") {
    // The user's own message in this chat, a reply to the card: a desk turn of origin user.
    const entry = await rt.chatSend(slug, {
      clientKey: `choice:${c.id}`,
      text: c.options[option]?.label ?? "",
      attachments: [],
      replyTo: null,
      replyEntry: c.entryId,
      sender: { kind: "user" },
      choice: c.id,
    });
    await rt.store.run(slug, async () => {
      const r = choiceOf(rt, slug, c.id);
      if (r?.chosen) {
        r.chosen.entryId = entry.id;
        await rt.store.saveExchanges(slug);
      }
    });
    return;
  }
  const said = {
    text: tapText(c, option),
    ts: c.chosen?.at ?? new Date().toISOString(),
    agent: slug,
    // A tap answers only its own card: its mark is the card, never a message of the chat.
    entryId: `choice:${c.id}`,
  };
  if (c.from.kind === "task") {
    const { task: ref, questionId } = c.from;
    const delivered = await rt.store.run(slug, async () => {
      const task = rt.store.require(slug).tasks.tasks.find((t) => t.ref === ref);
      if (!waitsOnQuestion(task, questionId)) return false;
      await deliverUserAnswer(rt, slug, task, said, null, null);
      return true;
    });
    if (!delivered) await closeAfterTap(rt, slug, c.id);
    return;
  }
  // Another agent's work, held here (D-090): the answer goes to the owner's task by id.
  const { held: heldId, owner, task: ref } = c.from;
  const held = (rt.store.get(slug)?.exchanges.questions ?? []).find((h) => h.id === heldId);
  const delivered = held
    ? await rt.store.run(owner, async () => {
        const task = rt.store.get(owner)?.tasks.tasks.find((t) => t.ref === ref);
        if (!waitsOnQuestion(task, heldId) || task.revision !== held.revision) return false;
        await deliverUserAnswer(rt, owner, task, said, null, null);
        return true;
      })
    : false;
  await rt.store.run(slug, async () => {
    const h = (rt.store.get(slug)?.exchanges.questions ?? []).find((x) => x.id === heldId);
    if (delivered && h && h.state !== "answered") {
      h.state = "answered";
      await rt.store.saveExchanges(slug);
      rt.signal(slug, "exchanges");
    }
  });
  if (!delivered) await closeAfterTap(rt, slug, c.id);
}

/** The work no longer waits on the card's question: the card says so. */
async function closeAfterTap(rt: Runtime, slug: string, id: string): Promise<void> {
  await rt.store.run(slug, async () => {
    const c = choiceOf(rt, slug, id);
    if (c) await setState(rt, slug, c, "closed");
  });
}

/**
 * A worker's question was answered another way (typed text, an agent, the work
 * stopped): its open card closes. Inside `slug`'s queue.
 */
export async function settleChoiceOfEntry(
  rt: Runtime,
  slug: string,
  entryId: string,
  how: "answered-in-text" | "closed",
): Promise<void> {
  const c = (rt.store.get(slug)?.exchanges.choices ?? []).find(
    (x) => x.entryId === entryId && x.state === "open",
  );
  if (c) await setState(rt, slug, c, how);
}

/**
 * A worker's question with options gets a card on its question entry, in the
 * chat where the user is asked. Inside the owner's queue.
 */
export async function offerTaskChoice(rt: Runtime, owner: string, task: Task): Promise<void> {
  const q = task.needsYou;
  if (!q?.options?.length || !q.questionId || !q.entryId || q.interactionId) return;
  await postChoice(rt, owner, {
    question: questionLine(q.text),
    options: optionList(q.options, q.action),
    action: q.action,
    from: { kind: "task", task: task.ref, questionId: q.questionId },
    attachTo: q.entryId,
  });
}

/**
 * Another agent's work asks a question only the user answers and no hop is
 * left above this holder (D-090): the plugin shows the user the card in the
 * holder's chat itself. Inside the holder's queue. Returns whether a card is there.
 */
export async function offerHeldChoice(
  rt: Runtime,
  holder: string,
  h: { id: string; owner: string; task: string; title: string; text: string },
  q: { options?: string[] | undefined; action?: string | undefined },
): Promise<boolean> {
  if (!q.options?.length) return false;
  const ownerName = rt.store.get(h.owner)?.agent.name ?? h.owner;
  await postChoice(rt, holder, {
    question: `${questionLine(h.text)}\n(${ownerName} · ${h.title})`,
    options: optionList(q.options, q.action),
    action: q.action,
    from: { kind: "held", held: h.id, owner: h.owner, task: h.task },
    eventKey: `choice:${holder}:${h.id}`,
  });
  return true;
}

/** The first option approves the action when one is given (a «yes» comes first). */
function optionList(options: readonly string[], action: string | undefined): ChoiceOption[] {
  return options
    .slice(0, 4)
    .map((label, i) => (i === 0 && action ? { label, consent: true as const } : { label }));
}

/** The question as the card shows it: the worker's text, without a handoff tail. */
function questionLine(text: string): string {
  return text.trim().slice(0, 600);
}

/**
 * AGT-496 §5.3: the items of `authorised` a consent tap approves in code.
 * `src` is the user's message behind the running turn (userSourceOfTurn): when
 * it is a tap on a card of its chat with a consent option, ≤ 24 h old, each item
 * equal to the card's stored action is approved. Single use: the first turn
 * that uses it (`useKey`: the receiving agent and its turn) sets `usedFor`; any
 * other turn later is refused and asks the user again. A read.
 */
export function consentedItems(
  rt: Runtime,
  src: { agent: string; entryId: string } | null,
  items: readonly string[],
  useKey: string,
  now = Date.now(),
): { choice: Choice; items: string[] } | null {
  if (!src) return null;
  const e = rt.store.entry(src.agent, src.entryId);
  if (e?.kind !== "user" || e.sender.kind !== "user" || !e.choice) return null;
  const c = choiceOf(rt, src.agent, e.choice);
  if (!c?.action || c.state !== "chosen" || !c.chosen) return null;
  if (!c.options[c.chosen.option]?.consent) return null;
  if (now - Date.parse(c.chosen.at) > CHOICE_CONSENT_MS) return null;
  const want = normAction(c.action);
  const hit = items.filter((i) => normAction(i) === want);
  if (!hit.length) return null;
  if (c.usedFor && c.usedFor !== useKey) return null;
  return { choice: c, items: hit };
}

/** The card behind a user's message that is a tap, if any. A read. */
export function tapOf(rt: Runtime, src: { agent: string; entryId: string } | null): Choice | null {
  if (!src) return null;
  const e = rt.store.entry(src.agent, src.entryId);
  if (e?.kind !== "user" || e.sender.kind !== "user" || !e.choice) return null;
  return choiceOf(rt, src.agent, e.choice) ?? null;
}

/** Records the single use of a consent tap. Outside the queues. */
export async function markConsentUsed(
  rt: Runtime,
  agent: string,
  id: string,
  useKey: string,
): Promise<void> {
  await rt.store.run(agent, async () => {
    const c = choiceOf(rt, agent, id);
    if (c && !c.usedFor) {
      c.usedFor = useKey;
      await rt.store.saveExchanges(agent);
    }
  });
}
