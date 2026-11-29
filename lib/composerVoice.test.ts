// Composer fixes 2026-11-29: voice input as in BB's own composer (Send is the
// one primary button while recording) and the recording bar below the text.

import { expect, test } from "bun:test";
import {
  BB_VOICE_STOP_LABEL,
  sendAction,
  sendEnabled,
  sendLabel,
  textareaPaddingBottom,
  voiceSendReady,
} from "./composerInput.ts";

const s = (text: string, voice = false, uploading = 0) => ({ text, voice, uploading });

test("at rest: Send needs text", () => {
  expect(sendEnabled(s(""))).toBe(false);
  expect(sendEnabled(s("   \n"))).toBe(false);
  expect(sendEnabled(s("hi"))).toBe(true);
  expect(sendAction(s("hi"))).toBe("send");
  expect(sendAction(s(""))).toBe("none");
});

test("recording: Send is enabled even with no text, and stops then sends", () => {
  expect(sendEnabled(s("", true))).toBe(true);
  expect(sendAction(s("", true))).toBe("stop-and-send");
  expect(sendAction(s("typed first", true))).toBe("stop-and-send");
});

test("an upload in progress holds Send in every state", () => {
  expect(sendEnabled(s("hi", false, 1))).toBe(false);
  expect(sendEnabled(s("", true, 2))).toBe(false);
  expect(sendAction(s("", true, 1))).toBe("none");
});

test("the button says what it does", () => {
  expect(sendLabel(false)).toBe("Send");
  expect(sendLabel(true)).toBe("Stop and send");
  // BB's own Stop button, which the composer presses for Send while recording.
  expect(BB_VOICE_STOP_LABEL).toBe("Stop and add text");
});

test("after Stop and send: sends only once the transcript is in", () => {
  expect(voiceSendReady("", "hello")).toBe(true);
  expect(voiceSendReady("typed", "typed hello")).toBe(true);
  // Failed, cancelled or still transcribing: the text did not change.
  expect(voiceSendReady("", "")).toBe(false);
  expect(voiceSendReady("typed", "typed")).toBe(false);
  // A transcript of only spaces sends nothing.
  expect(voiceSendReady("", "  ")).toBe(false);
});

test("the recording bar gets BB's room below the text; at rest the line stays compact", () => {
  expect(textareaPaddingBottom(false)).toBe("0.5rem");
  expect(textareaPaddingBottom(true)).toBeUndefined();
});
