// What waits on the user (the yellow mark on an agent), as one pure rule
// shared by the sidebar pill, the avatar dot, the overview, the nav badge and
// the "Waiting on you" bar inside the agent.
//
// A task in `needs_you` waits on the user until they handle it:
// - a question in the work (STATUS: question) is an ordinary agent message,
//   one short line the user answers in the chat: no yellow mark, no bar
//. Only a question that keeps a card open
//   in the worker's thread (an upload approval) still waits;
// - an approval or a native question in the worker's thread blocks the
//   worker, so reading the card does not handle it: it waits until it is
//   answered in that thread (checkInteractions) or dismissed. Dismissing it,
//   or leaving it unanswered for APPROVAL_WAIT_MS, stops the worker (B-051).
// Dismissing marks only the current question (`needsYou.dismissedAt`): the
// next question of the same task sets a fresh `needsYou` and shows again.
// The yellow card in the chat follows the same task state (needsCardLive), so
// Dismiss or an answer in the thread takes the colour off it too (B-044).

import type { TaskView } from "./ops.ts";
import type { AgentJson, NeedsYou, PublicEntry, Task, TaskEntry } from "./types.ts";
import { isRead, type ReadState } from "./unread.ts";

export interface WaitingItem {
  ref: string;
  title: string;
  /** "choice": an open choice card in the chat (AGT-498); its ref is `choice:<id>`. */
  type: NeedsYou["type"] | "choice";
  /** The chat entry that asked (null when it is not in the chat). */
  entryId: string | null;
  /** The worker's or the routed thread, where "Open" leads. */
  threadId: string | null;
  /** True for a routed message in the user's own thread. */
  routed: boolean;
  /** What is asked (the approval's command, the question), cut to one line. */
  text: string;
  /** AGT-506: a choice card whose record another agent keeps (AGT-504 4.5): ✕ and Later go there. */
  owner?: string;
}

const TEXT_MAX = 140;

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > TEXT_MAX ? `${line.slice(0, TEXT_MAX - 1)}…` : line;
}

/** The newest needs_you entry of each task, by chat order. */
function askedAt(entries: readonly PublicEntry[]): Map<string, TaskEntry> {
  const m = new Map<string, TaskEntry>();
  for (const e of entries) if (e.kind === "task" && e.event === "needs_you") m.set(e.task, e);
  return m;
}

export function waitingOnUser(
  tasks: readonly Task[],
  entries: readonly PublicEntry[],
  read: ReadState,
): WaitingItem[] {
  const asked = askedAt(entries);
  const out: WaitingItem[] = [];
  for (const t of tasks) {
    if (t.state !== "needs_you" || !t.needsYou || t.needsYou.dismissedAt) continue;
    // B-152: a snoozed step comes back when its time is up.
    if (t.needsYou.snoozedUntil && Date.parse(t.needsYou.snoozedUntil) > Date.now()) continue;
    const entry = asked.get(t.ref) ?? null;
    // AGT-504 (D-100): it waits on the user as a card at another agent's front desk; the mark is there.
    if (t.needsYou.atDesk) continue;
    // Routines and routed threads keep their mark (plan step 3).
    if (t.needsYou.type === "question" && !t.needsYou.interactionId && !t.routine && !t.route)
      continue;
    if (t.needsYou.type === "question" && entry && isRead(entry, read)) continue;
    out.push({
      ref: t.ref,
      title: t.route?.title ?? t.title,
      type: t.needsYou.type,
      entryId: entry?.id ?? null,
      threadId: t.route?.threadId ?? t.threadId,
      routed: !!t.route,
      text: oneLine(t.needsYou.text),
    });
  }
  // AGT-498 (SPEC v2 §3): an open choice card waits until it is tapped or
  // answered in text, whoever posted it (the desk's agents_choice, a worker's
  // question, a held one). One item per card; a task already listed with the
  // same card entry is not listed twice.
  const listed = new Set(out.map((i) => i.entryId).filter(Boolean));
  for (const e of entries) {
    if ((e.kind !== "agent" && e.kind !== "task") || e.choice?.state !== "open") continue;
    // AGT-506: put off by the user («Later») until then.
    if (e.choice.laterUntil && Date.parse(e.choice.laterUntil) > Date.now()) continue;
    if (listed.has(e.id)) continue;
    listed.add(e.id);
    out.push({
      ref: `choice:${e.choice.id}`,
      title: oneLine(e.choice.question),
      type: "choice",
      entryId: e.id,
      threadId: null,
      routed: false,
      text: oneLine(e.choice.question),
      ...(e.choice.owner ? { owner: e.choice.owner } : {}),
    });
  }
  return out;
}

