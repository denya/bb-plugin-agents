// UI fixes 2026-11-27: the composer's keys, paste and height, as in BB's own composer.

import { expect, test } from "bun:test";
import {
  COMPOSER_MAX_HEIGHT,
  composerHeight,
  type EnterAction,
  type EnterKey,
  enterAction,
  enterKeyHint,
  enterSends,
  isApplePlatform,
  isIPadSafari,
  isTap,
  pasteTakesFiles,
  restoreDraft,
  sendAction,
  sendEnabled,
  stopPlan,
  TAP_SLOP_PX,
  TOUCH_QUERY,
  voiceSendReady,
} from "./composerInput.ts";

const key = (over: Partial<EnterKey> = {}) => ({
  key: "Enter",
  code: "Enter",
  shiftKey: false,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  isComposing: false,
  keyCode: 13,
  ...over,
});

// The table measured in BB's own composer on 2026-11-30 (headless Chrome,
// real key events): desktop 1280 px with a mouse, phone 360 px with touch.
const MAC_DESKTOP = { touch: false, mac: true };
const PHONE = { touch: true, mac: true };
const combos: [string, Partial<ReturnType<typeof key>>, EnterAction, EnterAction][] = [
  ["Enter", {}, "send", "newline"],
  ["Shift+Enter", { shiftKey: true }, "newline", "newline"],
  ["Cmd+Enter", { metaKey: true }, "send", "newline"],
  ["Ctrl+Enter", { ctrlKey: true }, "send", "none"],
  ["Alt+Enter", { altKey: true }, "send", "none"],
  ["Cmd+Shift+Enter", { metaKey: true, shiftKey: true }, "none", "none"],
  ["Cmd+Alt+Enter", { metaKey: true, altKey: true }, "send", "none"],
];
test("desktop and phone Enter combinations follow BB's composer", () => {
  for (const [name, over, desktop, phone] of combos) {
    expect(enterAction(key(over), MAC_DESKTOP), `desktop ${name}`).toBe(desktop);
    expect(enterAction(key(over), PHONE), `phone ${name}`).toBe(phone);
  }
  expect(enterAction(key({ key: "a" }), MAC_DESKTOP)).toBe("default");
});

test("touch off macOS: Ctrl is Mod, so Ctrl+Enter adds a line and Cmd does nothing", () => {
  const ctx = { touch: true, mac: false };
  expect(enterAction(key({ ctrlKey: true }), ctx)).toBe("newline");
  expect(enterAction(key({ metaKey: true }), ctx)).toBe("none");
});

test("sending and keyboard hints follow the desktop or touch mode", () => {
  expect(TOUCH_QUERY).toBe("(pointer: coarse)");
  expect(enterSends(key(), false)).toBe(true);
  expect(enterSends(key(), true)).toBe(false);
  expect(enterKeyHint(false)).toBe("send");
  expect(enterKeyHint(true)).toBe("enter");
});

test("iPad Safari: a physical Enter follows the desktop rules", () => {
  const ipad = { touch: true, mac: true, ipad: true };
  expect(enterAction(key({ code: "Enter" }), ipad)).toBe("send");
  expect(enterAction(key({ code: "NumpadEnter", metaKey: true }), ipad)).toBe("send");
  expect(enterAction(key({ code: "Enter", shiftKey: true }), ipad)).toBe("newline");
  // The on-screen keyboard's Return has no physical code: a new line.
  expect(enterAction(key({ code: "" }), ipad)).toBe("newline");
  // Within 500 ms of an IME commit the Enter belongs to the IME.
  expect(enterAction(key({ code: "Enter" }), { ...ipad, sinceCompositionEnd: 120 })).toBe(
    "default",
  );
  expect(enterAction(key({ code: "Enter" }), { ...ipad, sinceCompositionEnd: 800 })).toBe("send");
});

