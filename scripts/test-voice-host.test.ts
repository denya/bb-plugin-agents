// Run with bun test ./scripts/test-voice-host.test.ts on a Mac with BB installed.
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { BB_VOICE_STOP_LABEL, BB_VOICE_TRANSCRIBING_LABEL } from "../lib/composerInput.ts";

const ASSETS =
  "/Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/app/dist/assets";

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
