// What the user has not read yet, as pure rules shared by the server (sidebar
// dot, chat.list) and the page (tint, the "N новых" line, the jump button).
//
// Read state is a cursor: everything up to it is read. Reading an entry
// reads everything above it too (the user, 2026-11-29), so the cursor jumps to
// it. `ahead` (entries read past the cursor) is kept only from older state.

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

/** How long an entry must be viewed, page visible and focused, to count as read (ReadClock). */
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
 * Marks entries the user has read. Reading one means he read everything above
 * it too (the user, 2026-11-29), so the cursor moves to the newest of them and
 * then over the contiguous run of read (or never counting) entries after it.
 * Unknown ids, non-counting ids and ids at or before the cursor are ignored;
 * the cursor never moves back. `ahead` is only carried over from older state.
 */
export function advanceRead(
  entries: readonly PublicEntry[],
  read: ReadState,
  seen: readonly string[],
): ReadState {
  const known = new Map(entries.map((e) => [e.id, e]));
  let cursor = read.cursor;
  for (const id of seen) {
    const e = known.get(id);
    if (e && countsForUnread(e) && chatNum(id) > chatNum(cursor)) cursor = id;
  }
  const ahead = new Set(read.ahead.filter((id) => chatNum(id) > chatNum(cursor)));
  const sorted = [...ahead].sort((x, y) => chatNum(x) - chatNum(y));
  if (sorted.length > AHEAD_LIMIT) {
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

/** The newest of these ids, by chat order (null when there are none). */
export function newestId(ids: Iterable<string>): string | null {
  let best: string | null = null;
  for (const id of ids) if (best === null || chatNum(id) > chatNum(best)) best = id;
  return best;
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

/** Sub-pixel slack when an edge sits exactly on the list's edge. */
export const END_SLACK_PX = 2;

/** A vertical span on screen: an entry, or the visible list. */
export interface Span {
  top: number;
  bottom: number;
}

/** Where an entry is relative to the visible list. */
export interface Placement {
  /** Some part of it shows. */
  onScreen: boolean;
  /** Its end shows: its bottom edge, or the next entry's top. */
  endIn: boolean;
  /** Its end is above the list: he has scrolled past it. */
  passed: boolean;
}

const NOWHERE: Placement = { onScreen: false, endIn: false, passed: false };

/**
 * Where the entry stands. A collapsed list or entry (a hidden panel measures
 * 0 × 0) is nowhere, so nothing is read while it cannot be seen.
 */
export function placement(entry: Span, list: Span, nextTop: number | null = null): Placement {
  if (list.bottom - list.top <= END_SLACK_PX || entry.bottom <= entry.top) return NOWHERE;
  const inside = (y: number) => y >= list.top - END_SLACK_PX && y <= list.bottom + END_SLACK_PX;
  const onScreen = entry.bottom > list.top && entry.top < list.bottom;
  const endIn =
    inside(entry.bottom) ||
    (nextTop !== null && nextTop >= entry.bottom - END_SLACK_PX && inside(nextTop));
  const passed = !endIn && entry.bottom < list.top;
  return { onScreen, endIn, passed };
}

/** Read to the end: the entry's end is inside the visible list. */
export function endInView(entry: Span, list: Span, nextTop: number | null = null): boolean {
  return placement(entry, list, nextTop).endIn;
}

/**
 * When the user has read an entry (the user, 2026-11-29), with the page visible
 * and focused all the while:
 *
 * - at rest: its end (bottom edge, or the next entry's top) stayed in view
 *   for `ms`. A short message shows its end at once, so the dwell alone
 *   reads it; a tall one only once he reaches its end. If its end leaves
 *   through the bottom (he scrolled back up) the clock restarts.
 * - scrolling on: it stayed on screen for `ms` in one continuous stretch,
 *   its end was seen during that stretch, and he scrolled on past it (its
 *   end left through the top).
 *
 * Seeing only the top of a tall message never reads it; neither does a
 * jump that carries its end past without it ever showing.
 */
export class ReadClock {
  private readonly state = new Map<string, { on: number; end: number | null; endSeen: boolean }>();
  private readonly passedRead = new Set<string>();
  constructor(private readonly ms: number = READ_DWELL_MS) {}

  observe(id: string, p: Placement, now: number): void {
    const s = this.state.get(id);
    if (p.endIn) {
      if (!s) this.state.set(id, { on: now, end: now, endSeen: true });
      else {
        s.end ??= now;
        s.endSeen = true;
      }
    } else if (p.onScreen) {
      // Its end is below the list: not reached yet, or he went back up.
      if (!s) this.state.set(id, { on: now, end: null, endSeen: false });
      else {
        s.end = null;
        s.endSeen = false;
      }
    } else {
      if (p.passed && s?.endSeen && now - s.on >= this.ms) this.passedRead.add(id);
      this.state.delete(id);
    }
  }

  /** Ids read by now; they stop being tracked. */
  tick(now: number, active: boolean): string[] {
    const done = new Set<string>();
    if (!active) {
      this.passedRead.clear();
      for (const s of this.state.values()) {
        s.on = now;
        if (s.end !== null) s.end = now;
        s.endSeen = s.end !== null;
      }
      return [];
    }
    for (const id of this.passedRead) done.add(id);
    this.passedRead.clear();
    for (const [id, s] of this.state) if (s.end !== null && now - s.end >= this.ms) done.add(id);
    for (const id of done) this.state.delete(id);
    return [...done];
  }

  /** Stops tracking everything but these ids (the ones still unread on the page). */
  retain(ids: ReadonlySet<string>): void {
    for (const id of [...this.state.keys()]) if (!ids.has(id)) this.state.delete(id);
    for (const id of [...this.passedRead]) if (!ids.has(id)) this.passedRead.delete(id);
  }
}
