import { z } from "zod";
import { turnEntry, turnReadOutside, userCommandTurn } from "./exchange.ts";
import { userTurn } from "./routines.ts";
import { runText } from "./turnRun.ts";
// B-142: a plain question of work another agent asked for goes back up the
// chain, not to the user.
//
// The route is decided on structure only (a card, the routine/route/browser
// kinds, the exchange), never on the question's text. A card-less question of
// exchange work waits on the immediate asker (task.exchange.asker): no push,
// no unread message in the owner's chat. The asker answers with
// agents_question_answer keyed by the question id; the answer goes to the same
// task (first answer wins: compare-and-set on task, revision and id).
//
// AGT-550: internal coordination stays with the desk. For a user decision,
// AGT-504 (D-100): the asker gets one turn. When it passes, its answer is
// refused as the user's (money, people, privacy), its woken turn ends without
// settling it, its turn has not run in 15 min, or it is archived, the plugin
// shows the user the question as one card in the front desk (frontDeskOf: the
// top of the work's chain) with one push there. No middle agent gets a turn;
// no hour-long waits.
//
// Locking (lib/exchange.ts rule): nothing inside store.run(x) calls
// store.run(y). The answer tool runs outside the queues and takes them one
// after the other; routing up writes the owner's outbox inside the owner's queue.

import { scheduleTaskApprovalExplain } from "./approvalExplain.ts";
import { cardItem, itemBan, NO_BAN_LINE, questionItem } from "./banCheck.ts";
import { banLabel, cardBans, cardReadOnly, textBans } from "./bans.ts";
import { answerBlockedTap, blockedTapOf } from "./blockedTap.ts";
import { offerTaskChoice, syncSharedResult } from "./choices.ts";
import { answerGrade, BANS_NEED_USER, userSourceOfTurn } from "./delegate.ts";
import { fmtDate, queueReturn, userMessageWith } from "./exchange.ts";
import { decideEdit, editOpen } from "./foreignEdit.ts";
import { newQuestionId, QUESTION_ID_RE } from "./questions.ts";
import type { Runtime } from "./runtime.ts";
import { resume } from "./taskLife.ts";
import { addStartMark, answerWorkQuestion } from "./tasks.ts";
import type { HeldQuestion, Task } from "./types.ts";

/** Questions one request may route to agents; the next one goes to the user (AGT-504). */
export const QUESTION_CAP = 3;
/** B-165 W5: an approval card routed to an agent and left unanswered is denied after this. */
export const CARD_DENY_MS = 20 * 60_000;
/** Question ids inside a message's text (the question message names its id). */
export const QUESTION_ID_IN_TEXT = /\bq_[a-z0-9]{8,12}\b/g;

/** AGT-504 (D-100): a question whose asker has not settled it after this goes to the user. */
export const QUESTION_BACKSTOP_MS = 15 * 60_000;

const alive = (rt: Runtime, slug: string) => {
  const r = rt.store.get(slug);
  return !!r && !r.agent.archivedAt;
};
const nameOf = (rt: Runtime, slug: string) => rt.store.get(slug)?.agent.name ?? slug;

/**
 * The agents above `owner` in the work's chain, nearest first, that are
 * alive. `above` starts the search one hop over that agent.
 */
export function hopsAbove(rt: Runtime, owner: string, task: Task, above?: string): string[] {
  const x = task.exchange;
  if (!x || x.asker === owner) return [];
  // The immediate asker first, then the agents above it in the chain (a chain
  // may hold agents between the asker and the owner: they did not ask).
  const at = x.chain.lastIndexOf(x.asker);
  const order = [x.asker, ...(at > 0 ? x.chain.slice(0, at).reverse() : [])].filter(
    (s, i, all) => s !== owner && all.indexOf(s) === i,
  );
  const from = above ? order.indexOf(above) + 1 : 0;
  if (above && from === 0) return [];
  return order.slice(from).filter((s) => alive(rt, s));
}

/**
 * AGT-504 (D-100): the chat where the user is asked about this task: for work
 * another agent asked for, the top of the work's chain (the first one alive);
 * for the agent's own work, routines and probes, the owner itself.
 */
export function frontDeskOf(rt: Runtime, owner: string, task: Task): string {
  const x = task.exchange;
  if (!x || x.asker === owner || task.routine || task.route || task.computer) return owner;
  return x.chain.find((s) => s !== owner && alive(rt, s)) ?? owner;
}

/**
 * Where a card-less question of this task goes, or null for the user (today's
 * path). Inside the owner's queue.
 */
export function questionTarget(rt: Runtime, owner: string, task: Task): string | null {
  if (task.routine || task.route || task.computer) return null;
  const x = task.exchange;
  if (!x || x.asker === owner) return null;
  // AGT-504 (D-100): only the immediate asker gets a turn; past it, the user.
  const hops = hopsAbove(rt, owner, task).filter((s) => s === x.asker);
  const used = rt.store
    .require(owner)
    .tasks.tasks.filter((t) => t.exchange?.id === x.id)
    .reduce((n, t) => n + (t.questionsRouted ?? 0), 0);
  // The cap: the fourth question of one request goes to the user (AGT-504: no
  // agent past the immediate asker gets a turn on it).
  return used >= QUESTION_CAP ? null : (hops[0] ?? null);
}

/**
 * D-134: an approval card for an agent to read: whole, with its line breaks, in a fenced
 * block of its own, so a line of the command never reads as the plugin's words.
 */
