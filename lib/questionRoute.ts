import { z } from "zod";
import { userTurn } from "./routines.ts";
// B-142: a plain question of work another agent asked for goes back up the
// chain, not to the user.
//
// The route is decided on structure only (a card, the routine/route/browser
// kinds, the exchange), never on the question's text. A card-less question of
// exchange work waits on the immediate asker (task.exchange.asker): no push,
// no unread message in the owner's chat. The asker answers with
// agents_question_answer keyed by the question id; the answer goes to the same
// task (first answer wins: compare-and-set on task, revision and id). An agent
// that cannot answer passes it one hop up the chain (worker's agent → the agent
// that asked it → the agent that asked that one). The top agent asks the user itself, in its own chat: the user hears
// one voice. A question also moves one hop up when its hop is archived or
// stays silent (re-woken once at 1 h, moved at 6 h), and after 3 questions of
// one request. Only when no hop remains does it reach the user the old way.
//
// Locking (lib/exchange.ts rule): nothing inside store.run(x) calls
// store.run(y). The answer tool runs outside the queues and takes them one
// after the other; routing up writes the owner's outbox inside the owner's queue.

import { cardItem, itemBan, NO_BAN_LINE, questionItem } from "./banCheck.ts";
import { banLabel, cardBans, textBans } from "./bans.ts";
import { answerGrade, BANS_NEED_USER } from "./delegate.ts";
import { queueReturn } from "./exchange.ts";
import { decideEdit, editOpen } from "./foreignEdit.ts";
import { newQuestionId, QUESTION_ID_RE } from "./questions.ts";
import { CARD_AGENT_MAX, type Runtime } from "./runtime.ts";
import { resume } from "./taskLife.ts";
import { addStartMark, answerWorkQuestion } from "./tasks.ts";
import type { HeldQuestion, Task } from "./types.ts";

/** Questions one request may route to agents; the next one moves a hop up. */
export const QUESTION_CAP = 3;
/** B-165 W5: an approval card routed to an agent and left unanswered is denied after this. */
export const CARD_DENY_MS = 20 * 60_000;
/** A silent hop is woken once after this… */
export const QUESTION_REWAKE_MS = 60 * 60_000;
/** …and the question moves one hop up after this. */
export const QUESTION_ADVANCE_MS = 6 * 60 * 60_000;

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
 * Where a card-less question of this task goes, or null for the user (today's
 * path). Inside the owner's queue.
 */
export function questionTarget(rt: Runtime, owner: string, task: Task): string | null {
  if (task.routine || task.route || task.computer) return null;
  const x = task.exchange;
  if (!x || x.asker === owner) return null;
  const hops = hopsAbove(rt, owner, task);
  const used = rt.store
    .require(owner)
    .tasks.tasks.filter((t) => t.exchange?.id === x.id)
    .reduce((n, t) => n + (t.questionsRouted ?? 0), 0);
  // The cap: the fourth question of one request goes one hop further up.
  const pick = used >= QUESTION_CAP ? hops.slice(1) : hops;
  return pick[0] ?? null;
}

function questionText(rt: Runtime, owner: string, task: Task, id: string, text: string): string {
  if (task.needsYou?.interactionId)
    return [
      `The work «${task.title}» of «${nameOf(rt, owner)}», which you asked for, waits on an approval card (${id}):`,
      text.trim(),
      "",
      `Decide it with agents_question_answer { id: "${id}", decision: "allow" or "deny", answer: "why, in one line" }. You approve technical steps of this work (build, tests, a commit, the user's own repository, VM or BB threads); a step about money, messages to people or privacy goes to the user. If you cannot decide, pass it one hop up with agents_question_answer { id: "${id}", pass: true }. Unanswered for ${CARD_DENY_MS / 60_000} min, it is denied.`,
    ].join("\n");
  return [
    `The work «${task.title}» of «${nameOf(rt, owner)}», which you asked for, has a question (${id}):`,
    text.trim(),
    "",
    `Answer it with agents_question_answer { id: "${id}", answer }: the same work continues with your answer. If you cannot answer, pass it one hop up with agents_question_answer { id: "${id}", pass: true }. If no agent is above you, ask the user yourself in your own words, then answer with the tool.`,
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
  await rt.store.saveTasks(owner);
  if (q.entryId) await rt.store.patch(owner, q.entryId, { askedOf: null });
  rt.signal(owner, "task");
  await rt.notify(owner, task, q.text, "needs_you");
}

/** The task still waits on this very question. */
const waitsOn = (task: Task | undefined, q: Pick<HeldQuestion, "id" | "revision">) =>
  !!task &&
  task.state === "needs_you" &&
  (task.needsYou?.type === "question" ||
    (task.needsYou?.type === "approval" && !!task.needsYou.interactionId)) &&
  task.needsYou.questionId === q.id &&
  task.revision === q.revision &&
  !task.needsYou.dismissedAt;

/**
 * Moves the question one hop above `from` (or to the user when none is left).
 * Inside the owner's queue.
 */
export async function advanceQuestion(
  rt: Runtime,
  owner: string,
  task: Task,
  from: string,
): Promise<string | null> {
  const next = hopsAbove(rt, owner, task, from)[0] ?? null;
  if (next) await sendQuestion(rt, owner, task, next);
  else await toUser(rt, owner, task);
  return next;
}

export interface AnswerArgs {
  id: string;
  answer?: string | undefined;
  pass?: boolean | undefined;
  /** An approval card: allow or deny it (B-165 W5). */
  decision?: "allow" | "deny" | undefined;
}

/** Resolves a worker's approval card and lets the work go on. Inside the owner's queue. */
async function decideCard(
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
  pass: z.boolean().optional().describe("Send it one hop up instead of answering"),
  decision: z
    .enum(["allow", "deny"])
    .optional()
    .describe("For an approval card: allow or deny the step"),
});

