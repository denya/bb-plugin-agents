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
  /** The reader sent this message while at the newest entry. */
  sentAtEnd: boolean;
}

/**
 * Scroll to the newest entry only when the reader expects it: first show,
 * back to latest, already at the bottom, or a send made at the bottom. Otherwise
 * the reading position stays where it is.
 */
export function followNewest(s: FollowState): boolean {
  return s.firstShow || s.backToLatest || s.wasAtBottom || s.sentAtEnd;
}

/** An older window never shows the newest message, even at its own bottom. */
export function sendFollows(atEndAtSend: boolean, inWindow: boolean): boolean {
  return atEndAtSend && !inWindow;
}

/** How long an eligible send can make its matching entry follow to the end. */
export const SENT_FOLLOW_MS = 15_000;

/**
 * Where the list goes when the newest entry changes. Opening a chat with
 * unread messages lands on the "N new" line, not the end; otherwise the
 * rules of followNewest decide between the end and staying put.
 */
export function landing(
  s: FollowState & {
    hasUnreadLine: boolean;
    /**
     * B-047 (AGT-22): this visit landed on the end from a cached page that had
     * no "N new" line, and the reader has not scrolled since: the fresh page
     * that brings the line is still the opening of the chat.
     */
    lineLate?: boolean;
  },
): "line" | "end" | "stay" {
  if ((s.firstShow || s.lineLate) && s.hasUnreadLine) return "line";
  return followNewest(s) ? "end" : "stay";
}

/** AGT-54: the most entries a page grows to while the reader stays above its end. */
export const GROW_CAP = 600;

/**
 * B-059 (AGT-54): the newest page slides by each new entry, so what the reader
 * reads near its top drops off and the list jumps. While they read above the
 * end, the page grows instead: the entries of the shown page older than the
 * fresh page's first stay in front of it (up to `cap`; past it, the oldest go).
 * Pages that do not overlap (another window) are taken as they come.
 */
export function growPage<T extends { id: string }>(
  shown: readonly T[],
  fresh: readonly T[],
  num: (id: string) => number,
  cap = GROW_CAP,
): T[] {
  const first = fresh[0];
  const last = shown[shown.length - 1];
  if (!first || !last || !shown[0]) return [...fresh];
  const from = num(first.id);
  // No overlap, or the fresh page starts at or before the shown one: nothing kept.
  if (from > num(last.id) || from <= num(shown[0].id)) return [...fresh];
  const kept = shown.filter((e) => num(e.id) < from);
  const all = [...kept, ...fresh];
  return all.length > cap ? all.slice(all.length - cap) : all;
}

/**
 * B-137 (AGT-126): the row they pressed stays where it was, whatever loads
 * above it or arrives below, until they scroll themselves, open another chat,
 * a navigation of ours takes the view, or this long has passed.
 */
export const PRESS_HOLD_MS = 10_000;

/** B-137: a press still holds its row: pressed less than PRESS_HOLD_MS ago and the row is on the page. */
export function pressHeld(at: number, now: number, connected: boolean): boolean {
  return connected && now - at >= 0 && now - at < PRESS_HOLD_MS;
}

/**
 * B-137: a landing decided while a press holds its row. Opening the chat and
 * a send made at the end still land; anything else (a fresher page, an arrival, a late
 * "N new" line) leaves the view where the press put it.
 */
export function landingWhileHeld(
  where: "line" | "end" | "stay",
  s: { held: boolean; firstShow: boolean; sentAtEnd: boolean },
): "line" | "end" | "stay" {
  if (!s.held || s.firstShow || s.sentAtEnd) return where;
  return "stay";
}

/** AGT-22: how long after opening a chat a fresh page's "N new" line still counts as its opening. */
export const LINE_LATE_MS = 5_000;

/** Space left above the "N new" line when the list lands on it. */
export const LINE_TOP_GAP_PX = 12;

// ----- a new entry arrives while the user reads -------------------
//
// Follow to the bottom only when they were at the bottom just before the entry
// was laid out. The flag kept from their last scroll is not enough: content
// that grows without a scroll (Markdown, frames, the "N new" line) leaves
// it stale. So the list is measured right before the new entry renders.

