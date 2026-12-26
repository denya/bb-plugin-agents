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

import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { z } from "zod";
import { scheduleApprovalExplain } from "./approvalExplain.ts";
import { type ApprovalDetail, clipWords } from "./approvalFormat.ts";
import {
  choiceKey,
  closeEverywhere,
  deskReaskRefusal,
  followCopies,
  rootOfTurn,
} from "./choiceLife.ts";
import { tapText } from "./choiceText.ts";
import { exchangeOfTurn, turnEntry } from "./exchange.ts";
import { decideCard, deliverUserAnswer, waitsOn } from "./questionRoute.ts";
import { QUESTION_ID_RE } from "./questions.ts";
import type { Runtime } from "./runtime.ts";
import { finish } from "./taskLife.ts";
import { runAttachments, runText } from "./turnRun.ts";
import type {
  AttachmentRecord,
  Choice,
  ChoiceOption,
  ChoiceView,
  PendingReturn,
  Task,
} from "./types.ts";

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
    ...(c.typed ? { typed: true as const } : {}),
    ...(c.text ? { text: c.text } : {}),
    ...(c.head ? { head: c.head } : {}),
    ...(c.laterUntil ? { laterUntil: c.laterUntil } : {}),
    ...(c.closedBy ? { closedBy: c.closedBy } : {}),
    // AGT-519: the detail goes to the chat; the file path never does.
    ...(c.detail ? { detail: c.detail } : {}),
  };
}

/** AGT-504 4.5: a card shown in another agent's chat carries whose record it is. */
const viewFor = (slug: string, c: Choice): ChoiceView =>
  c.shownIn && c.shownIn !== slug ? { ...choiceView(c), owner: slug } : choiceView(c);

/**
 * Keeps the card's entry in step with the record. A card shown in another
 * agent's chat (AGT-504 4.5) is patched there, in that agent's queue, after
 * this one (the lock rule: no queue inside another).
 */
