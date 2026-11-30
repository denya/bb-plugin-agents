// A dropped connection must not show the browser's own words (review
// 2026-11-30: a failed star on an iPhone read «Load failed»).

import { expect, test } from "bun:test";
import { errorText, NO_ANSWER_TEXT } from "./errorText.ts";

test("a request that got no answer reads the same plain line in every browser", () => {
  for (const words of [
    "Failed to fetch",
    "Load failed",
    "NetworkError when attempting to fetch resource.",
    "The network connection was lost.",
    "The Internet connection appears to be offline.",
    "  load failed ",
    // With and without the final dot, whichever way the browser writes it.
    "Failed to fetch.",
    "Load failed.",
    "NetworkError when attempting to fetch resource",
  ]) {
    expect(errorText(new TypeError(words))).toBe(NO_ANSWER_TEXT);
    expect(errorText(words)).toBe(NO_ANSWER_TEXT);
  }
});

test("the plugin's own errors pass through word for word", () => {
  expect(errorText(new Error("This work is already closed."))).toBe("This work is already closed.");
  expect(errorText("Upload failed: the file is larger than 20 MB")).toBe(
    "Upload failed: the file is larger than 20 MB",
  );
  // Only the whole message counts: a longer text that quotes those words stays.
  expect(errorText(new Error("Thread refused: Load failed for image.png"))).toBe(
    "Thread refused: Load failed for image.png",
  );
  expect(errorText(404)).toBe("404");
  // Nothing to say stays nothing to say: no invented text.
  expect(errorText(new Error(""))).toBe("");
  expect(errorText(null)).toBe("null");
  expect(errorText(undefined)).toBe("undefined");
});

test("the line gives no advice that could repeat an action", () => {
  // The request may have reached the server; only the answer was lost.
  expect(NO_ANSWER_TEXT).not.toMatch(/again|retry/i);
});