/** The list's scroll geometry. */
export interface ListGeometry {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** An element's place on screen. */
export interface Placed<T> {
  node: T;
  top: number;
  bottom: number;
}

/**
 * What to keep in place while they read (2026-11-30, B-045): the element at
 * the list's top edge, found as Chrome's scroll anchoring finds it. Through
 * the children in order, the first one that starts in view; one cut by the top
 * edge is entered and searched the same way, and is itself the anchor when
 * nothing inside it starts in view. So a change in the part of an entry above
 * the view, or in view below the anchor, never moves what they read, and the
 * anchor never undoes Chrome's own.
 */
export function findAnchor<T>(
  children: (of: T | null) => readonly Placed<T>[],
  listTop: number,
  listBottom: number,
  of: T | null = null,
): Placed<T> | null {
  for (const c of children(of)) {
    if (c.bottom <= listTop) continue;
    if (c.top >= listBottom) return null;
    if (c.top >= listTop - 0.5) return c;
    return findAnchor(children, listTop, listBottom, c.node) ?? c;
  }
  return null;
}

/**
 * How far to scroll so the anchor stays where they saw it. Zero where the
 * browser already anchored the scroll (Chrome); the fix where it did not
 * (Safari), or where content above it changed.
 */
export function anchorCorrection(before: number | null, after: number | null): number {
  if (before === null || after === null) return 0;
  const d = after - before;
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

// ----- our own jump under way --------------------------------------
//
// "Jump to unread" scrolls smoothly up from the bottom. An entry arriving in
// its first frames (a worker's status line) measured the list as still at
// the bottom and followed it to the end, so the jump landed on the newest
// message. While a jump settles the list is never at the bottom, no landing
// moves it, and its scroll events load no page.

/** How long a jump of ours owns the scroll. */
export const JUMP_SETTLE_MS = 1500;

/** A jump of ours still owns the scroll. */
export function jumping(jumpUntil: number, now: number): boolean {
  return now < jumpUntil;
}

/** At the bottom before an entry arrived, unless a jump of ours is under way. */
export function atBottomOnArrival(measured: boolean, jumpUntil: number, now: number): boolean {
  return measured && !jumping(jumpUntil, now);
}

/**
 * Match the arriving entry to a recent send made while at the end.
 * An agent's reply or a status line cannot consume the send stamp.
 */
export function followsOwnSend(newestIsHis: boolean, sentAtEndTime: number, now: number): boolean {
  return newestIsHis && sentAtEndTime > 0 && now - sentAtEndTime < SENT_FOLLOW_MS;
}

// ----- the landing follows late growth (2026-11-30, B-124) ----------------------
//
// A chat opened on its newest message (or on the "N new" line) and then grew:
// task cards whose data came a moment later, a chart's frame, Markdown. The
// browser's own scroll anchoring moved the list to keep what was on screen,
// its scroll event came after our 150 ms window and counted as theirs, so
// the second landing pass at +400 ms was cancelled and the reading keeper
// held the list 500 px above its end. Now the landing follows every change of
// size until they scroll the list themselves (a wheel, a moving finger, a
// scrolling key, or a scroll that changed no size); until then no scroll
// event is theirs. A press or a resting finger does not end it: a tap while
// a slow chat still loads must not leave it short of its end. A press that
// itself changes the content's height does (pressChangedContent).

/** Where a landing keeps the list while it follows: the end or the "N new" line. */
export type LandingFollow = "end" | "line" | null;

/** The events that may carry a scroll of theirs (scrollsByInput decides). */
export const OWN_SCROLL_INPUTS = ["wheel", "touchmove", "keydown"] as const;

const SCROLL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
  "Spacebar",
]);

/**
 * Whether an input of theirs means to scroll the list: the first such input
 * ends the landing's follow. A wheel and a moving finger do; a key only if
 * it scrolls. A tap, a press and a resting finger never reach this (they are
 * not listened for), so the follow goes on under them.
 */
export function scrollsByInput(type: string, key?: string | null): boolean {
  if (type === "wheel" || type === "touchmove") return true;
  return type === "keydown" && SCROLL_KEYS.has(key ?? "");
}

/**
 * Their press changed the content's height (a folded message opened, a fold
 * line): that change is theirs, not late growth. The follow ends there, or
 * the list would land again and carry the control away from under the
 * finger. Heights are the content's, just before the press and one frame
 * after it; a press that changes nothing leaves the follow on.
 */
export function pressChangedContent(before: number, after: number): boolean {
  return Math.abs(after - before) >= 1;
}

/**
 * Whether a landing's first frame still scrolls the list. A navigation of
 * ours that began since the landing was decided, or a jump under way, owns
 * the view: never (a follow left armed through a jump would land after it).
 * Their own scroll since then: only a chat shown for the first time lands,
 * once and without following. They have seen nothing of it yet, and a finger
 * moving while a slow chat opens must not leave it at the top of its page.
 */
export function firstFrameLands(s: {
  navTookOver: boolean;
  jumping: boolean;
  stillFollowing: boolean;
  firstShow: boolean;
}): boolean {
  if (s.navTookOver || s.jumping) return false;
  return s.stillFollowing || s.firstShow;
}

/**
 * What the landing does when the content changes size: land again on its
 * target, wait (a jump of ours owns the scroll), or stop following. A line
 * that left the page (read, faded) stops it: falling back to the end would
 * move what they read without a touch of theirs.
 */
