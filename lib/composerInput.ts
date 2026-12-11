// Keyboard and paste rules of the Agents composer, as in BB's own composer.
// Pure functions, so the rules are tested without a browser.

export interface EnterKey {
  key: string;
  /** KeyboardEvent.code: "Enter" or "NumpadEnter" for a physical key. */
  code?: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey?: boolean;
  /** KeyboardEvent.isComposing: an IME or dictation is still composing text. */
  isComposing: boolean;
  /** 229 while an IME owns the key (Safari sends Enter after compositionend with it). */
  keyCode: number;
}

export interface EnterContext {
  /** BB's touch test: `(pointer: coarse)`. */
  touch: boolean;
  /** Command is the Mod key (macOS, iOS); elsewhere it is Control. */
  mac: boolean;
  /** Safari on an iPad, where BB gives a physical Enter key the desktop rules. */
  ipad?: boolean;
  /** Milliseconds since the last compositionend (Infinity if none). */
  sinceCompositionEnd?: number;
}

/**
 * What a key does in the composer:
 * "send" sends the message; "newline" inserts a line break; "none" does
 * nothing (BB binds nothing to that combination); "default" leaves the key to
 * the browser (not Enter, or an IME owns it).
 */
export type EnterAction = "send" | "newline" | "none" | "default";

/** BB ignores a physical Enter on an iPad this long after an IME commit. */
export const IPAD_COMPOSITION_GUARD_MS = 500;

/**
 * BB's own composer rules (bundled bb--composer; measured in BB 2026-11-30).
 * Desktop: Enter, Cmd/Ctrl+Enter and Alt+Enter send; Shift+Enter is a new
 * line; Shift with another modifier does nothing.
 * Touch (`pointer: coarse`): nothing sends. Enter and Shift+Enter are new
 * lines, Mod+Enter (Cmd on Apple, Ctrl elsewhere) too, other modifiers do
 * nothing. Safari on an iPad gives a physical Enter key the desktop rules.
 * A composing IME or dictation never sends.
 * BB's Cmd+Enter runs a second action only on a running thread (queue or
 * steer, swapped by its steerActiveThreadOnEnter setting). The agent chat has
 * one Send, so here, as in an idle BB thread, Cmd+Enter sends like Enter.
 */
export function enterAction(e: EnterKey, ctx: EnterContext): EnterAction {
  if (e.key !== "Enter") return "default";
  if (e.isComposing || e.keyCode === 229) return "default";
  const ipadKey = !!ctx.ipad && (e.code === "Enter" || e.code === "NumpadEnter");
  if (ipadKey && (ctx.sinceCompositionEnd ?? Number.POSITIVE_INFINITY) < IPAD_COMPOSITION_GUARD_MS)
    return "default";
  const desktop = !ctx.touch || ipadKey;
  const alt = !!e.altKey;
  const plain = !e.metaKey && !e.ctrlKey && !alt;
  if (plain && (e.shiftKey || !desktop)) return "newline";
  if (desktop) return e.shiftKey ? "none" : "send";
  // Touch with a modifier: only Mod+Enter alone adds a line.
  const modOnly = ctx.mac
    ? e.metaKey && !e.ctrlKey && !alt && !e.shiftKey
    : e.ctrlKey && !e.metaKey && !alt && !e.shiftKey;
  return modOnly ? "newline" : "none";
}

/** Shorthand: does this key send? */
export function enterSends(e: EnterKey, touch: boolean, mac = true): boolean {
  return enterAction(e, { touch, mac }) === "send";
}

export interface NavigatorLike {
  vendor: string;
  userAgent: string;
  platform: string;
  maxTouchPoints: number;
}

/** Safari on an iPad (also one that reports itself as a Mac), as BB tests it. */
export function isIPadSafari(nav: NavigatorLike): boolean {
  const safari = /Apple Computer/u.test(nav.vendor) && /\bAppleWebKit\//u.test(nav.userAgent);
  const ipad = nav.platform === "iPad" || (nav.platform === "MacIntel" && nav.maxTouchPoints > 2);
  return safari && ipad;
}

/** Command is the Mod key on Apple platforms, as in BB's keymap. */
export const isApplePlatform = (platform: string): boolean =>
  /Mac|iPhone|iPad|iPod/u.test(platform);

/** The on-screen keyboard's Enter label (BB: "enter" on touch, "send" otherwise). */
export const enterKeyHint = (touch: boolean): "enter" | "send" => (touch ? "enter" : "send");

/** A coarse pointer (phone, tablet): BB's own test for its mobile composer. */
export const TOUCH_QUERY = "(pointer: coarse)";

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

/** Never crush the composer below one comfortable input line when a keyboard shrinks the viewport. */
export const COMPOSER_MIN_MAX_HEIGHT = 56;

/** Height for the text: its own height, capped; the cap leaves the rest to scrolling. */
export function composerHeight(scrollHeight: number, maxHeight: number): number {
  return Math.min(scrollHeight, maxHeight);
}

/**
 * Effective max height for the textarea: respects the CSS cap, the live
 * visualViewport (which shrinks before `--bb-shell-height` updates or when a
 * standalone PWA resolves `100lvh`), and the panel height so pasting long text
 * never pushes the composer taller than its container.
 */
