// Getting around a long agent chat: the next card that waits on
// the user, when the jump-to-bottom button shows, and when scrolling near an
// edge of the loaded page loads the next one. Pure rules, tested without a browser.

import { chatNum } from "./chatNum.ts";
import type { WaitingItem } from "./waiting.ts";

/** The waiting items that have a card in the chat, in chat order. */
export function waitingInChat(
  items: readonly WaitingItem[],
): (WaitingItem & { entryId: string })[] {
  return items
    .filter((i): i is WaitingItem & { entryId: string } => !!i.entryId)
    .sort((a, b) => chatNum(a.entryId) - chatNum(b.entryId));
}

/**
 * The next waiting card to show, in chat order, after the one shown last
 * (`lastEntryId`), wrapping round. Goes by the card's place in the chat, not
 * an index: a read question drops out of the list and would shift indices.
 * Items without a card are skipped; their "Open thread" leads to them.
 */
export function nextWaiting(
  items: readonly WaitingItem[],
  lastEntryId: string | null,
): (WaitingItem & { entryId: string }) | null {
  const inChat = waitingInChat(items);
  const after = lastEntryId ? chatNum(lastEntryId) : -1;
  return inChat.find((i) => chatNum(i.entryId) > after) ?? inChat[0] ?? null;
}

/** A screen and a half above the end before the jump-to-bottom button shows. */
export const FAR_FROM_END_SCREENS = 1.5;

/**
 * The round "to the newest" button: shown while they read more than a screen
 * and a half above the end, or in a window of older entries (the newest are
 * not loaded there).
 */
export function showToEnd(
  g: { scrollTop: number; scrollHeight: number; clientHeight: number },
  inWindow: boolean,
): boolean {
  if (inWindow) return true;
  if (g.clientHeight <= 0) return false;
  return g.scrollHeight - g.clientHeight - g.scrollTop > g.clientHeight * FAR_FROM_END_SCREENS;
}

/** Within this many pixels of an edge of the loaded page the next page loads. */
export const EDGE_LOAD_PX = 300;

/**
 * Scrolling near an edge of the loaded page loads the page beyond it: older at
 * the top, newer at the bottom of a window of older entries. Only on the
 * user's own scroll, never while a page is loading or a jump is on its way.
 */
export function edgeLoad(s: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  hasMore: boolean;
  hasNewer: boolean;
  inWindow: boolean;
  busy: boolean;
  ownScroll: boolean;
  /** The direction of this scroll: negative is up. */
  dy: number;
}): "older" | "newer" | null {
  if (s.busy || !s.ownScroll || s.clientHeight <= 0) return null;
  if (s.dy < 0 && s.hasMore && s.scrollTop < EDGE_LOAD_PX) return "older";
  const below = s.scrollHeight - s.clientHeight - s.scrollTop;
  if (s.dy > 0 && s.inWindow && s.hasNewer && below < EDGE_LOAD_PX) return "newer";
  return null;
}

/** Thread-only confirmations follow the timeline cards in the same cycle. */
export function nextQuestion(
  items: readonly WaitingItem[],
  outside: readonly WaitingItem[],
  last: string | null,
) {
  const ordered = [...waitingInChat(items), ...items.filter((i) => !i.entryId && i.threadId)];
  const index = ordered.findIndex((i) => (i.entryId ?? i.ref) === last);
  if (index >= 0) return ordered[(index + 1) % ordered.length];
  if (last?.startsWith("c_")) return nextWaiting(items, last) ?? ordered[0];
  return ordered.find((i) => outside.includes(i));
}
