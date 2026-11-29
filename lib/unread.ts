// What the user has not read yet, as pure rules shared by the server (sidebar
// dot, chat.list) and the page (tint, the "N новых" line, the jump button).
//
// Read state is a cursor plus a short list ahead of it: everything up to the
// cursor is read; an entry after it is read only if it is in `ahead`. So a
// message he looked at below one he skipped is remembered without clearing
// the skipped one. The cursor moves forward over a contiguous run of read
// entries and over entries that never count.

import { chatNum } from "./chatNum.ts";
import type { PublicEntry } from "./types.ts";

export interface ReadState {
  cursor: string | null;
  ahead: string[];
}

export interface UnreadSummary {
  count: number;
  firstId: string | null;
  firstTs: string | null;
}

/** Entries kept ahead of the cursor at most; older ones fall off (as read). */
export const AHEAD_LIMIT = 500;

/**
 * How long an entry's end must stay in view, page visible and focused, to
 * count as read.
 */
export const READ_DWELL_MS = 2500;

/**
 * Entries written to the user that he is expected to read: agent replies,
 * worker results, reviews, failures and questions, other agents' messages.
 * His own messages, status lines and notices never count.
 */
export function countsForUnread(e: PublicEntry): boolean {
  switch (e.kind) {
    case "agent":
      return true;
    case "user":
      return e.sender.kind !== "user";
    case "relay":
      return e.dir === "in";
    case "task":
      return (
        e.event === "result" ||
        e.event === "review" ||
        e.event === "failed" ||
        (e.event === "needs_you" && e.needsType === "question")
      );
    default:
      return false;
  }
}

export function isRead(e: PublicEntry, read: ReadState): boolean {
  return chatNum(e.id) <= chatNum(read.cursor) || read.ahead.includes(e.id);
}

/** The unread entries, oldest first. */
export function unreadEntries(entries: readonly PublicEntry[], read: ReadState): PublicEntry[] {
  return entries.filter((e) => countsForUnread(e) && !isRead(e, read));
}

export function unreadSummary(entries: readonly PublicEntry[], read: ReadState): UnreadSummary {
  const list = unreadEntries(entries, read);
  const first = list[0];
  return { count: list.length, firstId: first?.id ?? null, firstTs: first?.ts ?? null };
}

/**
 * Adds entries the user has seen and moves the cursor over the contiguous run
 * of read (or never counting) entries. Unknown ids and ids at or before the
 * cursor are ignored.
 */
export function advanceRead(
  entries: readonly PublicEntry[],
  read: ReadState,
  seen: readonly string[],
): ReadState {
  const cursorNum = chatNum(read.cursor);
  const known = new Map(entries.map((e) => [e.id, e]));
  const ahead = new Set(read.ahead.filter((id) => chatNum(id) > cursorNum));
  for (const id of seen) {
    const e = known.get(id);
    if (e && countsForUnread(e) && chatNum(id) > cursorNum) ahead.add(id);
  }
  let cursor = read.cursor;
  const sorted = [...ahead].sort((x, y) => chatNum(x) - chatNum(y));
  if (sorted.length > AHEAD_LIMIT) {
    // Too many read ahead of a skipped one: the oldest fall off as read,
    // and the cursor moves to the newest of them.
    const dropped = sorted.slice(0, sorted.length - AHEAD_LIMIT);
    for (const id of dropped) ahead.delete(id);
    cursor = dropped[dropped.length - 1] ?? cursor;
  }
  const from = chatNum(cursor);
  for (const e of entries) {
    if (chatNum(e.id) <= from) continue;
    if (countsForUnread(e) && !ahead.has(e.id)) break;
    ahead.delete(e.id);
    cursor = e.id;
  }
  // A trailing run of non-counting entries (his own message, a status line)
  // is passed too, which is harmless: they never count.
  return { cursor, ahead: [...ahead].sort((x, y) => chatNum(x) - chatNum(y)) };
}

// ----- the "3 новых · 14:32" line -------------------------------------------

