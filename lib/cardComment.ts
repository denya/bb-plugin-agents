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

/** True when `bb tasks show KEY` knows the card. Never throws. */
export function cardKnown(key: string, bb = bbCli()): Promise<boolean> {
  if (!bb) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile(bb, ["tasks", "show", key, "--json"], { timeout: 30_000, maxBuffer: 4 << 20 }, (err) =>
      resolve(!err),
    );
  });
}

/** AGT-295: card I/O, swapped out by tests. */
export interface CardIo {
  known(key: string): Promise<boolean>;
  comment(key: string, body: string, author: string): Promise<CardCommentResult>;
}

let io: CardIo = { known: (k) => cardKnown(k), comment: (k, b, a) => commentOnCard(k, b, a) };
export function cardIo(): CardIo {
  return io;
}
/** Tests only. */
export function setCardIo(next: CardIo): void {
  io = next;
}

/** A plain card key (`AGT-295`), upper-cased, or null. */
export function cardKey(raw: string | undefined | null): string | null {
  const k = (raw ?? "").trim().toUpperCase();
  return /^[A-Z][A-Z0-9]{0,15}-\d{1,7}$/.test(k) ? k : null;
}

export const VERDICTS = ["ok", "changes", "blocked", "question", "info"] as const;
export type Verdict = (typeof VERDICTS)[number];

/** The verdict a worker's final text opens with (`VERDICT: …`); `info` when absent. */
export function verdictOf(text: string): Verdict {
  const m = /^\s*VERDICT:\s*(\w+)/i.exec(text);
  const v = m?.[1]?.toLowerCase() as Verdict | undefined;
  return v && (VERDICTS as readonly string[]).includes(v) ? v : "info";
}

/** §3.5: the comment body for a result; the VERDICT line first, the ref line last. */
export function resultComment(text: string, ref: string, max: number): string {
  const body = text.trim();
  const head = /^\s*VERDICT:/i.test(body) ? "" : "VERDICT: info\n";
  const room = max - head.length - ref.length - 80;
  const cut =
    body.length > room
      ? `${body.slice(0, room)}\n\n(cut at ${room} characters; the whole result is in the work's thread)`
      : body;
  return `${head}${cut}\nref: ${ref}`;
}
