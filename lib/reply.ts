// Replies to an earlier chat message (Telegram-style): which work a reply
// continues, and the quote the reply keeps. Pure, so the rules are tested.

import type { PublicEntry, ReplyQuote, ShownReply, Task, UserEntry } from "./types.ts";
import { wakeRefOf } from "./wakeRef.ts";

/** Longest quote kept on a reply and given to the front desk. */
export const QUOTE_MAX = 300;

/** Ids of the chat entries a reply may point to. */
export const ENTRY_ID = /^c_[0-9]{6,}$/;

const one = (s: string) =>
  s
    .split("\n")
    .filter((l) => !/^\s*::agents-vis\b/.test(l))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The kinds of message a reply can quote: messages and the task cards the
 * chat shows as messages (a result, a reply to check, a failure, a question);
 * not status lines, notices or patches.
 */
export function canQuote(e: PublicEntry): boolean {
  if (e.kind === "user" || e.kind === "agent" || e.kind === "relay") return true;
  if (e.kind === "task")
    return (
      e.event === "result" ||
      e.event === "review" ||
      e.event === "failed" ||
      (e.event === "needs_you" && e.needsType === "question")
    );
  return false;
}

/** The quote a reply keeps of the message it answers. */
export function quoteOf(e: PublicEntry): ReplyQuote | null {
  if (!canQuote(e)) return null;
  const clip = (s: string) => {
    const t = one(s);
    return t.length > QUOTE_MAX ? `${t.slice(0, QUOTE_MAX - 1)}…` : t;
  };
  switch (e.kind) {
    case "user":
      return e.sender.kind === "user"
        ? { by: "user", label: "", text: clip(e.text) }
        : {
            by: "relay",
            label: e.sender.kind === "agent" ? e.sender.slug : "",
            text: clip(e.text),
          };
    case "agent":
      return { by: "agent", label: "", text: clip(e.text) };
    case "relay":
      return { by: "relay", label: e.peer, text: clip(e.text) };
    case "task":
      return {
        by: "task",
        label: one(e.link?.title ?? e.title),
        text: clip(e.text ?? ""),
        ...(e.event === "review" || e.event === "failed" || e.event === "needs_you"
          ? { event: e.event }
          : {}),
      };
    default:
      return null;
  }
}

/**
 * The task a message belongs to, so a reply to it continues that work: a
 * task card names its task; an agent message the task its turn was about;
 * a user message the task it replied to. Only a task that still exists.
 */
export function workOf(e: PublicEntry, tasks: readonly Task[]): string | null {
  const ref =
    e.kind === "task"
      ? e.task
      : e.kind === "agent"
        ? (e.about ?? null)
        : e.kind === "user"
          ? e.replyTo
          : null;
  return ref && tasks.some((t) => t.ref === ref) ? ref : null;
}

/**
 * What a front-desk reply is about, from its turn: a wake names its task; a
 * user message its reply target; otherwise the one task the turn started.
 */
export function turnWork(
  turnEntryId: string | null,
  turnEntry: PublicEntry | undefined,
  tasks: readonly Task[],
): string | null {
  if (!turnEntryId) return null;
  const wake = wakeRefOf(turnEntryId);
  if (wake) return tasks.some((t) => t.ref === wake) ? wake : null;
  if (turnEntry?.kind === "user" && turnEntry.replyTo) return turnEntry.replyTo;
  const started = tasks.filter((t) => t.turn === turnEntryId);
  return started.length === 1 ? (started[0]?.ref ?? null) : null;
}

/**
 * The front-desk turn (user entry id or wake key) a finished turn answered,
 * from the keys in one request. A grouped request belongs to the entry
 * that carries its saved group. Otherwise the latest known key wins.
 */
export function turnOfKeys(
  keys: readonly string[],
  entries: readonly PublicEntry[],
): string | null {
  for (let i = keys.length - 1; i >= 0; i--) {
    const k = keys[i] as string;
    if (k.startsWith("wake:")) return k;
    const e = entries.find((x) => x.kind === "user" && x.clientKey === k);
    if (!e) continue;
    const owner = entries.find(
      (x) => x.kind === "user" && keys.includes(x.clientKey) && x.turnWith?.includes(e.id),
    );
    return (owner ?? e).id;
  }
  return null;
}

/** How far a message is swiped left before it lifts to reply (touch screens). */
export const SWIPE_REPLY_PX = 56;
const SWIPE_MAX_PX = 72;

/**
 * Which way a drag goes, decided once the finger has moved 8 px: "x" for a
 * mostly sideways drag to the left (a reply swipe), "y" for anything else
 * (a scroll, which the swipe then leaves alone). Null: not decided yet.
 */
export function swipeAxis(dx: number, dy: number): "x" | "y" | null {
  if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return null;
  return dx < 0 && Math.abs(dx) >= Math.abs(dy) * 1.5 ? "x" : "y";
}

/** Where a message sits during a reply swipe: left only, at most SWIPE_MAX_PX. */
export function swipeOffset(dx: number): number {
  return Math.max(Math.min(dx, 0), -SWIPE_MAX_PX);
}

/** The state-block line that quotes the replied message to the front desk. */
export function replyLine(q: ReplyQuote, ts: string | null): string {
  const who =
    q.by === "user"
      ? "the user's own message"
      : q.by === "agent"
        ? "your message"
        : q.by === "task"
          ? `the ${
              q.event === "needs_you"
                ? "question"
                : q.event === "failed"
                  ? "failure"
                  : q.event === "review"
                    ? "reply-to-check"
                    : "result"
            } card «${q.label}»`
          : q.label
            ? `the message of agent ${q.label}`
            : "a message from another agent";
  const when = ts ? ` (${ts.slice(0, 16).replace("T", " ")} UTC)` : "";
  return `Replying to ${who}${when}: «${q.text}»`;
}

export const USER_WORDS_WINDOW = 24 * 3_600_000;

/** The chat content a user's turn answered, with its formatting intact. */
export function shownBefore(
  entries: readonly PublicEntry[],
  user: UserEntry,
  now: number,
  name?: string,
): ShownReply | null {
  if (user.sender.kind !== "user") return null;
  const make = (entry: PublicEntry, marked: boolean): ShownReply | null => {
    if (!canQuote(entry) || entry.kind === "user") return null;
    if (!("text" in entry) || !entry.text) return null;
    const when = entry.ts.slice(0, 16).replace("T", " ");
    const by = name ? `«${name}»` : "the agent";
    const what =
      entry.kind === "task" ? `the result card «${entry.title}»` : `what ${by} showed the user`;
    return {
      label: marked
        ? `${what} and the user replied to (${when} UTC)`
        : `${by}'s last message shown before it; the user did not mark a reply (${when} UTC)`,
      text: entry.text.replace(/^[^\S\r\n]*::agents-vis[^\r\n]*/gm, "[visual not quoted]"),
      ts: entry.ts,
      entryId: entry.id,
    };
  };
  if (user.replyEntry) {
    const entry = entries.find((e) => e.id === user.replyEntry);
    const shown = entry && make(entry, true);
    if (shown) return shown;
  }
  for (let i = entries.findIndex((e) => e.id === user.id) - 1; i >= 0; i--) {
    const e = entries[i];
    if (!e || now - Date.parse(e.ts) > USER_WORDS_WINDOW) break;
    if (e.kind === "user" && e.sender.kind === "user") break;
    if ((e.kind === "agent" || e.kind === "task") && canQuote(e)) return make(e, false);
  }
  return null;
}