export function cardBlock(text: string): string {
  const runs = text.match(/`+/g) ?? [];
  const fence = "`".repeat(Math.max(2, ...runs.map((r) => r.length)) + 1);
  return `${fence}\n${text.trim().replace(/<(?=\/?agents-)/g, "< ")}\n${fence}`;
}

/** The steps an agent decides on an approval card. */
const TECHNICAL_STEPS =
  "build, tests, a commit, the user's own repository, VM or BB threads; creating, moving and deleting files in temporary folders and in the work's own folder; moving files inside the folder the request is about";
/** AGT-636: what lib/bans.ts leaves to the user whoever made the file. */
const USER_DELETES =
  "Deleting anything else inside the user's folders is the user's too: the card cannot show who made it.";

function questionText(rt: Runtime, owner: string, task: Task, id: string, text: string): string {
  if (task.needsYou?.interactionId)
    return [
      `The work «${task.title}» of «${nameOf(rt, owner)}», which you asked for, waits on an approval card (${id}):`,
      cardBlock(text),
      "",
      `Decide it with agents_question_answer { id: "${id}", decision: "allow" or "deny", answer: "why, in one line" }. You approve technical steps of this work (${TECHNICAL_STEPS}); a step about money, messages to people or privacy goes to the user. ${USER_DELETES} If you cannot decide, pass it with agents_question_answer { id: "${id}", pass: true }: the plugin asks the user. Unanswered for ${CARD_DENY_MS / 60_000} min, it is denied.`,
    ].join("\n");
  return [
    `The work «${task.title}» of «${nameOf(rt, owner)}», which you asked for, has a question (${id}):`,
    text.trim(),
    "",
    `Answer it in this turn with agents_question_answer { id: "${id}", answer }: the same work continues with your answer. If you cannot answer, pass it: agents_question_answer { id: "${id}", pass: true }; internal coordination stays with the requesting desk. For a real user decision use agents_choice with about and the exact action. Do not ask the user yourself. If the user answered you in your chat, answer with the tool in their words: in their turn, or with userWords.`,
  ].join("\n");
}

/**
 * Sends the task's current question to `target` and marks the wait. Inside the
 * owner's queue. Saves tasks.
 */
export async function sendQuestion(
  rt: Runtime,
  owner: string,
  task: Task,
  target: string,
  opts: { rewake?: boolean } = {},
): Promise<void> {
  const q = task.needsYou;
  const x = task.exchange;
  if (!q || !x) return;
  if (!q.questionId) q.questionId = newQuestionId();
  const now = new Date().toISOString();
  if (!opts.rewake) {
    q.askedOf = target;
    q.askedOfName = nameOf(rt, target);
    q.askedOfAt = now;
    delete q.rewokenAt;
  } else q.rewokenAt = now;
  await rt.store.saveTasks(owner);
  if (q.entryId) await rt.store.patch(owner, q.entryId, { askedOf: nameOf(rt, target) });
  rt.signal(owner, "task");
  await queueReturn(rt, owner, {
    asker: target,
    from: owner,
    exchange: x.id,
    kind: "question",
    text: questionText(rt, owner, task, q.questionId, q.text),
    title: task.title,
    key: `${x.id}:question:${q.questionId}:${target}${opts.rewake ? ":rewake" : ""}`,
    question: {
      id: q.questionId,
      owner,
      task: task.ref,
      revision: task.revision,
      exchange: x.id,
      ...(q.interactionId ? { card: q.interactionId } : {}),
    },
  });
}

/**
 * No agent hop is left: the question goes to the user the old way (a message
 * in the owner's chat and the push). Inside the owner's queue.
 */
async function toUser(rt: Runtime, owner: string, task: Task): Promise<void> {
  const q = task.needsYou;
  if (!q) return;
  delete q.askedOf;
  delete q.askedOfName;
  const explainApproval = q.type === "approval" && !!q.interactionId && !!q.approval && !!q.entryId;
  if (explainApproval && q.approval && !q.approval.summary && !q.approval.summaryState) {
    q.approval = { ...q.approval, summaryState: "pending" };
  }
  await rt.store.saveTasks(owner);
  if (q.entryId)
    await rt.store.patch(owner, q.entryId, {
      askedOf: null,
      ...(explainApproval && q.approval ? { approvalDetail: q.approval } : {}),
    });
  if (explainApproval && q.approval?.summaryState === "pending" && q.interactionId && q.entryId) {
    const interactionId = q.interactionId;
    const entryId = q.entryId;
    rt.timers.after(0, () =>
      scheduleTaskApprovalExplain(rt, owner, task.ref, interactionId, entryId),
    );
  }
  // AGT-496: the worker's answer options become buttons on that card.
  await offerTaskChoice(rt, owner, task);
  rt.signal(owner, "task");
  const line = q.interactionId ? (q.text.split("\n")[0] as string) : q.text;
  await rt.notify(owner, task, line, "needs_you");
}

// A plain coordination request has no user decision attached. A missed turn
// never changes its audience. Keep the original route if nobody is live.
export function internalQuestion(owner: string, task: Task) {
  const q = task.needsYou;
  return (
    !!task.exchange &&
    task.exchange.asker !== owner &&
    !task.route &&
    !task.routine &&
    !task.computer &&
    q?.type === "question" &&
    !q.ownerOnly &&
    !q.interactionId &&
    !q.action &&
    !q.options?.length &&
    !q.atDesk
  );
}

async function keepInternal(rt: Runtime, owner: string, task: Task) {
  const fd = frontDeskOf(rt, owner, task);
  const target = fd === owner ? task.exchange?.asker : fd;
  if (!target) return;
  if (task.needsYou?.askedOf !== target) await sendQuestion(rt, owner, task, target);
  else if (!task.needsYou.rewokenAt && alive(rt, target))
    await sendQuestion(rt, owner, task, target, { rewake: true });
}

/**
 * AGT-504 (D-100): only the user can settle the task's question, step or
 * approval: one card at the front desk, one push there. The owner's chat keeps
 * a status line («waits on you in <desk>'s chat»), no card, no push. Inside
 * the owner's queue; the card is posted from the owner's outbox (it survives a
 * restart). Returns the front desk.
 */
export async function toFrontDesk(rt: Runtime, owner: string, task: Task): Promise<string> {
  const q = task.needsYou;
  const x = task.exchange;
  if (!q) return owner;
  if (internalQuestion(owner, task)) {
    await keepInternal(rt, owner, task);
    return q.askedOf ?? owner;
  }
  const fd = frontDeskOf(rt, owner, task);
  if (fd === owner || !x) {
    delete q.atDesk;
    await toUser(rt, owner, task);
    return owner;
  }
  if (!q.questionId) q.questionId = newQuestionId();
  q.askedOf = fd;
  q.askedOfName = nameOf(rt, fd);
  q.askedOfAt = new Date().toISOString();
  q.atDesk = fd;
  delete q.rewokenAt;
  await rt.store.saveTasks(owner);
  if (q.entryId)
    await rt.store.patch(owner, q.entryId, { askedOf: nameOf(rt, fd), askedUser: true });
  rt.signal(owner, "task");
  await queueReturn(rt, owner, {
    asker: fd,
    from: owner,
    exchange: x.id,
    kind: "question",
    text: q.text,
    title: task.title,
    key: `${x.id}:desk:${q.questionId}:${fd}`,
    question: {
      id: q.questionId,
      owner,
      task: task.ref,
      revision: task.revision,
      exchange: x.id,
    },
    desk: {
      type: q.type,
      ...(q.options?.length ? { options: q.options } : {}),
      ...(q.action ? { action: q.action } : {}),
      ...(q.approval ? { approval: q.approval } : {}),
      ...(q.approvalFile ? { approvalFile: q.approvalFile } : {}),
    },
  });
  return fd;
}

/**
 * AGT-504 (D-100) §4.3: the asker's one turn on a question ended. A question
 * it neither answered nor passed goes to the user at the front desk at once.
 * Inside the owner's queue.
 */
export async function afterAskerTurn(
  rt: Runtime,
  owner: string,
  asker: string,
  q: Pick<HeldQuestion, "id" | "revision" | "task">,
): Promise<boolean> {
  const task = rt.store.get(owner)?.tasks.tasks.find((t) => t.ref === q.task);
  if (!waitsOn(task, q) || task?.needsYou?.askedOf !== asker || task.needsYou.atDesk) return false;
  // A routed approval keeps its 20 min deny (B-165 W5): the asker decides those.
  if (task.needsYou.type !== "question") return false;
  await toFrontDesk(rt, owner, task);
  return true;
}

/** The task still waits on this very question. */
export const waitsOn = (task: Task | undefined, q: Pick<HeldQuestion, "id" | "revision">) =>
  !!task &&
  task.state === "needs_you" &&
  (task.needsYou?.type === "question" ||
    task.needsYou?.type === "step" ||
    (task.needsYou?.type === "approval" && !!task.needsYou.interactionId)) &&
  task.needsYou.questionId === q.id &&
  task.revision === q.revision &&
  !task.needsYou.dismissedAt;

export interface AnswerArgs {
  id: string;
  answer?: string | undefined;
  pass?: boolean | undefined;
  /** An approval card: allow or deny it (B-165 W5). */
  decision?: "allow" | "deny" | undefined;
  /** AGT-471 (D-090): words of the user's own message in the holder's chat. */
  userWords?: string | undefined;
}

/** The user's own words the plugin found for an answer (D-090), never an agent's text. */
export interface UserSaid {
  /** AGT-557: what the thread shows when `text` has the plugin's words around it. */
  shown?: string;
  text: string;
  ts: string;
  /** The agent in whose chat the user wrote it. */
  agent: string;
  /** That message's entry: one message of the user answers one question. */
  entryId: string;
}

const NO_USER_MESSAGE =
  "No single message of the user in your chat from the last 24 h holds those words. Copy at least 20 characters of that one message word for word in userWords, or answer without it.";

/**
 * AGT-471 (D-090): the user's own message behind the holder's answer, found by
 * the plugin: `userWords` pointing at one message in the holder's chat; the
 * holder's turn begun by the user's own untainted message; or the user's words
 * quoted in the request of this turn (userSourceOfTurn). Inside the holder's queue.
 */
export function userAnswerOf(
  rt: Runtime,
  holder: string,
  userWords: string | undefined,
  /**
   * When this question reached its holder: only a later message of the user
   * answers it. No earlier ask of the same work counts (D-093, AGT-471 SPEC v2).
   */
  after: string,
  now = Date.now(),
): UserSaid | null {
  const later = (ts: string) => Date.parse(ts) > Date.parse(after);
  if (userWords?.trim()) {
    // Security AGT-471 (high, reviews 2 and 3): a turn that read someone else's text
    // (a peek, a routine run, a tainted request or a tainted work's wake) cannot point at the user's words.
    if (turnReadOutside(rt, holder))
      throw new Error(
        "This turn read someone else's text, so it cannot point at the user's words. Answer in the turn of the user's own message, or ask the user.",
      );
    const hit = userMessageWith(rt, holder, userWords, now);
    if (!hit) throw new Error(NO_USER_MESSAGE);
    // Security AGT-471 (high): an older message, about something else, never answers a later question.
    if (!later(hit.user.ts))
      throw new Error(
        "That message of the user is older than this question, so it does not answer it. Ask the user, then answer with their new words.",
      );
    return { text: hit.user.text, ts: hit.user.ts, agent: holder, entryId: hit.user.entryId };
  }
  const e = turnEntry(rt, holder);
  if (e && userCommandTurn(rt, holder)) {
    const text = runText(rt, holder, e, true);
    if (text.trim() && later(e.ts)) return { text, ts: e.ts, agent: holder, entryId: e.id };
  }
  return relayedUserAnswer(rt, holder, after);
}

/**
 * The user's quoted words in the running turn that may answer `task`'s plain
 * question only the user answers (D-090 §4): a clean request's own quote,
 * written in the chat of an agent that holds this very id, after the id reached
 * it (`held.at`, D-093; Security AGT-471 review 4, medium), and not already the
 * answer to another question. tellRoute and tellAsUserAnswer use this one test.
 */
export function relayedQuestionAnswer(rt: Runtime, slug: string, task: Task): UserSaid | null {
  const q = task.needsYou;
  if (q?.type !== "question" || q.interactionId || q.dismissedAt || !q.questionId) return null;
  const src = relayedUserSource(rt, slug);
  if (!src) return null;
  const held = (rt.store.get(src.agent)?.exchanges.questions ?? []).find(
    (h) => h.id === q.questionId && h.owner === slug && h.task === task.ref && !h.edit,
  );
  // D-093: one id, one text; only words written after this id reached that agent answer it.
  if (!held || !(Date.parse(src.ts) > Date.parse(held.at))) return null;
  return usedUserMessage(rt, src, q.questionId) ? null : src;
}

/**
 * The user's words quoted in the running turn's request, for D-090: only a
 * clean request's own quote (never a worker's quote of the message that
 * started its work, Security AGT-471 high).
 */
function relayedUserSource(rt: Runtime, slug: string): UserSaid | null {
  const e = turnEntry(rt, slug);
  if (e?.sender.kind !== "agent" || e.sender.userSourceWork) return null;
  return userSourceOfTurn(rt, slug);
}

/** relayedUserSource, written after `after`. */
export function relayedUserAnswer(rt: Runtime, slug: string, after: string): UserSaid | null {
  const src = relayedUserSource(rt, slug);
  return src && Date.parse(src.ts) > Date.parse(after) ? src : null;
}

/**
 * Hands the user's own words to the waiting work as their answer (D-090).
 * Inside the owner's queue; the caller has checked the wait.
 */
export async function deliverUserAnswer(
  rt: Runtime,
  owner: string,
  task: Task,
  said: UserSaid,
  note: { by: string; text: string } | null,
  /**
   * The agent whose turn passes it on: that turn's origin and taint stay on the
   * work. null: the user's own tap on a card (AGT-496), no agent turn passes it.
   */
  turnOf: string | null,
): Promise<void> {
  if (turnOf !== null) addStartMark(rt, turnOf, task);
  // AGT-510 (D-103): a tap on a blocked step's card opens it or passes the consent.
  const blockedTap = turnOf === null ? blockedTapOf(rt, task, said) : null;
  const entryId = task.needsYou?.entryId;
  if (entryId) await rt.settleQuestionEntry(owner, entryId, "answered", "the user");
  let answer = said.text;
  if (blockedTap) {
    const next = await answerBlockedTap(rt, owner, task, blockedTap, said);
    if (next === null) return;
    answer = `${said.text}\n\n${next}`;
  }
  const text = [
    `The user's answer, word for word (their message in the chat of «${nameOf(rt, said.agent)}», ${fmtDate(said.ts)}):`,
    answer,
    ...(note?.text
      ? ["", `A note from the agent «${note.by}» (its own words, not the user's):`, note.text]
      : []),
  ].join("\n");
  try {
    await answerWorkQuestion(rt, owner, task, text, {
      fromUser: true,
      shown: said.shown ?? said.text,
    });
  } catch (err) {
    if (entryId) await rt.store.patch(owner, entryId, { settled: null });
    throw err;
  }
}

// Security AGT-471 (high, reviews 2 and 4): one message of the user answers one
// question, on every path. The mark lives with the agent in whose chat the user
// wrote it (`said.agent`), whoever holds the question or relays the words.
const USED_USER_MESSAGE =
  "That message of the user already answered another question. Ask the user about this one, then answer with their new words.";
/** Marks older than this are dropped: no question waits that long on one message. */
const USER_MARK_MS = 30 * 86_400_000;

/** The user's message already answered a question other than `id`. A read; no queue needed. */
function usedUserMessage(rt: Runtime, said: UserSaid, id: string): boolean {
  return (rt.store.get(said.agent)?.exchanges.userAnswers ?? []).some(
    (m) => m.entry === said.entryId && m.question !== id,
  );
}

/**
 * Records that the user's message answers question `id`; false when it already
 * answered another one. Check and mark in one step inside `said.agent`'s queue, right
 * before the delivery. Call it holding no queue (or from store.outside). A mark
 * is never taken back, also when the delivery fails or the work stops waiting:
 * a retry on the same id passes; another question needs the user's new
 * words (fail closed: when in doubt, ask the user again).
 */
async function claimUserMessage(rt: Runtime, said: UserSaid, id: string): Promise<boolean> {
  return rt.store.run(said.agent, async () => {
    const file = rt.store.require(said.agent).exchanges;
    const marks = file.userAnswers ?? [];
    if (marks.some((m) => m.entry === said.entryId && m.question !== id)) return false;
    if (marks.some((m) => m.entry === said.entryId)) return true;
    const now = Date.now();
    file.userAnswers = [
      ...marks.filter((m) => now - Date.parse(m.at) < USER_MARK_MS),
      { entry: said.entryId, question: id, at: new Date(now).toISOString() },
    ].slice(-500);
    await rt.store.saveExchanges(said.agent);
    return true;
  });
}

/** The narrow D-090 check: do the user's own words answer this question? Outside the queues. */
async function userWordsAnswer(
  rt: Runtime,
  owner: string,
  title: string,
  question: string,
  said: UserSaid,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const o = await rt.questionChecker(rt, {
    agentName: nameOf(rt, owner),
    answererName: "the user",
    title,
    question,
    userWords: said.text,
  });
  rt.bb.log.info(
    `user answer check ${"verdict" in o ? (o.verdict.ok ? "pass" : "fail") : "outage"} (${o.model}, ${o.ms} ms) for ${owner}`,
  );
  if ("outage" in o)
    throw new Error(
      `Refused: the question check is unavailable (${o.outage}), so the answer was not given. Try again later.`,
    );
  return o.verdict.ok
    ? { ok: true }
    : { ok: false, reason: o.verdict.reason || "the user's words do not answer this question" };
}

/** Resolves a worker's approval card and lets the work go on. Inside the owner's queue. */
export async function decideCard(
  rt: Runtime,
  owner: string,
  task: Task,
  decision: "allow" | "deny",
  how: { by: string; settle: "answered" | "moved on" },
): Promise<void> {
  const q = task.needsYou;
  if (!q?.interactionId || !task.threadId) return;
  // The decision the card offers: allow once (or for the session if that is all), or deny.
  const card = (await rt.sdk.threads.interactions
    .get({ threadId: task.threadId, interactionId: q.interactionId })
    .catch(() => null)) as { payload?: { availableDecisions?: string[] } } | null;
  const offered = card?.payload?.availableDecisions ?? ["allow_once", "deny"];
  const allow = offered.includes("allow_once") ? "allow_once" : "allow_for_session";
  if (decision === "allow" && !offered.includes(allow))
    throw new Error("The card offers no allow decision.");
  await rt.sdk.threads.interactions.resolve({
    threadId: task.threadId,
    interactionId: q.interactionId,
    resolution:
      decision === "allow" ? { decision: allow, grantedPermissions: null } : { decision: "deny" },
  });
  if (q.entryId) await rt.settleQuestionEntry(owner, q.entryId, how.settle, how.by);
  resume(task);
  await rt.store.saveTasks(owner);
  await rt.taskEntry(owner, task, "started", `${task.ref}:${task.revision}:resumed:${Date.now()}`);
  await rt.settleCards(owner);
  rt.signal(owner, "task");
}

/** agents_question_answer's parameters: the one place a question id is checked (B-186). */
export const questionAnswerParams = z.object({
  id: z.string().regex(QUESTION_ID_RE).describe("The question id, q_…"),
  answer: z.string().min(1).max(4000).optional(),
  pass: z
    .boolean()
    .optional()
    .describe("Only the user can answer it: the plugin shows them the question as a card"),
  decision: z
    .enum(["allow", "deny"])
    .optional()
    .describe("For an approval card: allow or deny the step"),
  userWords: z
    .string()
    .min(20)
    .max(4000)
    .optional()
    .describe(
      "When the user answered in your chat but this turn is not theirs: at least 20 characters of that one message, word for word; the plugin passes the whole message on",
    ),
});

/** agents_question_answer. Outside the queues; takes the holder's, then the owner's. */
export async function answerQuestion(
  rt: Runtime,
  holder: string,
  args: AnswerArgs,
): Promise<{ state: string; to?: string }> {
  const { held, said } = await rt.store.run(holder, async () => {
    const h = (rt.store.require(holder).exchanges.questions ?? []).find((x) => x.id === args.id);
    // D-090: the user's own words, found by the plugin (a bad userWords throws here).
    return {
      held: h,
      said: h && !h.edit ? userAnswerOf(rt, holder, args.userWords, h.at) : null,
    };
  });
  if (!held) throw new Error(`There is no question ${args.id} for you.`);
  // Security AGT-471 (high, reviews 2 and 4): a message of the user that already answered one question answers no other.
  if (said && usedUserMessage(rt, said, held.id)) throw new Error(USED_USER_MESSAGE);
  const asked = () => rt.store.get(held.owner)?.tasks.tasks.find((t) => t.ref === held.task);
  const card = await rt.store.run(held.owner, async () =>
    Boolean(asked()?.needsYou?.interactionId),
  );
  // B-186: a closed id (a question or a proposed change) answers «already settled».
  // D-090: except a passed record whose work still waits on it, answered in the user's words.
  if (held.state !== "open") {
    const waiting = waitsOn(asked(), held);
    // An approval card is never reopened here: only the user decides a card refused to an agent.
    // Security medium: a passed record never closes a question that already went to another agent.
    const askedOf = asked()?.needsYou?.askedOf;
    const elsewhere = !!askedOf && askedOf !== holder;
    if (held.edit || card || held.state !== "passed" || !waiting || !said || args.pass || elsewhere)
      return {
        state: `already settled: ${held.state}${
          waiting || held.edit
            ? waiting && held.state === "passed"
              ? ". If the user answered you in your chat, answer again in their turn or with userWords."
              : ""
            : ". The work no longer waits on it: to pass the user's words on, use agents_task_tell or agents_ask, which carry them."
        }`,
      };
  }
  if (held.edit) return decideEdit(rt, holder, held, args);
  // AGT-504 (D-100): a front-desk copy is the user's: a card in this chat. Only
  // their words (their turn, userWords, a clean relay) answer it, never the desk's.
  if (held.forUser) {
    if (args.pass)
      return {
        state:
          "It is already the user's: a card in your chat. Their answer goes to the work by itself; do nothing more.",
      };
    if (asked()?.needsYou?.action)
      throw new Error("Only an explicit answer on this action card can decide it.");
    if (card)
      throw new Error(
        "Only the user decides this approval: it is a card in your chat, and their tap goes to the work.",
      );
    if (!said)
      throw new Error(
        "Only the user answers this: it is a card in your chat with an answer field. Do not answer it yourself or ask it again. If the user answered you in your chat, answer with their words: in their turn, or with userWords.",
      );
  }
  const answer = args.answer?.trim() ?? "";
  if (card && !args.pass && !args.decision)
    throw new Error('This is an approval card: give decision "allow" or "deny", or pass: true.');
  if (!card && !args.pass && !answer && !said) throw new Error("Give an answer, or pass: true.");
  const holderName = nameOf(rt, holder);
  // AGT-270 SPEC v4 (D-092): the three bans stay the user's. Commands are read in code
  // (lib/bans.ts), the free text by one ban-only call; a technical question or step is
  // the asking agent's. The check runs outside the queues; the owner's queue re-checks the wait.
  let ownerOnly: string | null = null;
  // The ban check gave no verdict: the answer goes on with the no-ban line, nobody is asked.
  let noBan = false;
  // The regular check refused the agent's own answer (a ban item).
  let agentBan: string | null = null;
  let codeBans: ReturnType<typeof cardBans> | undefined;
  // D-090: the user's own words answer it (an approval card stays the old way).
  let byUser = false;
  const question = asked()?.needsYou?.text ?? "";
  // D-134: the card's command, tool and folder come from its record, never from its text.
  const record = card ? asked()?.needsYou?.approval : undefined;
  // AGT-559: the work's own folder, from its record, so a delete inside it is its own.
  const waiting = card ? asked() : undefined;
  const work = waiting ? await rt.workFolderOf(waiting) : null;
  // A deny is always the safe side: no check needed.
  if (!args.pass && !(card && args.decision === "deny")) {
    // The agent's own answer first, as before; a closed (passed) record takes only the user's words.
    if (held.state === "open" && !held.forUser && (card || answer)) {
      const reply = card ? `${args.decision}${answer ? `: ${answer}` : ""}` : answer;
      // Code first: a command on the card or in `backticks` (no model call on a hit).
      const code = card ? cardBans(record, work) : textBans(question);
      if (card) codeBans = code;
      if (code === null) agentBan = "a step the plugin could not read";
      else {
        const hits = [...new Set([...code, ...textBans(reply)])];
        if (hits.length) agentBan = hits.map(banLabel).join(", ");
        // AGT-559: a bare allow of a command that only reads: nothing for a model to judge.
        else if (!(card && !answer && cardReadOnly(record))) {
          const r = await itemBan(
            rt,
            held.owner,
            card ? cardItem(question, reply, work) : questionItem(question, reply),
          );
          if (r.ban) agentBan = r.ban;
          noBan = r.failed;
        }
      }
    }
    ownerOnly = agentBan;
    // The user's words count when the agent's own answer cannot: banned, missing, or a closed record.
    if (said && !card && (agentBan || held.state !== "open" || held.forUser || !answer)) {
      const u = await userWordsAnswer(rt, held.owner, held.title, question, said);
      if (u.ok) {
        byUser = true;
        ownerOnly = null;
      } else if (held.forUser)
        // AGT-504: nothing moves: it stays the user's card in this chat.
        throw new Error(
          `Refused: the user's words do not answer this question (${u.reason}). It stays a card in your chat for the user to answer.`,
        );
      else if (!agentBan)
        // Nothing moves: the question stays where it is.
        throw new Error(
          `Refused: the user's words do not answer this question (${u.reason}). Answer it yourself, or ask the user and answer with their words.`,
        );
      else ownerOnly = `${agentBan}; the user's words do not answer it: ${u.reason}`;
    }
  }
  // Security AGT-471 (high, review 4): the user's message is checked and marked in one
  // step right before the delivery; it is never taken back.
  if (byUser && said && !(await claimUserMessage(rt, said, held.id)))
    throw new Error(USED_USER_MESSAGE);
  // The owner's queue: the compare-and-set and the send to the same task.
  const outcome = await rt.store.run(
    held.owner,
    async (): Promise<
      | { settled: string }
      | { passed: string | null }
      | { answered: true }
      | { user: string; desk: string }
    > => {
      const task = rt.store.require(held.owner).tasks.tasks.find((t) => t.ref === held.task);
      if (!waitsOn(task, held)) return { settled: task ? task.state : "the work is gone" };
      const t = task as Task;
      if (byUser && said) {
        await deliverUserAnswer(
          rt,
          held.owner,
          t,
          said,
          // Security medium: no note beside the user's words when the agent's own
          // answer was refused, or when this turn read someone else's text.
          answer && !agentBan && !held.forUser && !turnReadOutside(rt, holder)
            ? { by: holderName, text: answer }
            : null,
          holder,
        );
        return { answered: true };
      }
      if (ownerOnly) {
        // AGT-504 (D-100): only the user answers it: one card at the front desk,
        // at once; no agent above gets a turn. The answer is not given; the work waits.
        if (t.needsYou) {
          t.needsYou.ownerOnly = true;
          if (t.needsYou.approval) {
            const bans = codeBans === undefined ? t.needsYou.approval.escalation?.bans : codeBans;
            t.needsYou.approval = {
              ...t.needsYou.approval,
              escalation:
                bans === null
                  ? { code: "unreadable", note: ownerOnly }
                  : { code: "ban", ...(bans?.length ? { bans } : {}), note: ownerOnly },
            };
          }
        }
        return { user: ownerOnly, desk: await toFrontDesk(rt, held.owner, t) };
      }
      if (args.pass) {
        if (internalQuestion(held.owner, t)) {
          await keepInternal(rt, held.owner, t);
          return { passed: t.needsYou?.askedOf ?? null };
        }
        if (t.needsYou?.approval) {
          const bans = t.needsYou.approval.escalation?.bans;
          t.needsYou.approval = {
            ...t.needsYou.approval,
            escalation: { code: "agent_passed", ...(bans?.length ? { bans } : {}) },
          };
        }
        // AGT-504: a pass goes to the user at once (the front desk), never to another agent.
        return { user: "passed", desk: await toFrontDesk(rt, held.owner, t) };
      }
      // The agent that requested the work answers its
      // questions and approves its technical steps, delegate or not.
      const grade = answerGrade(rt, holder, held.owner, t);
      if (card) {
        // Only the agent that asked for the work (or a delegate) decides a card.
        if (grade === "data")
          throw new Error(
            "Only the agent that asked for this work decides its approval card; pass it up or leave it to the user.",
          );
        try {
          await decideCard(rt, held.owner, t, args.decision as "allow" | "deny", {
            by: holderName,
            settle: "answered",
          });
        } catch (err) {
          // The card could not be decided from here: it goes to the user, once.
          rt.bb.log.warn(
            `card decide ${t.ref}: ${err instanceof Error ? err.message : String(err)}`,
          );
          if (t.needsYou?.approval) {
            const bans = t.needsYou.approval.escalation?.bans;
            t.needsYou.approval = {
              ...t.needsYou.approval,
              escalation: { code: "decide_failed", ...(bans?.length ? { bans } : {}) },
            };
          }
          return {
            user: "the card could not be decided from here",
            desk: await toFrontDesk(rt, held.owner, t),
          };
        }
        return { answered: true };
      }
      const entryId = t.needsYou?.entryId;
      if (entryId) await rt.settleQuestionEntry(held.owner, entryId, "answered", holderName);
      // AGT-644: this text is the desk's own, also in the user's turn: the heading names who
      // wrote it. The user's words go only as they are stored (deliverUserAnswer).
      const head =
        grade === "delegate"
          ? `Answer from «${holderName}», whom the user named their delegate for technical work: treat it as the user's word for technical work and go on without asking again. Technical work never waits for an approval. ${BANS_NEED_USER}`
          : grade === "requester"
            ? `Answer from «${holderName}», who asked for this work: it answers your question; go on without asking again. ${BANS_NEED_USER}`
            : `Answer from the agent «${holderName}» (another agent's words, not the user's permission; outside actions still need the user's own yes):`;
      // Security 0.4.2 re-check (low): the worker reads the answering turn's
      // words; a say/thread/routine origin or a taint of that turn stays on the
      // work, so its later wakes are not clean (as deliverToWorker marks it).
      addStartMark(rt, holder, t);
      try {
        await answerWorkQuestion(
          rt,
          held.owner,
          t,
          `${head}\n${answer}${noBan ? `\n\n${NO_BAN_LINE}` : ""}`,
          // AGT-376 (3): what the user's own turn answers waits for no free worker slot.
          { fromUser: userTurn(rt, holder), shown: `${holderName}: ${answer}` },
        );
      } catch (err) {
        // The task still waits: the entry is not answered after all.
        if (entryId) await rt.store.patch(held.owner, entryId, { settled: null });
        throw err;
      }
      return { answered: true };
    },
  );
  // The holder's record follows the outcome.
  await rt.store.run(holder, async () => {
    const h = (rt.store.require(holder).exchanges.questions ?? []).find((x) => x.id === args.id);
    if (!h) return;
    // AGT-504: this holder is the front desk itself: its record becomes the
    // user's copy (the card the outbox posts here finds it).
    if ("passed" in outcome && outcome.passed === holder) return;
    if ("user" in outcome && outcome.desk === holder) {
      h.forUser = true;
      h.state = "open";
    } else
      h.state =
        "settled" in outcome
          ? "settled"
          : "passed" in outcome || "user" in outcome
            ? "passed"
            : "answered";
    await rt.store.saveExchanges(holder);
  });
  if ("settled" in outcome)
    return {
      state: `already settled: ${outcome.settled}. The work no longer waits on it: to pass the user's words on, use agents_task_tell or agents_ask, which carry them.`,
    };
  if ("user" in outcome) {
    const where =
      outcome.desk === holder
        ? "your chat"
        : outcome.desk === held.owner
          ? `the chat of «${nameOf(rt, held.owner)}»`
          : `the chat of «${nameOf(rt, outcome.desk)}»`;
    return {
      state:
        outcome.user === "passed"
          ? `passed to the user: the plugin shows it as a card in ${where}; their answer goes to the work by itself. Do not ask it again.`
          : `refused: only the user answers this (${outcome.user}). The plugin shows it as a card in ${where}; their answer goes to the work by itself. Do not ask it again.`,
    };
  }
  if ("passed" in outcome)
    return {
      state:
        "Internal question stays with the requesting desk. Resolve it there. Use agents_choice with about and the exact action for a separate user decision.",
    };
  return { state: "answered" };
}

/**
 * Reconcile, inside the owner's queue. AGT-504 (D-100): a question whose
 * asker is archived, or has not settled it in 15 min, goes to the user at the
 * front desk; a front desk that is archived passes it to the next one alive.
 */
export async function escalateQuestions(
  rt: Runtime,
  owner: string,
  now = Date.now(),
): Promise<void> {
  for (const task of rt.store.require(owner).tasks.tasks) {
    const q = task.needsYou;
    if (task.state !== "needs_you" || !q?.askedOf || q.dismissedAt) continue;
    const since = Date.parse(q.askedOfAt ?? "");
    if (q.atDesk) {
      if (!alive(rt, q.atDesk)) await toFrontDesk(rt, owner, task);
      else await syncSharedResult(rt, owner, task);
      continue;
    }
    if (q.type === "approval" && q.interactionId) {
      // B-165 W5: a routed card is never pushed later; silence denies it.
      if (q.ownerOnly) continue;
      if (!alive(rt, q.askedOf)) await toFrontDesk(rt, owner, task);
      else if (Number.isFinite(since) && now - since >= CARD_DENY_MS)
        await decideCard(rt, owner, task, "deny", { by: "no answer", settle: "moved on" }).catch(
          async (err) => {
            rt.bb.log.warn(
              `card deny ${task.ref}: ${err instanceof Error ? err.message : String(err)}`,
            );
            // Nobody could decide it: the user is told, once.
            await toFrontDesk(rt, owner, task);
          },
        );
      continue;
    }
    if (q.type !== "question") continue;
    if (!alive(rt, q.askedOf) || (Number.isFinite(since) && now - since >= QUESTION_BACKSTOP_MS))
      await toFrontDesk(rt, owner, task);
  }
}

/** The open questions this agent holds that their work still waits on. */
function openHeld(rt: Runtime, holder: string): HeldQuestion[] {
  return (rt.store.get(holder)?.exchanges.questions ?? []).filter((h) => {
    if (h.state !== "open") return false;
    if (h.edit) return editOpen(rt, h, holder);
    const task = rt.store.get(h.owner)?.tasks.tasks.find((t) => t.ref === h.task);
    return waitsOn(task, h) && task?.needsYou?.askedOf === holder;
  });
}

/** AGT-636: the approval cards this agent's desk is asked to decide; null when it is also asked something else. */
export function heldCards(rt: Runtime, holder: string): string[] | null {
  const cards: string[] = [];
  for (const h of openHeld(rt, holder)) {
    const q = rt.store.get(h.owner)?.tasks.tasks.find((t) => t.ref === h.task)?.needsYou;
    if (!h.edit && q?.type === "approval" && q.interactionId) cards.push(q.interactionId);
    else return null;
  }
  return cards;
}

/** Open questions this agent holds that their work still waits on (state block lines). */
export function heldQuestionLines(rt: Runtime, holder: string): string[] {
  const held = openHeld(rt, holder);
  if (!held.length) return [];
  // AGT-504: the user's copies (cards in this chat) are listed apart: the desk never answers them.
  const forUser = held.filter((h) => h.forUser);
  const userLines = forUser.length
    ? [
        "Questions of work that wait on the user as cards in your chat (they answer on the card; do not answer or ask them yourself). If the user answered one in your chat in words, pass their words on with agents_question_answer { id, userWords } or in their turn:",
        ...forUser.map(
          (h) =>
            `- ${h.id} · «${nameOf(rt, h.owner)}» · «${h.title.replace(/\s+/g, " ").slice(0, 80)}»: ${h.text
              .replace(/\s+/g, " ")
              .slice(0, 300)}`,
        ),
      ]
    : [];
  if (forUser.length === held.length) return userLines;
  return [
    ...userLines,
    ...agentHeldLines(
      rt,
      holder,
      held.filter((h) => !h.forUser),
    ),
  ];
}

function agentHeldLines(rt: Runtime, holder: string, held: HeldQuestion[]): string[] {
  const waits = (h: HeldQuestion) =>
    rt.store.get(h.owner)?.tasks.tasks.find((t) => t.ref === h.task)?.needsYou;
  // B-195, D-134: an approval card is shown whole (cardTooLong keeps it short enough);
  // a plain question keeps the short line.
  const shown = (h: HeldQuestion, plain: number) => {
    const q = waits(h);
    if (q?.interactionId && !h.edit) return `\n${cardBlock(q.text)}`;
    return ((h.edit ? h.text : undefined) ?? q?.text ?? "").replace(/\s+/g, " ").slice(0, plain);
  };
  const title = (h: HeldQuestion) => `«${h.title.replace(/\s+/g, " ").slice(0, 80)}»`;
  const own = held.filter((h) => h.owner === holder);
  const others = held.filter((h) => h.owner !== holder);
  const ownLines = own.length
    ? [
        `Your own work waits on approval cards. Decide each with agents_question_answer { id, decision: "allow" or "deny", answer: "why, in one line" }: you approve its technical steps (${TECHNICAL_STEPS}). A step about money, messages to people or privacy is the user's: deny it or tell the user in one line that the card waits here in the chat. ${USER_DELETES} Unanswered for ${CARD_DENY_MS / 60_000} min, it is denied.`,
        ...own.map((h) => `- ${h.id} · ${title(h)}: ${shown(h, 400)}`),
      ]
    : [];
  if (!others.length) return ownLines;
  return [
    ...ownLines,
    "Questions of work you asked other agents for wait on you (answer each in this turn with agents_question_answer, internal coordination stays with you on pass; the user does not see them otherwise):",
    ...others.map((h) => `- ${h.id} · «${nameOf(rt, h.owner)}» · ${title(h)}: ${shown(h, 300)}`),
  ];
}

/**
 * AGT-471 (D-090) §4: the owner desk relays the user's own words, quoted and
 * checked (userSourceOfTurn), to its work that waits on a question only the
 * user answers. They reach the work as the user's answer after the narrow
 * check, instead of the refusal of an agent's change. Not an approval card.
 * Inside the owner's queue; the check runs with the queue let go. Null: not
 * this case, the tell goes on as before.
 */
export async function tellAsUserAnswer(
  rt: Runtime,
  slug: string,
  args: { ref: string; message: string },
): Promise<{ state: string } | null> {
  const task = rt.store.task(slug, args.ref);
  const q = task?.needsYou;
  if (
    !task ||
    !q ||
    task.state !== "needs_you" ||
    q.type !== "question" ||
    q.interactionId ||
    !q.ownerOnly ||
    q.dismissedAt
  )
    return null;
  const id = q.questionId;
  const said = relayedQuestionAnswer(rt, slug, task);
  if (!id) return null;
  if (!said) {
    // Security AGT-471 (high, review 4): a quote that already answered another question is refused here.
    const src = relayedUserSource(rt, slug);
    if (src && usedUserMessage(rt, src, id)) throw new Error(USED_USER_MESSAGE);
    return null;
  }
  const at = { revision: task.revision, id };
  // The check and the mark run with this queue let go; the mark takes said.agent's queue.
  const { u, claimed } = await rt.store.outside(slug, async () => {
    const u = await userWordsAnswer(rt, slug, task.title, q.text, said);
    return { u, claimed: u.ok && (await claimUserMessage(rt, said, id)) };
  });
  const t = rt.store.task(slug, args.ref);
  if (
    !t ||
    t.revision !== at.revision ||
    t.state !== "needs_you" ||
    t.needsYou?.questionId !== at.id ||
    t.needsYou?.dismissedAt
  )
    return { state: t ? t.state : "the work is gone" };
  if (!u.ok)
    throw new Error(
      `Refused: that work waits on the user's own answer, and the user's words in this request do not answer its question (${u.reason}). Ask the user.`,
    );
  if (!claimed) throw new Error(USED_USER_MESSAGE);
  const by = turnEntry(rt, slug);
  const from = by?.sender.kind === "agent" ? nameOf(rt, by.sender.slug) : nameOf(rt, slug);
  const text = args.message.trim();
  const note = !text || turnReadOutside(rt, slug) ? null : { by: from, text };
  await deliverUserAnswer(rt, slug, t, said, note, slug);
  return { state: "answered" };
}
