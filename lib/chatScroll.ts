// Where the message list scrolls, as pure rules so they are tested without a browser.

/** Within this many pixels of the end the reader counts as "at the newest message". */
export const AT_BOTTOM_SLACK_PX = 24;

export function isAtBottom(scrollTop: number, scrollHeight: number, clientHeight: number): boolean {
  return scrollHeight - clientHeight - scrollTop <= AT_BOTTOM_SLACK_PX;
}

export interface FollowState {
  /** This chat is shown for the first time (or another agent's chat was opened). */
  firstShow: boolean;
  /** "Jump to latest" just closed a window of older entries. */
  backToLatest: boolean;
  /** The reader was at the newest message before this entry arrived. */
  wasAtBottom: boolean;
  /** The reader sent a message moments ago. */
  justSent: boolean;
}

/**
 * Scroll to the newest entry only when the reader expects it: first show,
 * back to latest, already at the bottom, or after their own send. Otherwise
 * the reading position stays where it is.
 */
export function followNewest(s: FollowState): boolean {
  return s.firstShow || s.backToLatest || s.wasAtBottom || s.justSent;
}

/** How long after a send the next new entry still scrolls the list to the end. */
export const SENT_FOLLOW_MS = 15_000;

/**
 * Where the list goes when the newest entry changes. Opening a chat with
 * unread messages lands on the "N новых" line, not the end; otherwise the
 * rules of followNewest decide between the end and staying put.
 */
export function landing(s: FollowState & { hasUnreadLine: boolean }): "line" | "end" | "stay" {
  if (s.firstShow && s.hasUnreadLine) return "line";
  return followNewest(s) ? "end" : "stay";
}

/** Space left above the "N новых" line when the list lands on it. */
export const LINE_TOP_GAP_PX = 12;

// ----- a new entry arrives while the user reads -------------------
//
// Follow to the bottom only when they were at the bottom just before the entry
// was laid out. The flag kept from their last scroll is not enough: content
// that grows without a scroll (Markdown, frames, the "N новых" line) leaves
// it stale. So the list is measured right before the new entry renders.

/** The list's scroll geometry. */
export interface ListGeometry {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** The first entry showing in the list, and how far its top is from the list's top. */
export interface Anchor {
  id: string;
  offset: number;
}

/** An entry's place on screen. */
export interface Row {
  id: string;
  top: number;
  bottom: number;
}

/** The entry to keep in place: the first one whose bottom is below the list's top. */
export function pickAnchor(rows: readonly Row[], listTop: number): Anchor | null {
  for (const r of rows) if (r.bottom > listTop) return { id: r.id, offset: r.top - listTop };
  return null;
}

/**
 * How far to scroll so the anchor stays where they saw it. Zero where the
 * browser already anchored the scroll (Chrome); the fix where it did not
 * (Safari), or where content above it changed.
 */
export function anchorCorrection(before: Anchor | null, afterOffset: number | null): number {
  if (!before || afterOffset === null) return 0;
  const d = afterOffset - before.offset;
  return Math.abs(d) < 1 ? 0 : d;
}

/**
 * They were at the newest message just before the new entry was laid out: the
 * list was scrolled to its end, or the last entry's bottom showed (a line
 * below it, such as "is writing…", does not count against them).
 * `lastEntryGap` is how far that bottom was below the list's bottom.
 */
export function wasAtBottomBefore(g: ListGeometry | null, lastEntryGap: number | null): boolean {
  if (!g) return true;
  // A hidden list measures 0 × 0: not at the bottom, so nothing moves.
  if (g.clientHeight <= 0) return false;
  if (isAtBottom(g.scrollTop, g.scrollHeight, g.clientHeight)) return true;
  return lastEntryGap !== null && lastEntryGap <= AT_BOTTOM_SLACK_PX;
}

/**
 * Their own send moves the list to the end: the new entry is their message and
 * they sent it moments ago. An agent's reply or a status line never does.
 */
export function followsOwnSend(newestIsHis: boolean, sentAt: number, now: number): boolean {
  return newestIsHis && sentAt > 0 && now - sentAt < SENT_FOLLOW_MS;
}
