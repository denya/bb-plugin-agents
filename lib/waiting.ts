// What waits on the user (the yellow mark on an agent), as one pure rule
// shared by the sidebar pill, the avatar dot, the overview, the nav badge and
// the "Waiting on you" bar inside the agent.
//
// A task in `needs_you` waits on the user until they handle it:
// - a question in the work (STATUS: question) is handled once they read it in
//   the agent chat, answer it (the follow-up revives the task) or dismiss it;
// - an approval or a native question in the worker's thread blocks the
//   worker, so reading the card does not handle it: it waits until it is
//   answered in that thread (checkInteractions) or dismissed.
// Dismissing marks only the current question (`needsYou.dismissedAt`): the
// next question of the same task sets a fresh `needsYou` and shows again.

import type { AgentJson, NeedsYou, PublicEntry, Task, TaskEntry } from "./types.ts";
import { isRead, type ReadState } from "./unread.ts";

export interface WaitingItem {
  ref: string;
  title: string;
  type: NeedsYou["type"];
  /** The chat entry that asked (null when it is not in the chat). */
  entryId: string | null;
  /** The worker's or the routed thread, where "Open" leads. */
  threadId: string | null;
  /** True for a routed message in the user's own thread. */
  routed: boolean;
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
    const entry = asked.get(t.ref) ?? null;
    if (t.needsYou.type === "question" && entry && isRead(entry, read)) continue;
    out.push({
      ref: t.ref,
      title: t.route?.title ?? t.title,
      type: t.needsYou.type,
      entryId: entry?.id ?? null,
      threadId: t.route?.threadId ?? t.threadId,
      routed: !!t.route,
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
    i.type === "question"
      ? `a question from «${i.title}»: answer in this agent's chat`
      : i.type === "approval"
        ? `an approval in «${i.title}»: Open leads to that thread`
        : `a question in «${i.title}»: Open leads to that thread`;
  const head = `Waiting on you (${items.length}): `;
  return head + items.map(one).join("; ");
}
