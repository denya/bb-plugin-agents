// UI fixes 2026-11-27: the composer's keys, paste and height, as in BB's own composer.

import { expect, test } from "bun:test";
import {
  COMPOSER_MAX_HEIGHT,
  composerHeight,
  enterKeyHint,
  enterSends,
  pasteTakesFiles,
} from "./composerInput.ts";

const key = (over: Partial<Parameters<typeof enterSends>[0]> = {}) => ({
  key: "Enter",
  shiftKey: false,
  metaKey: false,
  ctrlKey: false,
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

test("touch: Enter is a new line; the button sends", () => {
  expect(enterSends(key(), true)).toBe(false);
  expect(enterSends(key({ shiftKey: true }), true)).toBe(false);
  expect(enterKeyHint(true)).toBe("enter");
});

test("an IME or dictation still composing never sends", () => {
  expect(enterSends(key({ isComposing: true }), false)).toBe(false);
  // Safari: Enter after compositionend arrives with keyCode 229.
  expect(enterSends(key({ keyCode: 229 }), false)).toBe(false);
  expect(enterSends(key({ isComposing: true, metaKey: true }), false)).toBe(false);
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
