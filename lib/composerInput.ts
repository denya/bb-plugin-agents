// Keyboard and paste rules of the Agents composer, as in BB's own composer.
// Pure functions, so the rules are tested without a browser.

export interface EnterKey {
  key: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  /** KeyboardEvent.isComposing: an IME or dictation is still composing text. */
  isComposing: boolean;
  /** 229 while an IME owns the key (Safari sends Enter after compositionend with it). */
  keyCode: number;
}

/**
 * What Enter does: "send" or nothing (the textarea adds a new line).
 * Desktop: Enter sends, Shift+Enter is a new line, Cmd/Ctrl+Enter sends.
 * Touch: Enter is a new line; the send button sends.
 * A composing IME or dictation never sends.
 */
export function enterSends(e: EnterKey, touch: boolean): boolean {
  if (e.key !== "Enter") return false;
  if (e.isComposing || e.keyCode === 229) return false;
  if (e.metaKey || e.ctrlKey) return true;
  if (touch || e.shiftKey) return false;
  return true;
}

/** The on-screen keyboard's Enter label. */
export const enterKeyHint = (touch: boolean): "enter" | "send" => (touch ? "enter" : "send");

/** A phone or tablet without a mouse: no hover and a coarse pointer. */
export const TOUCH_QUERY = "(hover: none) and (pointer: coarse)";

/**
 * Paste: files become attachments only when the clipboard carries no text.
 * Text with a picture beside it (Notes, Word, a browser) pastes as text, line
 * breaks kept by the textarea itself.
 */
export function pasteTakesFiles(types: readonly string[], fileCount: number): boolean {
  return fileCount > 0 && !types.includes("text/plain");
}

/** The textarea grows with its text up to 40 % of the window, then scrolls. */
export const COMPOSER_MAX_HEIGHT = "calc(var(--bb-shell-height, 100dvh) * 0.4)";

/** Height for the text: its own height, capped; the cap leaves the rest to scrolling. */
export function composerHeight(scrollHeight: number, maxHeight: number): number {
  return Math.min(scrollHeight, maxHeight);
}

/** How far a finger may slide on the Send button and still count as a tap (BB's own value). */
export const TAP_SLOP_PX = 10;

export interface Point {
  x: number;
  y: number;
}

export interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * A touch on the Send button that should send: the finger moved no more than
 * TAP_SLOP_PX and was lifted inside the button. Sending on lift, not on the
 * click that iOS synthesises later, is what makes one tap enough.
 */
export function isTap(start: Point, end: Point, box: Box): boolean {
  if (Math.hypot(end.x - start.x, end.y - start.y) > TAP_SLOP_PX) return false;
  return end.x >= box.left && end.x < box.right && end.y >= box.top && end.y < box.bottom;
}

/**
 * A send failed: put its text back without losing what was typed meanwhile.
 * The failed text comes first, the newer text after a blank line.
 */
export function restoreDraft(failed: string, current: string): string {
  if (!current.trim()) return failed;
  if (!failed.trim()) return current;
  return `${failed}\n\n${current}`;
}

/** The collapse after a send: quick and gentle, and none at all with reduced motion. */
export const COLLAPSE_MS = 180;
export const COLLAPSE_EASE = "cubic-bezier(0.2, 0, 0, 1)";