test("iPad detection as BB's: Safari vendor and an iPad platform or a touch Mac", () => {
  const safari = { vendor: "Apple Computer, Inc.", userAgent: "Mozilla/5.0 AppleWebKit/605.1.15" };
  expect(isIPadSafari({ ...safari, platform: "iPad", maxTouchPoints: 5 })).toBe(true);
  expect(isIPadSafari({ ...safari, platform: "MacIntel", maxTouchPoints: 5 })).toBe(true);
  expect(isIPadSafari({ ...safari, platform: "MacIntel", maxTouchPoints: 0 })).toBe(false);
  expect(
    isIPadSafari({ ...safari, vendor: "Google Inc.", platform: "iPad", maxTouchPoints: 5 }),
  ).toBe(false);
  expect(isApplePlatform("MacIntel")).toBe(true);
  expect(isApplePlatform("Win32")).toBe(false);
});

test("an IME or dictation still composing owns Enter, even with Cmd", () => {
  expect(enterAction(key({ isComposing: true }), MAC_DESKTOP)).toBe("default");
  expect(enterAction(key({ isComposing: true, metaKey: true }), MAC_DESKTOP)).toBe("default");
  // Safari: Enter after compositionend arrives with keyCode 229.
  expect(enterAction(key({ keyCode: 229 }), MAC_DESKTOP)).toBe("default");
  expect(enterAction(key({ keyCode: 229 }), PHONE)).toBe("default");
});

test("paste: text with a picture stays text; files alone become attachments", () => {
  expect(pasteTakesFiles(["text/plain", "text/html", "Files"], 1)).toBe(false);
  expect(pasteTakesFiles(["Files"], 2)).toBe(true);
  expect(pasteTakesFiles(["text/plain"], 0)).toBe(false);
});

test("the text grows to 40 % of the window, then scrolls", () => {
  expect(COMPOSER_MAX_HEIGHT).toBe("calc(var(--bb-shell-height, 100dvh) * 0.4)");
  expect(composerHeight(120, 337.6)).toBe(120);
  expect(composerHeight(900, 337.6)).toBe(337.6);
});

const box = { left: 100, right: 140, top: 700, bottom: 740 };

test("a tap on Send: small movement, lifted inside the button", () => {
  expect(isTap({ x: 120, y: 720 }, { x: 120, y: 720 }, box)).toBe(true);
  expect(isTap({ x: 120, y: 720 }, { x: 120 + TAP_SLOP_PX, y: 720 }, box)).toBe(true);
});

test("not a tap: slid past the slop, or lifted outside the button", () => {
  expect(isTap({ x: 120, y: 720 }, { x: 120 + TAP_SLOP_PX + 1, y: 720 }, box)).toBe(false);
  expect(isTap({ x: 135, y: 720 }, { x: 141, y: 720 }, box)).toBe(false);
  expect(isTap({ x: 120, y: 738 }, { x: 120, y: 740 }, box)).toBe(false);
});

test("a failed send puts its text back without dropping newer text", () => {
  expect(restoreDraft("long draft", "")).toBe("long draft");
  expect(restoreDraft("long draft", "  ")).toBe("long draft");
  expect(restoreDraft("long draft", "typed since")).toBe("long draft\n\ntyped since");
});

const composerState = (text: string, voice = false, uploading = 0) => ({ text, voice, uploading });

test("voice input: recording enables Send without text, uploads hold Send, Stop transitions safely", () => {
  expect(sendEnabled(composerState(""))).toBe(false);
  expect(sendEnabled(composerState("", true))).toBe(true);
  expect(sendAction(composerState("", true))).toBe("stop-and-send");
  expect(sendEnabled(composerState("hi", false, 1))).toBe(false);
  expect(sendEnabled(composerState("", true, 2))).toBe(false);
  expect(sendAction(composerState("", true, 1))).toBe("none");
  expect(stopPlan({ label: "Stop and add text", disabled: false })).toBe("click");
  expect(stopPlan({ label: "Stop and add text", disabled: true })).toBe("wait");
  expect(stopPlan({ label: "Transcribing voice input", disabled: true })).toBe("wait");
  expect(stopPlan(null)).toBe("missing");
  expect(stopPlan({ label: "Something else", disabled: false })).toBe("missing");
});

test("voice transcript sends only after non-whitespace transcript text lands", () => {
  expect(voiceSendReady("", "hello")).toBe(true);
  expect(voiceSendReady("typed", "typed hello")).toBe(true);
  expect(voiceSendReady("", "")).toBe(false);
  expect(voiceSendReady("typed", "typed")).toBe(false);
  expect(voiceSendReady("", "  ")).toBe(false);
});
