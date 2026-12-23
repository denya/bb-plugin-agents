// What the user has not read yet, as pure rules shared by the server (sidebar
// dot, chat.list) and the page (tint, the "N new" line, the jump button).
//
// Read state is a cursor plus `ahead`: everything up to the cursor is read,
// and `ahead` lists entries read past it. An entry is read only once it was
// really in view: reading a lower one no longer reads
// those above it, so opening a chat at the bottom leaves them unread.

import { chatNum } from "./chatNum.ts";
import type { PublicEntry, TaskEntry } from "./types.ts";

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
export const READ_DWELL_MS = 833;

/**
 * B-208 (the owner's rule: only live messages to the user count): only
 * what the agent writes to the user counts: its replies, and the results,
 * failures, questions and steps of work the user asked for (AGT-326).
 * Agent-to-agent traffic never counts: another agent's message, the agent's
 * answer to an agent, results that went back to an asking agent
 * (returnedTo), relays, wakes, notices and status lines.
 */
export function countsForUnread(e: PublicEntry): boolean {
  if ((e.kind === "agent" || e.kind === "task") && e.choice)
    return e.choice.state === "open" && !e.choice.laterUntil;
  if (e.audience === "internal") return false;
  if (e.answerAnchor) return e.id === e.answerAnchor;
  // AGT-637: the reply that carries this result counts in its place.
  if (e.carriedBy) return false;
  switch (e.kind) {
    case "agent":
      // An answer that goes back to the agent that asked is agents' business.
      return !e.answers;
    case "task":
      // AGT-326: results, reviews, failures, questions and steps of work the
      // user asked for count; a result that went back to an asking agent
      // (returnedTo) or a work another agent asked for (askedBy) does not.
      return !e.compact && !e.cardId && !e.returnedTo && isMessageTask(e);
    default:
      return false;
  }
}

const MESSAGE_EVENTS = new Set(["result", "review", "failed"]);

/**
 * A task entry the chat shows as a message (with the unread tint) rather
 * than a status line. A question the agent asked in its own words is a
 * status line, shown only while it is the task's newest entry (2026-11-30:
 * it was counted, never read, and kept "Jump to unread 1" on a read chat).
 */
/**
 * AGT-127 (B-138): per task, the id of its last message card that the chat
 * draws as a message (a question card, with a cardId, is drawn by another
 * branch), so a closed work always shows «· closed» on one of its cards.
 */
export function lastMessageCardOfTask(entries: readonly PublicEntry[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const e of entries)
    if (e.kind === "task" && isMessageTask(e) && !e.cardId) m.set(e.task, e.id);
  return m;
}

