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