export function composerMaxHeight({
  cssMax,
  viewportHeight,
  panelHeight,
}: {
  cssMax: number;
  viewportHeight: number;
  panelHeight: number;
}): number {
  const caps: number[] = [];
  if (Number.isFinite(cssMax) && cssMax > 0) caps.push(cssMax);
  if (Number.isFinite(viewportHeight) && viewportHeight > 0) caps.push(viewportHeight * 0.4);
  if (Number.isFinite(panelHeight) && panelHeight > 0) caps.push(panelHeight * 0.45);
  if (caps.length === 0) return Number.POSITIVE_INFINITY;
  const floor =
    Number.isFinite(panelHeight) && panelHeight > 0
      ? Math.min(COMPOSER_MIN_MAX_HEIGHT, panelHeight)
      : COMPOSER_MIN_MAX_HEIGHT;
  return Math.max(floor, Math.min(...caps));
}

export interface ScrollResetTarget {
  parentElement: ScrollResetTarget | null;
  scrollTop: number;
  scrollLeft: number;
  style?: { overflowY?: string };
  dataset?: Record<string, string | undefined>;
  hasAttribute(name: string): boolean;
}

export interface ScrollResetWindow {
  scrollX: number;
  scrollY: number;
  scrollTo(x: number, y: number): void;
}

export const isNonScrollableOverflow = (overflow: string): boolean =>
  overflow === "hidden" || overflow === "clip";

export function isScrollGuardTarget(el: ScrollResetTarget, overflowY: string): boolean {
  if (el.hasAttribute("data-agents-chat-list")) return false;
  if (overflowY === "auto" || overflowY === "scroll") return false;
  return (
    isNonScrollableOverflow(overflowY) ||
    el.dataset?.testid === "plugin-panel-body" ||
    el.hasAttribute("data-app-content-shell")
  );
}

/**
 * iOS WebKit still scrolls `overflow: hidden` ancestors and `window` when
 * pasting or refocusing near a tall keyboard, trapping the composer off-screen.
 * Clear any accidental offset on non-scrollable containers without touching
 * the chat message list or scrollable drawers.
 */
export function resetAccidentalScroll(
  from: ScrollResetTarget | null,
  win?: ScrollResetWindow | null,
  readOverflow?: (el: ScrollResetTarget) => string,
): number {
  let resets = 0;
  let cur = from?.parentElement ?? null;
  while (cur) {
    const overflowY = readOverflow
      ? readOverflow(cur)
      : typeof getComputedStyle === "function" &&
          typeof Element !== "undefined" &&
          cur instanceof Element
        ? getComputedStyle(cur).overflowY
        : (cur.style?.overflowY ?? "");
    if (isScrollGuardTarget(cur, overflowY)) {
      if (cur.scrollTop !== 0) {
        cur.scrollTop = 0;
        resets += 1;
      }
      if (cur.scrollLeft !== 0) {
        cur.scrollLeft = 0;
        resets += 1;
      }
    }
    cur = cur.parentElement;
  }
  if (win && (win.scrollY !== 0 || win.scrollX !== 0)) {
    win.scrollTo(0, 0);
    resets += 1;
  }
  return resets;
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

/**
 * Label of the Send button, BB's own words from its recording bar: "Send voice
 * input" while recording, "Transcribing and sending" once pressed.
 */
export function sendLabel(voice: boolean, sendingVoice: boolean): string {
  if (sendingVoice) return "Transcribing and sending";
  return voice ? "Send voice input" : "Send";
}

/** BB's voice textarea names its Mic start/warning buttons and Stop button so. */
export const BB_VOICE_START_LABEL = "Start voice input";
export const BB_VOICE_WARNING_LABEL = "Microphone warning: open voice preferences";
export const BB_VOICE_STOP_LABEL = "Stop and add text";
export const BB_VOICE_TRANSCRIBING_LABEL = "Transcribing voice input";

export function isVoiceStartLabel(label: string | null | undefined): boolean {
  return label === BB_VOICE_START_LABEL || label === BB_VOICE_WARNING_LABEL;
}

export function voiceStatusLabel(
  voice: boolean,
  sendingVoice: boolean,
  transcribing = false,
): string | null {
  if (!voice) return null;
  return sendingVoice || transcribing ? "Transcribing…" : "Recording…";
}

/**
 * What Send does with BB's Stop button found in the composer (its aria-label,
 * whether it is disabled): press it, wait for the transcript already on its
 * way, or give up because BB's controls changed (then nothing is armed, so
 * Send is never a dead button).
 */
export function stopPlan(
  found: { label: string; disabled: boolean } | null,
): "click" | "wait" | "missing" {
  if (!found) return "missing";
  if (found.label === BB_VOICE_TRANSCRIBING_LABEL) return "wait";
  if (found.label === BB_VOICE_STOP_LABEL) return found.disabled ? "wait" : "click";
  return "missing";
}

/**
 * Send was pressed while recording; voice input has now finished. Send only
 * when the transcript arrived (the text changed and is not empty). A failed or
 * cancelled recording leaves the text as it was: then nothing goes out, and
 * The user sees BB's failed-recording row with Retry.
 */
export function voiceSendReady(textAtStop: string, now: string): boolean {
  return now !== textAtStop && now.trim().length > 0;
}

/**
 * Bottom padding of the textarea. At rest BB's microphone sits at the right
 * of the single line, so the text keeps only a little room below. While
 * recording, BB draws a full-width bar (Cancel ×, level, Stop) along the
 * bottom: the textarea then keeps BB's own padding (undefined), so the bar
 * sits under the text and never covers the placeholder.
 */
export const textareaPaddingBottom = (voice: boolean): string | undefined =>
  voice ? undefined : "0.5rem";
