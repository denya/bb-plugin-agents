// Composer fixes 2026-11-29: voice input as in BB's own composer (Send is the
// one primary button while recording) and the recording bar below the text.

import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import {
  BB_VOICE_STOP_LABEL,
  BB_VOICE_TRANSCRIBING_LABEL,
  sendAction,
  sendEnabled,
  sendLabel,
  stopPlan,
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

const ASSETS =
  "/Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/app/dist/assets";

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

test("the button says what it does, in BB's own words", () => {
  expect(sendLabel(false, false)).toBe("Send");
  expect(sendLabel(true, false)).toBe("Send voice input");
  expect(sendLabel(true, true)).toBe("Transcribing and sending");
  expect(sendLabel(false, true)).toBe("Transcribing and sending");
});

test("Send while recording presses BB's Stop, waits while transcribing, never arms blind", () => {
  expect(stopPlan({ label: BB_VOICE_STOP_LABEL, disabled: false })).toBe("click");
  expect(stopPlan({ label: BB_VOICE_STOP_LABEL, disabled: true })).toBe("wait");
  expect(stopPlan({ label: BB_VOICE_TRANSCRIBING_LABEL, disabled: true })).toBe("wait");
  // BB renamed or removed its button: nothing is armed, so Send is not a dead button.
  expect(stopPlan(null)).toBe("missing");
  expect(stopPlan({ label: "Something else", disabled: false })).toBe("missing");
});

// Skipped, not passed, on a machine without bb.app (CI).
test.skipIf(!existsSync(ASSETS))(
  "the names match BB's voice textarea in the installed bb.app",
  async () => {
    const bundle = await findBbBundle();
    expect(bundle).not.toBeNull();
    if (!bundle) return;
    // Whatever the minifier names the hook, the Stop button carries these two labels.
    expect(bundle).toMatch(
      new RegExp(`isProcessing\\?\`${BB_VOICE_TRANSCRIBING_LABEL}\`:\`${BB_VOICE_STOP_LABEL}\``),
    );
  },
);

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

async function findBbBundle(): Promise<string | null> {
  try {
    for (const f of await readdir(ASSETS)) {
      if (!f.startsWith("plugin-frontend-") || !f.endsWith(".js")) continue;
      const text = await readFile(`${ASSETS}/${f}`, "utf8");
      if (text.includes("onVoiceInputActiveChange")) return text;
    }
  } catch {
    return null;
  }
  return null;
}
