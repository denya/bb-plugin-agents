// UI fixes 2026-11-27: the composer's keys, paste and height, as in BB's own composer.

import { expect, test } from "bun:test";
import {
  COMPOSER_MAX_HEIGHT,
  composerHeight,
  type EnterAction,
  enterAction,
  enterKeyHint,
  enterSends,
  isApplePlatform,
  isIPadSafari,
  pasteTakesFiles,
  TOUCH_QUERY,
} from "./composerInput.ts";

const key = (over: Partial<Parameters<typeof enterSends>[0]> = {}) => ({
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

test("desktop: Enter sends, Shift+Enter is a new line, Cmd/Ctrl+Enter sends", () => {
  expect(enterSends(key(), false)).toBe(true);
  expect(enterSends(key({ shiftKey: true }), false)).toBe(false);
  expect(enterSends(key({ metaKey: true }), false)).toBe(true);
  expect(enterSends(key({ ctrlKey: true }), false)).toBe(true);
  expect(enterSends(key({ key: "a" }), false)).toBe(false);
  expect(enterKeyHint(false)).toBe("send");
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
for (const [name, over, desktop, phone] of combos) {
  test(`as in BB: ${name} → ${desktop} on a desktop, ${phone} on a phone`, () => {
    expect(enterAction(key(over), MAC_DESKTOP)).toBe(desktop);
    expect(enterAction(key(over), PHONE)).toBe(phone);
  });
}

test("touch off macOS: Ctrl is Mod, so Ctrl+Enter adds a line and Cmd does nothing", () => {
  const ctx = { touch: true, mac: false };
  expect(enterAction(key({ ctrlKey: true }), ctx)).toBe("newline");
  expect(enterAction(key({ metaKey: true }), ctx)).toBe("none");
});

test("touch: nothing sends; the on-screen key says Enter", () => {
  expect(enterSends(key(), true)).toBe(false);
  expect(enterSends(key({ metaKey: true }), true)).toBe(false);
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

test("touch is BB's coarse-pointer test", () => {
  expect(TOUCH_QUERY).toBe("(pointer: coarse)");
});

test("an IME or dictation still composing never sends", () => {
  expect(enterSends(key({ isComposing: true }), false)).toBe(false);
  // Safari: Enter after compositionend arrives with keyCode 229.
  expect(enterSends(key({ keyCode: 229 }), false)).toBe(false);
  expect(enterSends(key({ isComposing: true, metaKey: true }), false)).toBe(false);
  expect(enterAction(key({ isComposing: true }), MAC_DESKTOP)).toBe("default");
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
