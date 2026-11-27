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
