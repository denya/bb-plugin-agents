// AGT-295 (CTO spec 03.12): the card is the channel. The plugin writes a verdict or a
// note into an AGT card itself, through `bb tasks comment --author`, from its own
// process (no thread, no worker).
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { findOnPath, firstExecutable } from "../scripts/protect-plugin.ts";
import { MAC_BB } from "./protectInstall.ts";

/** The bb CLI the plugin process can run, or "" when none is found. */
export function bbCli(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return firstExecutable([
    env.BB_CLI,
    findOnPath("bb", env.PATH ?? "", [
      join(home, ".local", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
    ]),
    MAC_BB,
  ]);
}

export interface CardCommentResult {
  ok: boolean;
  /** The CLI's JSON answer when ok, its error text otherwise. */
  detail: string;
}

/** Adds a markdown comment to a task card as `author`. Never throws. */
export function commentOnCard(
  key: string,
  body: string,
  author: string,
  bb = bbCli(),
): Promise<CardCommentResult> {
  if (!bb) return Promise.resolve({ ok: false, detail: "the bb CLI was not found" });
  const dir = mkdtempSync(join(tmpdir(), "agents-card-"));
  const file = join(dir, "body.md");
  writeFileSync(file, body, { mode: 0o600 });
  return new Promise((resolve) => {
    execFile(
      bb,
      ["tasks", "comment", key, "--body-file", file, "--author", author, "--json"],
      { timeout: 30_000, maxBuffer: 1 << 20 },
      (err, stdout, stderr) => {
        rmSync(dir, { recursive: true, force: true });
        if (err) resolve({ ok: false, detail: (stderr || err.message).trim().slice(0, 500) });
        else resolve({ ok: true, detail: stdout.trim().slice(0, 2000) });
      },
    );
  });
}