/** agents_question_answer. Outside the queues; takes the holder's, then the owner's. */
export async function answerQuestion(
  rt: Runtime,
  holder: string,
  args: AnswerArgs,
): Promise<{ state: string; to?: string }> {
  const held = await rt.store.run(holder, async () =>
    (rt.store.require(holder).exchanges.questions ?? []).find((h) => h.id === args.id),
  );
  if (!held) throw new Error(`There is no question ${args.id} for you.`);
  // B-186: a closed id (a question or a proposed change) answers «already settled».
  if (held.state !== "open") return { state: `already settled: ${held.state}` };
  if (held.edit) return decideEdit(rt, holder, held, args);
  const answer = args.answer?.trim() ?? "";
  const card = await rt.store.run(held.owner, async () =>
    Boolean(
      rt.store.require(held.owner).tasks.tasks.find((t) => t.ref === held.task)?.needsYou
        ?.interactionId,
    ),
  );
  if (card && !args.pass && !args.decision)
    throw new Error('This is an approval card: give decision "allow" or "deny", or pass: true.');
  if (!card && !args.pass && !answer) throw new Error("Give an answer, or pass: true.");
  const holderName = nameOf(rt, holder);
  // AGT-270 SPEC v4 (D-092): the three bans stay the user's. Commands are read in code
  // (lib/bans.ts), the free text by one ban-only call; a technical question or step is
  // the asking agent's. The check runs outside the queues; the owner's queue re-checks the wait.
  let ownerOnly: string | null = null;
  // The ban check gave no verdict: the answer goes on with the no-ban line, nobody is asked.
  let noBan = false;
  // A deny is always the safe side: no check needed.
  if (!args.pass && !(card && args.decision === "deny")) {
    const question =
      rt.store.get(held.owner)?.tasks.tasks.find((t) => t.ref === held.task)?.needsYou?.text ?? "";
    const reply = card ? `${args.decision}${answer ? `: ${answer}` : ""}` : answer;
    // Code first: a command on the card or in `backticks` (no model call on a hit).
    const code = card ? cardBans(question) : textBans(question);
    if (code === null) ownerOnly = "a step the plugin could not read";
    else {
      const hits = [...new Set([...code, ...textBans(reply)])];
      if (hits.length) ownerOnly = hits.map(banLabel).join(", ");
      else {
        const r = await itemBan(
          rt,
          held.owner,
          card ? cardItem(question, reply) : questionItem(question, reply),
        );
        if (r.ban) ownerOnly = r.ban;
        noBan = r.failed;
      }
    }
  }
  // The owner's queue: the compare-and-set and the send to the same task.
  const outcome = await rt.store.run(
    held.owner,
    async (): Promise<
      { settled: string } | { passed: string | null } | { answered: true } | { user: string }
    > => {
      const task = rt.store.require(held.owner).tasks.tasks.find((t) => t.ref === held.task);
      if (!waitsOn(task, held)) return { settled: task ? task.state : "the work is gone" };
      const t = task as Task;
      if (ownerOnly) {
        // One card for the user; the answer is not given and the work still waits.
        if (t.needsYou) t.needsYou.ownerOnly = true;
        await toUser(rt, held.owner, t);
        return { user: ownerOnly };
      }
      if (args.pass) {
        const next = hopsAbove(rt, held.owner, t, holder)[0];
        if (!next)
          throw new Error(
            "No agent is above you in this request. Ask the user yourself in your reply, then answer with agents_question_answer.",
          );
        await advanceQuestion(rt, held.owner, t, holder);
        return { passed: next };
      }
      // The agent that requested the work answers its
      // questions and approves its technical steps, delegate or not.
      const grade = answerGrade(rt, holder, held.owner, t);
      if (card) {
        // Only the agent that asked for the work (or a delegate) decides a card.
        if (answerGrade(rt, holder, held.owner, t) === "data")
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
          await toUser(rt, held.owner, t);
          return { user: "the card could not be decided from here" };
        }
        return { answered: true };
      }
      const entryId = t.needsYou?.entryId;
      if (entryId) await rt.settleQuestionEntry(held.owner, entryId, "answered", holderName);
      // AGT-376 (3): the user answered in their own message to this desk: their word.
      const fromUser = userTurn(rt, holder);
      const head = fromUser
        ? "Answer from the user:"
        : grade === "delegate"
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
          `${head}\n${answer}${noBan && !fromUser ? `\n\n${NO_BAN_LINE}` : ""}`,
          { fromUser },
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
    h.state =
      "settled" in outcome
        ? "settled"
        : "passed" in outcome || "user" in outcome
          ? "passed"
          : "answered";
    await rt.store.saveExchanges(holder);
  });
  if ("settled" in outcome) return { state: `already settled: ${outcome.settled}` };
  if ("user" in outcome)
    return {
      state: `refused: only the user answers this (${outcome.user}). The question went to the user; the work waits on them.`,
    };
  if ("passed" in outcome)
    return outcome.passed
      ? { state: "passed", to: nameOf(rt, outcome.passed) }
      : { state: "passed to the user" };
  return { state: "answered" };
}