/** The same, with the agent's own read state (agent.json readCursor). */
export function waitingOfAgent(
  agent: Pick<AgentJson, "readCursor" | "readAhead">,
  tasks: readonly Task[],
  entries: readonly PublicEntry[],
): WaitingItem[] {
  return waitingOnUser(tasks, entries, { cursor: agent.readCursor, ahead: agent.readAhead ?? [] });
}

/** One line for a tooltip or an accessible name: what waits and where to answer. */
export function waitingLabel(items: readonly WaitingItem[]): string {
  if (items.length === 0) return "";
  const one = (i: WaitingItem) =>
    i.type === "choice"
      ? `a choice «${i.title}»: tap an answer in this agent's chat`
      : i.type === "step"
        ? `your step for «${i.title}»: mark it done in this agent's chat`
        : i.type === "question"
          ? `a question from «${i.title}»: answer in this agent's chat`
          : i.type === "approval"
            ? `an approval in «${i.title}»: Open leads to that thread`
            : `a question in «${i.title}»: Open leads to that thread`;
  const head = `Waiting on you (${items.length}): `;
  return head + items.map(one).join("; ");
}

/** The newest chat entry of a task, by chat order. */
export function latestTaskEntry(entries: readonly PublicEntry[], ref: string): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.kind === "task" && e.task === ref) return e.id;
  }
  return null;
}

/**
 * Whether a needs_you card in the chat still waits on the user: it is the
 * task's newest entry, the task is still in needs_you and the mark was not
 * dismissed. An earlier question, an answered one (the task moved on) or a
 * dismissed one is history and loses the yellow (B-044).
 */
export function needsCardLive(
  entry: Pick<TaskEntry, "id" | "event" | "needsType">,
  task: Pick<TaskView, "state" | "needsDismissed"> | undefined,
  latestId: string | null,
): boolean {
  return (
    entry.event === "needs_you" &&
    // A question in the work is a plain message, never a yellow card.
    entry.needsType !== "question" &&
    latestId === entry.id &&
    task?.state === "needs_you" &&
    !task.needsDismissed
  );
}

/** One waiting item: the task, the card that asked and what it asks. */
export function waitingKey(i: Pick<WaitingItem, "ref" | "entryId" | "text">): string {
  return `${i.ref}|${i.entryId ?? ""}|${i.text}`;
}

/**
 * The items minus those the user just dismissed on this page. Dismiss runs in
 * the agent's queue and can wait behind other work (a model check, a turn's
 * bookkeeping), so the page hides the item on the click instead of after the
 * server answers (B-044). A new question of the same task has a new key.
 */
export function withoutHidden(
  items: readonly WaitingItem[],
  hidden: ReadonlySet<string>,
): WaitingItem[] {
  return hidden.size === 0 ? [...items] : items.filter((i) => !hidden.has(waitingKey(i)));
}

/**
 * A plain question in the work (STATUS: question) that the user has not
 * answered yet. It gets no yellow mark (no banners), but the work waits on it,
 * so the status says «asks you» and the agent's row shows the question, in
 * neutral colours, until the work moves on.
 */
export interface AskItem {
  ref: string;
  title: string;
  /** The question, cut to one line. */
  text: string;
}

export function asksOfAgent(tasks: readonly Task[]): AskItem[] {
  const out: AskItem[] = [];
  for (const t of tasks) {
    const n = t.needsYou;
    if (t.state !== "needs_you" || !n || n.dismissedAt || n.type !== "question") continue;
    // A question with an open card, of a routine or a routed thread waits as before (waitingOnUser).
    if (n.interactionId || t.routine || t.route) continue;
    out.push({ ref: t.ref, title: t.title, text: oneLine(n.text) });
  }
  return out;
}
