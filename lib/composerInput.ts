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

// Voice input, as in BB's own composer: while it records, Send stays the one
// primary button. Pressing it stops the recording and sends the text with the
// transcript; the separate Stop button only adds the transcript to the text.

export interface SendInput {
  text: string;
  /** BB's voice input is recording or transcribing. */
  voice: boolean;
  uploading: number;
}

/** Send is enabled with text, or while voice input runs (it then stops and sends). */
export function sendEnabled(s: SendInput): boolean {
  if (s.uploading > 0) return false;
  return s.voice || s.text.trim().length > 0;
}

/** What pressing Send does now: send the text, or stop voice input and send after it. */
export function sendAction(s: SendInput): "send" | "stop-and-send" | "none" {
  if (!sendEnabled(s)) return "none";
  return s.voice ? "stop-and-send" : "send";
}

/** Label of the Send button in each state. */
export const sendLabel = (voice: boolean): string => (voice ? "Stop and send" : "Send");

/** Name BB gives its own button that stops recording and adds the transcript. */
export const BB_VOICE_STOP_LABEL = "Stop and add text";

/**
 * Send was pressed while recording; voice input has now finished. Send only
 * when the transcript arrived (the text changed and is not empty). A failed or
 * cancelled recording leaves the text as it was: then nothing goes out, and
 * the user sees BB's failed-recording row with Retry.
 */
export function voiceSendReady(textAtStop: string, now: string): boolean {
  return now !== textAtStop && now.trim().length > 0;
}

/** How long a pending voice send waits for the transcript after recording ends. */
export const VOICE_SEND_GRACE_MS = 1500;

/**
 * Bottom padding of the textarea. At rest BB's microphone sits at the right
 * of the single line, so the text keeps only a little room below. While
 * recording, BB draws a full-width bar (Cancel ×, level, Stop) along the
 * bottom: the textarea then keeps BB's own padding (undefined), so the bar
 * sits under the text and never covers the placeholder.
 */
export const textareaPaddingBottom = (voice: boolean): string | undefined =>
  voice ? undefined : "0.5rem";