/** Russian plural of «новое»: 1 новое, 2 новых, 5 новых, 21 новое. */
export function newWord(n: number): string {
  const ten = n % 10;
  const hundred = n % 100;
  return ten === 1 && hundred !== 11 ? "новое" : "новых";
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** "3 новых · 14:32", with the date when the first one arrived on another day. */
export function dividerLabel(count: number, firstTs: string, now: Date = new Date()): string {
  const at = new Date(firstTs);
  const time = at.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  let when = time;
  if (!sameDay(at, now)) {
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const date = sameDay(at, yesterday)
      ? "вчера"
      : at.toLocaleDateString("ru-RU", {
          day: "numeric",
          month: "short",
          ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
        });
    when = `${date}, ${time}`;
  }
  return `${count} ${newWord(count)} · ${when}`;
}

// ----- where the line stands during a visit ---------------------------------

export interface Divider {
  slug: string;
  /** The entry the line stands before. */
  id: string;
  ts: string;
}

/**
 * The line stays where it was put for the whole visit, so nothing shifts
 * under the reader as messages turn read. It is placed when the chat opens
 * with unread entries, and moved only when everything was read and something
 * new arrives.
 */
export function nextDivider(
  prev: Divider | null,
  now: { slug: string; unread: UnreadSummary; prevCount: number },
): Divider | null {
  const { slug, unread } = now;
  const fresh =
    unread.firstId && unread.firstTs ? { slug, id: unread.firstId, ts: unread.firstTs } : null;
  if (!prev || prev.slug !== slug) return fresh;
  if (now.prevCount === 0 && unread.count > 0) return fresh;
  return prev;
}

/** Entries counted under the line: those that count, from the line down. */
export function countBelow(entries: readonly PublicEntry[], fromId: string): number {
  const from = chatNum(fromId);
  return entries.filter((e) => chatNum(e.id) >= from && countsForUnread(e)).length;
}

// ----- dwell: read only after real viewing ------------------------------------

/**
 * Tracks how long each entry's end has been in view (endInView). An entry
 * counts as read after `ms` of uninterrupted view while the page is active
 * (visible and focused). Scrolling its end out of view, hiding the page or
 * losing focus restarts its clock, so jumping in and out reads nothing.
 */
export class DwellClock {
  private readonly since = new Map<string, number>();
  constructor(private readonly ms: number = READ_DWELL_MS) {}

  setInView(id: string, inView: boolean, now: number): void {
    if (!inView) this.since.delete(id);
    else if (!this.since.has(id)) this.since.set(id, now);
  }

  /** Ids read by now; they stop being tracked. */
  tick(now: number, active: boolean): string[] {
    const done: string[] = [];
    for (const [id, at] of this.since) {
      if (!active) this.since.set(id, now);
      else if (now - at >= this.ms) done.push(id);
    }
    for (const id of done) this.since.delete(id);
    return done;
  }

  /** Stops tracking everything but these ids (the ones still unread on the page). */
  retain(ids: ReadonlySet<string>): void {
    for (const id of [...this.since.keys()]) if (!ids.has(id)) this.since.delete(id);
  }
}

/** Sub-pixel slack when the bottom edge sits exactly on the list's edge. */
export const END_SLACK_PX = 2;

/** A vertical span on screen: an entry, or the visible list. */
export interface Span {
  top: number;
  bottom: number;
}

/**
 * Read to the end (the user, 2026-11-29): the entry's bottom edge is inside the
 * visible list, or the next entry's top is. Seeing only the beginning or the
 * middle of a long message never counts. A short message that fits on
 * screen shows its end at once, so the dwell alone reads it.
 */
export function endInView(entry: Span, list: Span, nextTop: number | null = null): boolean {
  const inside = (y: number) => y >= list.top - END_SLACK_PX && y <= list.bottom + END_SLACK_PX;
  if (entry.bottom > entry.top && inside(entry.bottom)) return true;
  return nextTop !== null && nextTop >= entry.bottom - END_SLACK_PX && inside(nextTop);
}