export async function showView(rt: Runtime, slug: string, c: Choice): Promise<void> {
  if (!c.entryId) return;
  if (!c.shownIn || c.shownIn === slug) {
    await rt.store.patch(slug, c.entryId, { choice: choiceView(c) });
    return;
  }
  const at = c.shownIn;
  const view = viewFor(slug, c);
  const entryId = c.entryId;
  rt.timers.after(0, () => {
    void rt.store
      .run(at, async () => {
        await rt.store.patch(at, entryId, { choice: view });
        rt.signal(at, "user");
      })
      .catch((err) =>
        rt.bb.log.warn(`choice view ${at}: ${err instanceof Error ? err.message : String(err)}`),
      );
  });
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
  await showView(rt, slug, c);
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
  works: z
    .array(z.string().max(40).nullable())
    .min(2)
    .max(4)
    .optional()
    .describe(
      "For «which work is this about?»: one entry per option, the ref (t_…) of that work or null for none of them. The plugin writes the button of a ref from that work's own title. Not with consent, action or about",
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
    operation?: string | undefined;
    members?: Choice["members"] | undefined;
    question: string;
    options: ChoiceOption[];
    action?: string | undefined;
    from: Choice["from"];
    attachTo?: string | undefined;
    eventKey?: string | undefined;
    /** AGT-504: the card takes a typed answer in its field. */
    typed?: boolean | undefined;
    /** AGT-504: the card's header («Dev Team · AGT-504»). */
    head?: string | undefined;
    /** AGT-504 4.5: the card's entry, already posted in another agent's chat. */
    shownIn?: { slug: string; entryId: string } | undefined;
    /** AGT-506: the user's message the turn that asks began with (listing only). */
    root?: Choice["root"] | undefined;
    /** AGT-600: the user's messages a question with `works` is about. */
    says?: Choice["says"] | undefined;
    /** AGT-519: an approval card's full subject, and its private overflow file. */
    detail?: ApprovalDetail | undefined;
    detailFullFile?: string | undefined;
  },
): Promise<Choice> {
  const all = list(rt, slug);
  const same = (c: Choice) =>
    (input.from.kind === "task" &&
      c.from.kind === "task" &&
      c.from.questionId === input.from.questionId) ||
    (input.from.kind === "held" && c.from.kind === "held" && c.from.held === input.from.held);
  const existing = all.find(
    (c) =>
      same(c) ||
      (input.from.kind === "desk" &&
        c.from.kind === "desk" &&
        c.state === "open" &&
        input.root &&
        input.root.agent === c.root?.agent &&
        input.root.entryId === c.root.entryId &&
        input.action &&
        input.action === c.action &&
        JSON.stringify(c.options) === JSON.stringify(input.options)),
  );
  if (existing) return existing;
  const now = new Date();
  const c: Choice = {
    id: newChoiceId(),
    ...(input.operation && input.members
      ? { operation: input.operation, members: input.members }
      : {}),
    at: now.toISOString(),
    question: input.question.trim(),
    options: input.options.slice(0, 4),
    ...(input.action && input.options.some((o) => o.consent)
      ? { action: input.action.trim() }
      : {}),
    from: input.from,
    entryId: input.shownIn?.entryId ?? input.attachTo ?? "",
    state: "open",
    ...(input.typed ? { typed: true as const } : {}),
    ...(input.head ? { head: input.head.slice(0, 120) } : {}),
    ...(input.shownIn ? { shownIn: input.shownIn.slug } : {}),
    ...(input.root ? { root: input.root } : {}),
    ...(input.says?.length ? { says: input.says } : {}),
    ...(input.detail ? { detail: input.detail } : {}),
    ...(input.detail && input.detailFullFile ? { detailFullFile: input.detailFullFile } : {}),
  };
  c.key = choiceKey(c);
  if (input.shownIn) {
    await showView(rt, slug, c);
  } else if (input.attachTo) {
    await rt.store.patch(slug, input.attachTo, { choice: choiceView(c) });
  } else {
    const added = await rt.store.append(slug, {
      kind: "agent",
      audience: "action",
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
    old.closedBy = { how: "cap", at: now.toISOString() };
    await showView(rt, slug, old);
  }
  rt.store.require(slug).exchanges.choices = keep;
  await rt.store.saveExchanges(slug);
  rt.signal(slug, "user");
  return c;
}

/**
 * AGT-504 4.5 (D-100): a desk whose turn is for another agent's request asks
 * the user at that request's front desk: the first agent alive at the top of
 * its chain. Its own request, or none: its own chat. A read.
 */
export function choiceDeskOf(rt: Runtime, slug: string): string {
  const x = exchangeOfTurn(rt, slug);
  if (!x) return slug;
  const top = x.chain.find((s) => {
    const r = rt.store.get(s);
    return !!r && !r.agent.archivedAt;
  });
  return top ?? slug;
}

/**
 * agents_choice, outside the queues. AGT-504 4.5: in a turn for another
 * agent's request the card is posted at that request's front desk (its entry
 * there first, then the record here); the tap comes back to this desk.
 */
export async function askChoiceAnywhere(
  rt: Runtime,
  slug: string,
  args: z.output<typeof choiceParams>,
): Promise<{ id: string; note: string }> {
  // AGT-559: the plugin declined this turn's command: the desk hears why before it asks the user.
  const declined = rt.takeDeskDecline(slug);
  if (declined) throw new Error(declined);
  const at = rt.store.get(slug) ? choiceDeskOf(rt, slug) : slug;
  if (at === slug || args.about) return rt.store.run(slug, () => askChoice(rt, slug, args));
  checkChoiceArgs(args);
  const options = choiceOptions(rt, slug, args);
  // AGT-506: a question the user closed with ✕ (24 h) or put off is not asked again.
  const refused = deskReaskRefusal(rt, slug, args.question);
  if (refused) throw new Error(refused);
  const name = rt.store.get(slug)?.agent.name ?? slug;
  const id = newChoiceId();
  const head = `${name} asks`;
  const draft: Choice = {
    id,
    at: new Date().toISOString(),
    question: args.question.trim().slice(0, 600),
    options,
    ...(args.action && args.consent !== undefined
      ? { action: args.action.trim().slice(0, 300) }
      : {}),
    from: { kind: "desk", desk: slug },
    entryId: "",
    state: "open",
    // The field: a typed answer comes back to this desk, never through the other chat's desk.
    typed: true,
    head,
    shownIn: at,
    key: `c:${id}`,
    ...(rootOfTurn(rt, slug) ? { root: rootOfTurn(rt, slug) } : {}),
    ...(args.works ? { says: askedAbout(rt, slug) } : {}),
  };
  const exchange = exchangeOfTurn(rt, slug);
  const eventKey =
    draft.action && exchange?.id
      ? "choice:operation:" +
        createHash("sha256")
          .update(
            JSON.stringify([
              slug,
              exchange.id,
              rt.store.require(slug).agent.frontDesk.turnEntryId,
              draft.action,
              draft.options,
            ]),
          )
          .digest("hex")
      : `choice:${slug}:${id}`;
  const posted = await rt.store.run(at, async () => {
    const prior = rt.store.view(at).find((e) => e.eventKey === eventKey);
    if (prior?.kind === "agent" && prior.choice) return { id: prior.choice.id, entryId: prior.id };

    const added = await rt.store.append(at, {
      kind: "agent",
      audience: "action",
      text: draft.question,
      choice: { ...choiceView(draft), owner: slug },
      eventKey,
    });
    rt.signal(at, "user");
    return added ? { id, entryId: added.id } : null;
  });
  if (!posted) throw new Error("The card could not be posted.");
  const created = await rt.store.run(slug, async () => {
    const all = list(rt, slug);
    if (all.some((c) => c.id === posted.id)) return false;
    all.push({ ...draft, ...posted, key: `c:${posted.id}` });
    await rt.store.saveExchanges(slug);
    return true;
  });
  // One push there (D-100): the card waits on the user in that chat.
  if (created) await rt.pushText(at, `choice:${at}:${posted.id}`, `${head}: ${draft.question}`);
  return {
    id: posted.id,
    note: `The card is in the chat of «${rt.store.get(at)?.agent.name ?? at}», where the user started this request. End your turn: the user's tap comes back here as their message, a reply to this question.`,
  };
}

function checkChoiceArgs(args: z.output<typeof choiceParams>): void {
  if (questionCount(args.question) > 1)
    throw new Error("One question per card: call agents_choice once for each question.");
  if (args.works) {
    if (args.consent !== undefined || args.action || args.about)
      throw new Error(
        "works only asks which work a message is about: no consent, action or about.",
      );
    if (args.works.length !== args.options.length)
      throw new Error("works needs one entry per option: a ref, or null for none of them.");
    const refs = args.works.filter((r) => r !== null);
    if (!refs.length || new Set(refs).size !== refs.length || args.works.length - refs.length > 1)
      throw new Error("works needs different refs, at least one, and at most one null.");
    return;
  }
  if (choiceLabels(args).length < 2) throw new Error("Give 2–4 different options.");
  if (
    args.consent !== undefined &&
    (args.consent >= choiceLabels(args).length || !args.action?.trim())
  )
    throw new Error("consent names one of the options and needs the exact action.");
  if (args.action && args.consent === undefined)
    throw new Error("An action needs the consent option that approves it.");
}

const choiceLabels = (args: z.output<typeof choiceParams>) => [
  ...new Set(args.options.map((o) => o.trim()).filter(Boolean)),
];

/** The longest button label, as the schema allows the desk's own. */
const LABEL_MAX = 60;

/**
 * The buttons. AGT-600: one that stands for a work is written from the title the
 * plugin stores, so what the user taps is what the tap does, whatever the desk wrote.
 */
function choiceOptions(
  rt: Runtime,
  slug: string,
  args: z.output<typeof choiceParams>,
): ChoiceOption[] {
  if (!args.works)
    return choiceLabels(args).map((label, i) =>
      i === args.consent ? { label, consent: true } : { label },
    );
  const taken = new Set<string>();
  const title = (t: Task) => {
    const fit = (tail: string) => {
      const room = LABEL_MAX - tail.length;
      const name = t.title.replace(/\s+/g, " ").trim();
      return `${name.length > room ? `${name.slice(0, room - 1)}…` : name}${tail}`;
    };
    // Two works with one title: the time each began tells them apart, then its ref.
    const began = ` · ${t.createdAt.slice(0, 16).replace("T", " ")}`;
    return [fit(""), fit(began), fit(` · ${t.ref}`)].find((l) => !taken.has(l)) ?? t.ref;
  };
  return args.works.map((ref, i) => {
    const task = ref === null ? null : rt.store.task(slug, ref);
    if (task === undefined)
      throw new Error(`You have no work ${ref}. Take refs from agents_tasks.`);
    let label = task ? title(task) : (args.options[i] ?? "").trim() || "Something new";
    if (taken.has(label)) label = "Something new";
    taken.add(label);
    return { label, work: ref };
  });
}

/**
 * AGT-600: the user's messages a question of this turn is about: the one its chain
 * began with, then the running turn's own when it is another one.
 */
function askedAbout(rt: Runtime, slug: string): NonNullable<Choice["says"]> {
  const root = rootOfTurn(rt, slug);
  const e = turnEntry(rt, slug);
  const own = e?.sender.kind === "user" && !e.choice ? { agent: slug, entryId: e.id } : undefined;
  const same = own && root && own.agent === root.agent && own.entryId === root.entryId;
  return [...(root ? [root] : []), ...(own && !same ? [own] : [])];
}

/** AGT-600: what a tap on a work brings along: the user's own words and files, read now. */
function pickedMessage(rt: Runtime, c: Choice) {
  const said: string[] = [];
  const files = new Map<string, AttachmentRecord>();
  for (const { agent, entryId } of c.says ?? []) {
    const e = rt.store.get(agent) ? rt.store.entry(agent, entryId) : undefined;
    if (e?.kind !== "user" || e.sender.kind !== "user") continue;
    said.push(runText(rt, agent, e, true));
    for (const f of runAttachments(rt, agent, e)) files.set(f.handle, f);
  }
  const text = said.filter((t) => t.trim()).join("\n\n");
  return { ...(text ? { text } : {}), files: [...files.values()] };
}

/** agents_choice. Inside the desk's queue. */
export async function askChoice(
  rt: Runtime,
  slug: string,
  args: z.output<typeof choiceParams>,
): Promise<{ id: string; note: string }> {
  checkChoiceArgs(args);
  const options = choiceOptions(rt, slug, args);
  // AGT-506: a question the user closed with ✕ (24 h) or put off is not asked again.
  const refused = deskReaskRefusal(rt, slug, args.question);
  if (refused) throw new Error(refused);
  let from: Choice["from"] = { kind: "desk" };
  if (args.about) {
    const h = (rt.store.require(slug).exchanges.questions ?? []).find(
      (x) => x.id === args.about && !x.edit && (x.state === "open" || x.state === "passed"),
    );
    if (!h) throw new Error(`You hold no open question ${args.about}.`);
    // AGT-504: the plugin already shows the user this question as a card: never a second one.
    const atDesk = rt.store.get(h.owner)?.tasks.tasks.find((t) => t.ref === h.task)
      ?.needsYou?.atDesk;
    if (h.forUser || atDesk)
      throw new Error(
        `The user already has this question as a card${atDesk && atDesk !== slug ? ` in the chat of «${rt.store.get(atDesk)?.agent.name ?? atDesk}»` : " in your chat"}; their answer goes to the work by itself. Do not ask it again.`,
      );
    from = { kind: "held", held: h.id, owner: h.owner, task: h.task };
  }
  const c = await postChoice(rt, slug, {
    question: args.question,
    options,
    action: args.action,
    from,
    root: rootOfTurn(rt, slug),
    ...(args.works ? { says: askedAbout(rt, slug) } : {}),
  });
  if (c.from.kind === "held")
    return {
      id: c.id,
      note: "The card is in the chat. End your turn: the user's tap goes to that work by itself; do not answer the question yourself.",
    };
  return {
    id: c.id,
    note: args.works
      ? "The card is in the chat. End your turn: the user's tap brings their message back as a reply to the work they chose. It approves nothing."
      : "The card is in the chat. End your turn: the user's tap comes back as their message, a reply to this question.",
  };
}

/** The task still waits on this question id (AGT-504: a step or an approval at the front desk too). */
export function waitsOnQuestion(task: Task | undefined, questionId: string): task is Task {
  return (
    !!task &&
    task.state === "needs_you" &&
    !!task.needsYou &&
    !task.needsYou.dismissedAt &&
    task.needsYou.questionId === questionId &&
    (task.needsYou.type === "question" ||
      task.needsYou.type === "native-question" ||
      task.needsYou.type === "step" ||
      (task.needsYou.type === "approval" && !!task.needsYou.interactionId))
  );
}

// The desk queue owns the choice. Only a still-live member can receive its tap.
export function selectMember(rt: Runtime, slug: string, c: Choice) {
  if (!c.members || c.from.kind !== "held") return true;
  const from = c.from;
  const tasks = rt.store.get(from.owner)?.tasks.tasks ?? [];
  const member = c.members.find((m) => {
    const t = tasks.find((t) => t.ref === m.task);
    return waitsOn(t, m) && t?.needsYou?.atDesk === slug && operationOf(t) === c.operation;
  });
  if (!member) return false;
  c.from = { ...from, task: member.task, held: member.id };
  return true;
}

function operationOf(t: Task | undefined) {
  const q = t?.needsYou;
  const x = t?.exchange;
  if (!x?.id || !q?.action || !q.options?.length || q.type !== "question" || q.interactionId)
    return;
  return JSON.stringify([x.asker, x.id, q.action, q.options, q.blocked?.kind, q.blocked?.value]);
}

/** In the owner's queue, mirror only a known terminal result of the selected
 * revision. A missing receipt never authorizes a second worker to run. */
export async function syncSharedResult(rt: Runtime, owner: string, task: Task) {
  const q = task.needsYou;
  if (!q?.atDesk || !q.action || !q.questionId) return;
  const c = rt.store
    .get(q.atDesk)
    ?.exchanges.choices?.find(
      (c) =>
        c.chosen &&
        c.from.kind === "held" &&
        c.from.owner === owner &&
        c.operation &&
        c.operation === operationOf(task) &&
        c.members?.some((m) => m.id === q.questionId && waitsOn(task, m)),
    );
  if (!c?.members || c.from.kind !== "held") return;
  const from = c.from;
  if (from.task === task.ref) return;
  const source = c.members.find((m) => m.id === from.held);
  const primary = rt.store.task(owner, from.task);
  if (
    !source ||
    !primary?.result ||
    primary.revision !== source.revision + 1 ||
    (primary.state !== "done" && primary.state !== "failed")
  )
    return;
  if (q.entryId) await rt.settleQuestionEntry(owner, q.entryId, "answered", "shared result");
  finish(task, primary.state, { status: primary.state, text: primary.result.text, turnId: null });
  await rt.store.saveTasks(owner);
  rt.signal(owner, "task");
}

/** AGT-504: the longest answer typed in a card's field. */
export const CHOICE_TEXT_MAX = 4000;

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
  /** An option's index, or (AGT-504) the answer typed in the card's field. */
  pick: number | { text: string },
): Promise<TapOutcome> {
  if (!CHOICE_ID_RE.test(choiceId) || !rt.store.get(slug))
    return { ok: false, status: 404, error: "No such card." };
  const typed = typeof pick === "object" ? pick.text.trim().slice(0, CHOICE_TEXT_MAX) : null;
  const option = typeof pick === "number" ? pick : -1;
  // 1. Compare-and-set: one answer per card, on any device.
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
    if (!selectMember(rt, slug, c)) {
      await setState(rt, slug, c, "closed");
      return {
        ok: false as const,
        status: 409 as const,
        state: c.state,
        error: "The action is no longer pending.",
      };
    }
    if (typed !== null) {
      // AGT-504: a typed answer never takes an option's index, so it is never a consent.
      // A desk's own card takes a reply in its chat instead (4.5 cards shown elsewhere take it here).
      if (!c.typed || (c.from.kind === "desk" && !c.shownIn) || !typed)
        return {
          ok: false as const,
          status: 409 as const,
          state: c.state,
          error: "This card takes no typed answer.",
        };
      c.text = typed;
      c.chosen = { option: -1, at: new Date().toISOString() };
      await setState(rt, slug, c, "answered-in-text");
      return { ok: true as const, c: structuredClone(c) };
    }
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
  // AGT-506: a tap on one copy closes the others (the front desk's, the owner's).
  await closeEverywhere(rt, choiceKey(c), "answered-in-text", {
    how: "same-question",
    at: new Date().toISOString(),
  });
  return { ok: true, state: c.state };
}

/** What the waiting work reads for a tap or a typed answer. */
function answerText(c: Choice, option: number): string {
  if (option < 0 && c.text !== undefined)
    return `${c.text}\n\n(typed in the chat as the answer to: «${c.question}»)`;
  return tapText(c, option);
}

/** AGT-557: what the work's thread shows for it: the user's choice, not the line around it. */
function answerWords(c: Choice, option: number): string {
  if (option < 0) return c.text ?? "";
  const o = c.options[option];
  return [o?.label ?? "", ...(o?.consent && c.action ? [c.action] : [])].join("\n\n");
}

async function deliver(rt: Runtime, slug: string, c: Choice, option: number): Promise<void> {
  if (c.from.kind === "desk") {
    // The user's own message in the asking desk's chat, a reply to the card: a desk turn of origin user.
    const work = option >= 0 ? c.options[option]?.work : undefined;
    const entry = await rt.chatSend(slug, {
      clientKey: `choice:${c.id}`,
      // AGT-504 4.5: a typed answer is the user's own words, word for word.
      text: option >= 0 ? (c.options[option]?.label ?? "") : (c.text ?? ""),
      attachments: [],
      replyTo: null,
      // AGT-504 4.5: the card sits in another chat; the reply names no entry here.
      ...(c.shownIn && c.shownIn !== slug ? {} : { replyEntry: c.entryId }),
      sender: { kind: "user" },
      choice: c.id,
      ...(work !== undefined ? { workPick: { ref: work, ...pickedMessage(rt, c) } } : {}),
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
    text: answerText(c, option),
    shown: answerWords(c, option),
    ts: c.chosen?.at ?? new Date().toISOString(),
    agent: slug,
    // A tap answers only its own card: its mark is the card, never a message of the chat.
    entryId: `choice:${c.id}`,
  };
  if (c.from.kind === "task") {
    const { task: ref, questionId } = c.from;
    const delivered = await rt.store.run(slug, async () => {
      const task = rt.store.require(slug).tasks.tasks.find((t) => t.ref === ref);
      if (!waitsOnQuestion(task, questionId) || (c.action && task.needsYou?.action !== c.action))
        return false;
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
        if (c.operation && (operationOf(task) !== c.operation || task.needsYou?.atDesk !== slug))
          return false;
        // AGT-504: an approval at the front desk is decided by the user's tap.
        if (task.needsYou?.type === "approval") {
          const label = c.options[option]?.label;
          await decideCard(rt, owner, task, label === APPROVAL_OPTIONS[0] ? "allow" : "deny", {
            by: "the user",
            settle: "answered",
          });
          return true;
        }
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
  if (!c) return;
  c.closedBy = { how: "work", at: new Date().toISOString() };
  await setState(rt, slug, c, how);
  // AGT-506: its copies at other agents follow, once this queue is let go.
  followCopies(rt, c);
}

/**
 * A worker's question with options gets a card on its question entry, in the
 * chat where the user is asked. Inside the owner's queue.
 */
export async function offerTaskChoice(rt: Runtime, owner: string, task: Task): Promise<void> {
  const q = task.needsYou;
  // AGT-504 (D-100): a question without options gets a card with only the answer field.
  if (q?.type !== "question" || q.viaAgent || !q.questionId || !q.entryId || q.interactionId)
    return;
  await postChoice(rt, owner, {
    question: questionLine(q.text),
    options: optionList(q.options ?? [], q.action),
    action: q.action,
    from: { kind: "task", task: task.ref, questionId: q.questionId },
    attachTo: q.entryId,
    typed: true,
  });
}

/** AGT-504: the buttons of an approval card at the front desk; the first allows. */
export const APPROVAL_OPTIONS = ["Allow", "Deny"] as const;
/** AGT-504: the button of a step card at the front desk. */
const STEP_DONE = "Done";

/**
 * AGT-504 (D-100): the front desk's card for a question, step or approval of
 * another agent's work that only the user settles. The desk holds it as the
 * user's copy (`forUser`); one card per id and desk, one push there. From the
 * owner's outbox; takes the desk's queue.
 */
export async function deliverDeskCard(rt: Runtime, r: PendingReturn): Promise<void> {
  const q = r.question;
  const d = r.desk;
  if (!q || !d) return;
  const fd = r.asker;
  const owner = rt.store.get(q.owner);
  const task = owner?.tasks.tasks.find((t) => t.ref === q.task);
  const ownerName = owner?.agent.name ?? q.owner;
  const title = r.title ?? task?.title ?? "";
  const posted = await rt.store.run(fd, async (): Promise<Choice | null> => {
    if (!waitsOn(task, q) || task?.needsYou?.atDesk !== fd) return null;
    const operation = operationOf(task);
    const since = task.needsYou.since;
    if (
      operation &&
      (task.needsYou.action !== d.action ||
        JSON.stringify(task.needsYou.options) !== JSON.stringify(d.options))
    )
      return null;
    const file = rt.store.require(fd).exchanges;
    const held = file.questions ?? [];
    let h = held.find((x) => x.id === q.id);
    if (!h) {
      h = {
        ...q,
        title,
        text: r.text,
        from: r.from,
        at: new Date().toISOString(),
        state: "open",
        forUser: true,
      };
      held.push(h);
      const keep = held.slice(-50);
      for (const x of held.slice(0, -50)) if (x.edit && x.state === "open") keep.unshift(x);
      file.questions = keep;
    } else {
      h.forUser = true;
      if (h.state !== "answered") h.state = "open";
    }
    await rt.store.saveExchanges(fd);
    if (!waitsOn(task, h)) return null;
    const member = { task: q.task, id: q.id, revision: q.revision };
    const prior = list(rt, fd).find(
      (c) =>
        c.from.kind === "held" &&
        c.from.owner === q.owner &&
        (c.from.held === q.id ||
          c.members?.some((m) => m.id === q.id) ||
          (operation &&
            c.operation === operation &&
            (c.state === "open" || (c.chosen && since && since <= c.chosen.at)))),
    );
    if (prior) {
      if (prior.members && !prior.members.some((m) => m.id === q.id)) {
        prior.members.push(member);
        await rt.store.saveExchanges(fd);
      }
      return null;
    }
    const options: ChoiceOption[] =
      d.type === "approval"
        ? APPROVAL_OPTIONS.map((label) => ({ label }))
        : d.type === "step"
          ? [{ label: STEP_DONE }]
          : optionList(d.options ?? [], d.action);
    // AGT-519: an approval card says what it approves in one clean line; the
    // whole command is the card's detail (never cut at 200/600 characters).
    // AGT-651 (D-273): post immediately with summaryState "pending"; the explainer
    // patches the plain-language summary asynchronously outside the store lock.
    const approval =
      d.type === "approval" && d.approval
        ? {
            ...d.approval,
            ...(d.approval.summary || d.approval.summaryState
              ? {}
              : { summaryState: "pending" as const }),
          }
        : undefined;
    return await postChoice(rt, fd, {
      operation,
      members: [member],
      question: approval ? firstLine(r.text) : questionLine(r.text),
      ...(approval ? { detail: approval, detailFullFile: d.approvalFile } : {}),
      options,
      action: d.type === "question" ? d.action : undefined,
      from: { kind: "held", held: q.id, owner: q.owner, task: q.task },
      eventKey: `choice:${fd}:${q.id}`,
      typed: d.type !== "approval",
      head: `${ownerName}${title ? ` · ${title}` : ""}`,
    });
  });
  if (posted?.detail?.summaryState === "pending") {
    scheduleApprovalExplain(rt, fd, posted.id, { taskTitle: title, ownerName });
  }
  if (posted && task)
    await rt.notify(fd, task, d.approval ? firstLine(r.text) : r.text, "needs_you", {
      key: `${fd}:desk:${q.id}`,
    });
}

/**
 * AGT-504 (D-100) §4.4: first answer wins and settles every copy. A card at a
 * front desk whose work no longer waits on its id closes, and so does the
 * desk's record. Inside `slug`'s queue (reconcile, and after any settle).
 */
export async function closeDeskCards(rt: Runtime, slug: string): Promise<void> {
  const ex = rt.store.get(slug)?.exchanges;
  if (!ex) return;
  let changed = false;
  for (const h of ex.questions ?? []) {
    if (!h.forUser || h.state !== "open") continue;
    const task = rt.store.get(h.owner)?.tasks.tasks.find((t) => t.ref === h.task);
    // Its question entry in the owner's chat settles first, before the work moves on.
    const entryId = task?.needsYou?.entryId;
    const settled = entryId ? rt.store.entry(h.owner, entryId) : undefined;
    if (
      waitsOn(task, h) &&
      task?.needsYou?.atDesk === slug &&
      !(settled?.kind === "task" && settled.settled)
    )
      continue;
    h.state = "settled";
    changed = true;
  }
  if (changed) await rt.store.saveExchanges(slug);
  for (const c of ex.choices ?? []) {
    if (c.state !== "open" || c.from.kind !== "held") continue;
    if (c.members && selectMember(rt, slug, c)) continue;
    const { held: id, owner, task: ref } = c.from;
    const h = (ex.questions ?? []).find((x) => x.id === id);
    if (!h?.forUser || h.state === "open") continue;
    // The work went on past this id: it was answered elsewhere; otherwise it is no longer needed.
    const task = rt.store.get(owner)?.tasks.tasks.find((t) => t.ref === ref);
    const qEntry = task?.needsYou?.questionId === id ? task.needsYou.entryId : undefined;
    const e = qEntry ? rt.store.entry(owner, qEntry) : undefined;
    const answered =
      (e?.kind === "task" && e.settled?.how === "answered") ||
      (!!task && task.needsYou?.questionId !== id && !["stopped", "failed"].includes(task.state));
    await setState(rt, slug, c, answered ? "answered-in-text" : "closed");
  }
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

/** Keep the full question in history. */
function questionLine(text: string): string {
  return text.trim();
}

/** An approval card's summary: the first line of its text (cardDetail's head). */
function firstLine(text: string): string {
  return clipWords(text.trim().split("\n")[0] ?? "", 600);
}

/**
 * AGT-519 (D-109): the whole command of an approval card whose text is past
 * the inline budget, for the card's «Show full command». Only the file the
 * record names, and only inside the plugin's handoff folder. A read.
 */
export async function readChoiceDetail(
  rt: Runtime,
  slug: string,
  choiceId: string,
): Promise<{ ok: true; command: string } | { ok: false; expired?: true; status: number }> {
  const c = choiceOf(rt, slug, choiceId);
  if (!c?.detail) return { ok: false, status: 404 };
  if (!c.detail.truncated) return { ok: true, command: c.detail.command ?? c.detail.details ?? "" };
  const file = c.detailFullFile;
  const root = `${resolve(rt.store.root)}-handoffs${sep}`;
  if (!file || !resolve(file).startsWith(root)) return { ok: false, expired: true, status: 410 };
  try {
    const text = await readFile(resolve(file), {
      encoding: "utf8",
      flag: constants.O_RDONLY | constants.O_NOFOLLOW,
    });
    return { ok: true, command: text };
  } catch {
    return { ok: false, expired: true, status: 410 };
  }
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
  const hit = items.filter((i) => i === c.action);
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

/** AGT-559: the exact action the tap behind this message approved, if it is a consent. A read. */
export function approvedStepOf(
  rt: Runtime,
  src: { agent: string; entryId: string } | null,
): string | null {
  const c = tapOf(rt, src);
  if (!c?.action || c.state !== "chosen" || !c.chosen) return null;
  return c.options[c.chosen.option]?.consent ? c.action : null;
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
    if (!c || c.usedFor) throw new Error("This approval has already been claimed or is missing.");
    c.usedFor = useKey;
    await rt.store.saveExchanges(agent);
  });
}