export function followStep(
  follow: LandingFollow,
  s: { jumping: boolean; lineOnPage: boolean },
): "end" | "line" | "wait" | "stop" {
  if (!follow) return "stop";
  if (s.jumping) return "wait";
  if (follow === "line" && !s.lineOnPage) return "stop";
  return follow;
}

/**
 * A scroll event is theirs only outside our own scroll's window and while
 * no landing follows: a scroll while it follows is ours or the browser's
 * anchoring as the content grew.
 */
export function ownScrollEvent(
  now: number,
  ownScrollUntil: number,
  follow: LandingFollow,
): boolean {
  return now >= ownScrollUntil && !follow;
}

/**
 * While a landing follows, a scroll that came with no change of size and
 * moved the list off where the landing left it is theirs, though it sent no
 * input we listen for (the scrollbar, find in page, focus moving into the
 * list, a selection dragged past the edge). Growth and
 * the browser's anchoring always change a size, and the observer lands again
 * before their scroll event, so they never count.
 */
export function followTakenOver(landed: ListGeometry | null, now: ListGeometry): boolean {
  if (!landed) return false;
  if (Math.abs(now.scrollHeight - landed.scrollHeight) >= 1) return false;
  if (Math.abs(now.clientHeight - landed.clientHeight) >= 1) return false;
  return Math.abs(now.scrollTop - landed.scrollTop) > 1;
}

// B-206 AC5: folding a stack near the end of the chat shrinks the list and the
// browser clamps the scroll, so the stack's header drops. A spacer under the
// list takes the lost height. It shrinks by whatever of it is out of view, so
// it never moves what they see and is gone once they scroll up past it.
export function holdAfterFold(hold: number, shift: number): number {
  return shift > 0.5 ? hold + shift : hold;
}

export function holdTrim(
  hold: number,
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
): number {
  const below = scrollHeight - clientHeight - scrollTop;
  return below > 0 ? Math.max(0, hold - below) : hold;
}

// ----- a page loaded at an edge (AGT-436) -------------------------------------
//
// Scrolling up loads a window of older entries that replaces the page. The
// entries they were reading stay where they were: the ones in view are noted
// by id in the render that brings the new page (the old page still on
// screen), and the first of them found on the new page goes back to its
// distance from the list's top in the same commit. Only entries count: a
// button, a day line or the "N new" line is never an anchor.

/** An entry in view and its distance from the list's top, before the new page. */
export interface PageAnchor {
  id: string;
  offset: number;
}

/**
 * The most entries in view noted as anchors: the first is used, the rest stand in when it
 * left the page. All of them stay mounted through the change, so this covers a tall screen.
 */
export const PAGE_ANCHORS = 40;

/**
 * How far to scroll so the first anchor still on the new page is back where
 * it was, or null when none of them is on it. `offsetNow` gives an entry's
 * distance from the list's top on the new page, or null when it is not there.
 */
export function pageShift(
  anchors: readonly PageAnchor[],
  offsetNow: (id: string) => number | null,
): { id: string; shift: number } | null {
  for (const a of anchors) {
    const now = offsetNow(a.id);
    if (now === null) continue;
    return { id: a.id, shift: anchorCorrection(a.offset, now) };
  }
  return null;
}

/**
 * The entry a page loaded at an edge must still reach, or the list ends above
 * what they read and the browser clamps the scroll: the last one that starts
 * within a screen below the view (paging back), the first one that ends within
 * a screen above it (paging on). `rows` are the mounted entries in order.
 */
export function keepEdge<T>(
  rows: readonly Placed<T>[],
  listTop: number,
  listBottom: number,
  dir: "older" | "newer",
): T | null {
  const screen = listBottom - listTop;
  const near = rows.filter((r) =>
    dir === "older" ? r.top < listBottom + screen : r.bottom > listTop - screen,
  );
  return (dir === "older" ? near[near.length - 1] : near[0])?.node ?? null;
}

// ----- a page waits for the list to stop (AGT-435) ----------------------------
//
// A page that comes while the list still moves (a finger on the screen, a
// flick's momentum, a wheel) waits on screen-side: the old page stays until
// the list stops, and only then the new one goes in with the entries they
// read put back. Scrolling a moving list fights the motion: iOS runs a
// flick's momentum in its own process and its position wins over ours, so
// the list ended tens of pixels off. A stopped list takes the shift exactly.

/** The list counts as stopped this long after its last scroll event. */
export const PAGE_SETTLE_MS = 120;

/** The list has stopped: no finger on it and no scroll event for PAGE_SETTLE_MS. */
export function listSettled(lastMove: number, touching: boolean, now: number): boolean {
  return !touching && now - lastMove >= PAGE_SETTLE_MS;
}

/** How long until the list counts as stopped, if nothing moves it meanwhile. */
export function settleIn(lastMove: number, now: number): number {
  return Math.max(0, PAGE_SETTLE_MS - (now - lastMove));
}