/**
 * Reconcile, inside the owner's queue: a question whose hop is archived moves
 * up; a silent hop is woken once, then passed over.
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
    if (q.type === "approval" && q.interactionId) {
      // B-165 W5: a routed card is never pushed later; silence denies it.
      if (q.ownerOnly) continue;
      if (!alive(rt, q.askedOf)) await advanceQuestion(rt, owner, task, q.askedOf);
      else if (Number.isFinite(since) && now - since >= CARD_DENY_MS)
        await decideCard(rt, owner, task, "deny", { by: "no answer", settle: "moved on" }).catch(
          async (err) => {
            rt.bb.log.warn(
              `card deny ${task.ref}: ${err instanceof Error ? err.message : String(err)}`,
            );
            // Nobody could decide it: the user is told, once.
            await toUser(rt, owner, task);
          },
        );
      continue;
    }
    if (q.type !== "question") continue;
    if (!alive(rt, q.askedOf)) await advanceQuestion(rt, owner, task, q.askedOf);
    else if (Number.isFinite(since) && now - since >= QUESTION_ADVANCE_MS)
      // One hop up; from the top, the user (the old way: a message and the push).
      await advanceQuestion(rt, owner, task, q.askedOf);
    else if (Number.isFinite(since) && now - since >= QUESTION_REWAKE_MS && !q.rewokenAt)
      await sendQuestion(rt, owner, task, q.askedOf, { rewake: true });
  }
}

/** Open questions this agent holds that their work still waits on (state block lines). */
export function heldQuestionLines(rt: Runtime, holder: string): string[] {
  const held = (rt.store.get(holder)?.exchanges.questions ?? []).filter((h) => {
    if (h.state !== "open") return false;
    if (h.edit) return editOpen(rt, h, holder);
    const task = rt.store.get(h.owner)?.tasks.tasks.find((t) => t.ref === h.task);
    return waitsOn(task, h) && task?.needsYou?.askedOf === holder;
  });
  if (!held.length) return [];
  // B-195: an approval card is shown whole (cardTooLong keeps it short enough);
  // a plain question keeps the short line.
  const cut = (h: (typeof held)[number], plain = 400) =>
    rt.store.get(h.owner)?.tasks.tasks.find((t) => t.ref === h.task)?.needsYou?.interactionId &&
    !h.edit
      ? CARD_AGENT_MAX
      : plain;
  const own = held.filter((h) => h.owner === holder);
  const others = held.filter((h) => h.owner !== holder);
  const ownLines = own.length
    ? [
        `Your own work waits on approval cards. Decide each with agents_question_answer { id, decision: "allow" or "deny", answer: "why, in one line" }: you approve its technical steps (build, tests, a commit, the user's own repository, VM or BB threads). A step about money, messages to people or privacy is the user's: deny it or tell the user in one line that the card waits here in the chat. Unanswered for ${CARD_DENY_MS / 60_000} min, it is denied.`,
        ...own.map(
          (h) =>
            `- ${h.id} · «${h.title.replace(/\s+/g, " ").slice(0, 80)}»: ${(
              rt.store.get(h.owner)?.tasks.tasks.find((t) => t.ref === h.task)?.needsYou?.text ?? ""
            )
              .replace(/\s+/g, " ")
              .slice(0, cut(h))}`,
        ),
      ]
    : [];
  if (!others.length) return ownLines;
  return [
    ...ownLines,
    "Questions of work you asked other agents for wait on you (answer with agents_question_answer, or pass: true to send one up; the user does not see them):",
    ...others.map(
      (h) =>
        `- ${h.id} · «${nameOf(rt, h.owner)}» · «${h.title.replace(/\s+/g, " ").slice(0, 80)}»: ${(
          (h.edit ? h.text : undefined) ??
          rt.store.get(h.owner)?.tasks.tasks.find((t) => t.ref === h.task)?.needsYou?.text ??
          ""
        )
          .replace(/\s+/g, " ")
          .slice(0, cut(h, 300))}`,
    ),
  ];
}