export function isMessageTask(e: TaskEntry): boolean {
  if (e.askedBy === "agent") return false;
  // B-142: a settled question, or one sent to the asking agent, is a status line.
  if (e.event === "needs_you" && (e.settled || e.askedOf)) return false;
  return (
    MESSAGE_EVENTS.has(e.event) ||
    (e.event === "needs_you" && (e.needsType === "question" || e.needsType === "step"))
  );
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
 * Marks entries the user has read, each on its own: seen ids
 * after the cursor go to `ahead`, and the cursor then moves over the
 * contiguous run of read (or never counting) entries after it. Unknown ids,
 * non-counting ids and ids at or before the cursor are ignored; the cursor
 * never moves back. Past AHEAD_LIMIT the oldest of `ahead` fall off and the
 * cursor moves to them, reading what is skipped below (a bound on the state).
 */
export function advanceRead(
  entries: readonly PublicEntry[],
  read: ReadState,
  seen: readonly string[],
): ReadState {
  const known = new Map(entries.map((e) => [e.id, e]));
  let cursor = read.cursor;
  const ahead = new Set(read.ahead.filter((id) => chatNum(id) > chatNum(cursor)));
  for (const id of seen) {
    const e = known.get(id);
    if (e && countsForUnread(e) && chatNum(id) > chatNum(cursor)) ahead.add(id);
  }
  const sorted = [...ahead].sort((x, y) => chatNum(x) - chatNum(y));
  if (sorted.length > AHEAD_LIMIT) {
    const dropped = sorted.slice(0, sorted.length - AHEAD_LIMIT);
    for (const id of dropped) ahead.delete(id);
    cursor = dropped[dropped.length - 1] ?? cursor;
  }
  const from = chatNum(cursor);
  for (const e of entries) {
    if (chatNum(e.id) <= from) continue;
    // A silent or lost wake can still release a direct result in full.
    if (e.kind === "task" && e.compact === "pending" && e.audience !== "internal") break;
    if (countsForUnread(e) && !ahead.has(e.id)) break;
    ahead.delete(e.id);
    cursor = e.id;
  }
  // A trailing run of non-counting entries (their own message, a status line)
  // is passed too, which is harmless: they never count.
  return { cursor, ahead: [...ahead].sort((x, y) => chatNum(x) - chatNum(y)) };
}

/**
 * Everything read at once («Mark as read» in the agent menu, B-095): the
 * cursor moves to the newest entry and nothing is kept ahead of it. The
 * cursor never moves back, so an empty or older chat leaves it where it is.
 */
export function readAll(entries: readonly PublicEntry[], read: ReadState): ReadState {
  const newest = newestId(entries.map((e) => e.id));
  const cursor = newest !== null && chatNum(newest) > chatNum(read.cursor) ? newest : read.cursor;
  return { cursor, ahead: read.ahead.filter((id) => chatNum(id) > chatNum(cursor)) };
}

/** The newest of these ids, by chat order (null when there are none). */
export function newestId(ids: Iterable<string>): string | null {
  let best: string | null = null;
  for (const id of ids) if (best === null || chatNum(id) > chatNum(best)) best = id;
  return best;
}

// ----- the "3 new · 14:32" line ---------------------------------------------

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/** "3 new · 14:32", with the date when the first one arrived on another day. */
export function dividerLabel(count: number, firstTs: string, now: Date = new Date()): string {
  const at = new Date(firstTs);
  const time = at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  let when = time;
  if (!sameDay(at, now)) {
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const date = sameDay(at, yesterday)
      ? "yesterday"
      : at.toLocaleDateString("en-GB", {
          day: "numeric",
          month: "short",
          ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
        });
    when = `${date}, ${time}`;
  }
  return `${count} new · ${when}`;
}

// ----- where the line stands during a visit ---------------------------------

export interface Divider {
  slug: string;
  /** The entry the line stands before. */
  id: string;
  ts: string;
}

/**
 * The line stays where it was put while anything under it is unread, so
 * nothing shifts under the reader as messages turn read. It is placed when
 * the chat opens with unread entries, goes once everything was read (B-097,
 * 2026-11-30: it stayed until they left the chat), and comes back above the
 * first new one when something new arrives.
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
  if (unread.count === 0) return null;
  return prev;
}

/** How long the line takes to fade out once everything under it was read (B-097). */
export const LINE_FADE_MS = 700;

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
  /** Its end is above the list: they have scrolled past it. */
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
 * When the user has read an entry, with the page visible
 * and focused all the while:
 *
 * - at rest: its end (bottom edge, or the next entry's top) stayed in view
 *   for `ms`. A short message shows its end at once, so the dwell alone
 *   reads it; a tall one only once they reach its end. If its end leaves
 *   through the bottom (they scrolled back up) the clock restarts.
 * - scrolling on: it stayed on screen for `ms` in one continuous stretch,
 *   its end was seen during that stretch, and they scrolled on past it (its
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
      // Its end is below the list: not reached yet, or they went back up.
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

  nextDeadline(): number | null {
    let next = Infinity;
    for (const s of this.state.values()) if (s.end !== null) next = Math.min(next, s.end + this.ms);
    return Number.isFinite(next) ? next : null;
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

// ----- the "Jump to unread" button ------------------------------------------

/** Where the first unread entry is, seen from the loaded page. */
export type FirstUnreadAt =
  | { at: "page"; rect: Span | null }
  | { at: "before" }
  | { at: "after" }
  | { at: "none" };

/** An entry this close to the list's edge does not count as in view. */
export const JUMP_EDGE_PX = 8;

/**
 * Which way the button points, or null when it hides: it hides
 * only while the first unread entry itself is in view, and points to it
 * otherwise. Other unread entries in view do not hide it: opening a chat at
 * the bottom with unread messages higher up shows ↑.
 */
export function jumpDirection(first: FirstUnreadAt, list: Span): "up" | "down" | null {
  switch (first.at) {
    case "none":
      return null;
    case "before":
      return "up";
    case "after":
      return "down";
    case "page": {
      const r = first.rect;
      // On the page but not drawn (no element): it is above what shows.
      if (!r || r.bottom <= r.top) return "up";
      if (r.bottom <= list.top + JUMP_EDGE_PX) return "up";
      if (r.top >= list.bottom - JUMP_EDGE_PX) return "down";
      return null;
    }
  }
}

/**
 * The first unread entry for the button and the "N new" line: the server's
 * oldest unread when it is off the loaded page and not read here since,
 * else the first unread entry on the page.
 */
export function firstUnread(input: {
  pageIds: readonly string[];
  unreadOnPage: readonly { id: string; ts: string }[];
  server: UnreadSummary | null;
  readHere: ReadonlySet<string>;
}): { id: string; ts: string; at: "page" | "before" | "after" } | null {
  const { pageIds, unreadOnPage, server, readHere } = input;
  const first = pageIds[0];
  const last = pageIds[pageIds.length - 1];
  const off = server?.firstId;
  if (off && server.count > 0 && !readHere.has(off) && !pageIds.includes(off)) {
    const ts = server.firstTs ?? "";
    if (!first || chatNum(off) < chatNum(first)) return { id: off, ts, at: "before" };
    if (chatNum(off) > chatNum(last ?? null) && !unreadOnPage[0])
      return { id: off, ts, at: "after" };
  }
  const p = unreadOnPage[0];
  return p ? { id: p.id, ts: p.ts, at: "page" } : null;
}
