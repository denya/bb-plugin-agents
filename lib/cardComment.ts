// AGT-295 (CTO spec 03.12): the card is the channel. The plugin writes a verdict or a
// note into an AGT card itself, through `bb tasks comment --author`, from its own
// process (no thread, no worker).
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { findOnPath, firstExecutable, MAC_BB } from "./bbPath.ts";

import { cardKey } from "./cardKey.ts";
import { maskSecrets, scrub } from "./scrub.ts";

export { cardKey } from "./cardKey.ts";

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
  id?: string;
}

export function commentId(stdout: string): string | undefined {
  try {
    const id: unknown = JSON.parse(stdout).comment?.id;
    return typeof id === "string" ? id : undefined;
  } catch {
    return undefined;
  }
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
        else {
          const id = commentId(stdout);
          resolve({ ok: true, detail: stdout.trim().slice(0, 2000), ...(id ? { id } : {}) });
        }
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

/** AGT-333: one comment of a card, as `bb tasks show KEY --json` lists it. */
export interface CardCommentView {
  id: string;
  kind: string;
  authorName: string | null;
  threadId: string | null;
  createdAt: string;
  body: string;
}

/** The card's comments, or null when they cannot be read. Never throws. */
export function cardComments(key: string, bb = bbCli()): Promise<CardCommentView[] | null> {
  if (!bb) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      bb,
      ["tasks", "show", key, "--json"],
      { timeout: 30_000, maxBuffer: 16 << 20 },
      (err, stdout) => {
        if (err) return resolve(null);
        try {
          const j = JSON.parse(stdout) as { comments?: unknown };
          if (!Array.isArray(j.comments)) return resolve(null);
          resolve(
            j.comments.flatMap((c) => {
              if (typeof c !== "object" || c === null) return [];
              const o = c as Record<string, unknown>;
              const str = (v: unknown) => (typeof v === "string" ? v : null);
              const id = str(o.id);
              const createdAt = str(o.createdAt);
              if (!id || !createdAt) return [];
              return [
                {
                  id,
                  kind: str(o.kind) ?? "",
                  authorName: str(o.authorName),
                  threadId: str(o.threadId),
                  createdAt,
                  body: str(o.body) ?? "",
                },
              ];
            }),
          );
        } catch {
          resolve(null);
        }
      },
    );
  });
}

async function taskCommand(args: string[], maxBuffer = 1 << 20): Promise<string> {
  const bb = bbCli();
  if (!bb) throw new Error("The bb CLI was not found.");
  return new Promise((resolve, reject) =>
    execFile(
      bb,
      ["tasks", ...args, "--json"],
      { timeout: 30_000, maxBuffer },
      (err, stdout, stderr) =>
        err ? reject(new Error(stderr.trim() || err.message)) : resolve(stdout),
    ),
  );
}

const cardDetail = z.object({
  task: z.object({
    key: z.string(),
    title: z.string(),
    description: z.string(),
    status: z.string(),
    priority: z.string(),
  }),
  labels: z.array(z.object({ name: z.string() })),
  subtasks: z.array(z.object({ status: z.string() })),
  comments: z.array(z.object({ body: z.string().optional() })).optional(),
});

function planOf(body: string): string | undefined {
  const section = body
    .split(/\n(?=#{1,4} )/)
    .find((part) =>
      /^#{1,4} (?:proposal|fix(?: checklist)?|solution|решение|план)(?:\s|[:(]|$)/i.test(part),
    );
  return section
    ?.split("\n")
    .slice(1)
    .map((line) => line.trim().replace(/^(?:[-*]|\d+\.)\s+(?:\[[ x]\]\s+)?/i, ""))
    .find((line) => line && !/^\x60{3}|^>/.test(line));
}

function previewText(text: string) {
  return maskSecrets(
    scrub(
      text
        .replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, "")
        .replace(/\bx_[a-z0-9]{6,}\b/g, "")
        .replace(/\x60[^\x60\n]*[/:][^\x60\n]*\x60/g, "")
        .replace(/(?:\/Users\/|~\/|\/private\/)[^\s\x60"'»),]+/g, "")
        .replace(/\x60([^\x60\n]+)\x60/g, "$1"),
    ),
  );
}

function plainPreview(text: string) {
  // A sentence that only points at comment IDs says nothing once they are gone: drop it
  // whole, or «Spec in force: (; user's words:).» is left (AGT-396 review).
  const withoutRefs = text
    .split("\n")
    .map((line) =>
      line
        .split(/(?<=[.!?][*_»"')\]]*)\s+/)
        .filter(
          (sentence) =>
            !(
              /^\s*(?:[*_]+)?spec(?:\s+v\d+)?\s+in force\s*:/i.test(sentence) &&
              /\b[0-9A-HJKMNP-TV-Z]{26}\b/.test(sentence)
            ),
        )
        .join(" ")
        .replace(
          /\(\s*(?:request|decision|source:|user['’]s words:)\b[^()\n]*\b[0-9A-HJKMNP-TV-Z]{26}\b[^()\n]*\)/gi,
          "",
        ),
    )
    .join("\n");
  // Remove source references before removing their IDs, so markers cannot be left dangling.
  return (
    previewText(
      withoutRefs
        .replace(
          /\b(?:source:\s*)?(?:request|decision|spec(?:\s+v\d+)?)(?:\s+\d+)?\s*(?:→\s*comment\s*)?\x60?[0-9A-HJKMNP-TV-Z]{26}\x60?/gi,
          "",
        )
        .replace(/\(\s*[,;]*\s*\)/g, "")
        .replace(/\[\s*([^\]\n]+)\]\([^)\s]+\)/g, "$1")
        .replace(/\*\*|__|\x60\s*\x60/g, "")
        .replace(/^[ \t]*#{1,6}\s+/gm, "")
        .replace(/^\s*(?:---+|\*\*\*+)\s*$/gm, "")
        .replace(/[ \t]+([),;:.])/g, "$1")
        .replace(/[ \t]+$/gm, ""),
    )
      // previewText drops code spans with paths or colons; what held them is left empty: «(,, )».
      .replace(/[ \t]*\(\s*[,;:\s]*\)/g, "")
      .replace(/[ \t]+([),;:.])/g, "$1")
      .replace(/[ \t]{2,}/g, " ")
  );
}

export function cardPreview(data: unknown) {
  const parsed = cardDetail.safeParse(data);
  if (!parsed.success) return null;
  const { task, labels, subtasks, comments } = parsed.data;
  const key = cardKey(task.key);
  if (!key) return null;
  const description = task.description
    .split("\n")
    .filter(
      (line) =>
        !/^\s*(?:Current:.*\bcomment\b|(?:\*\*)?spec v\d+\s+in force:|ref:|size\s*[:=-]|размер\s*[:=-]|(?:release|версия)\s*[:=]?\s*v?\d+\.\d+\.\d+)/i.test(
          line,
        ) && !/\x60[^\x60\n]+\.\w+:\d+\x60/.test(line),
    )
    .join("\n");
  const decision =
    (comments ?? [])
      .slice()
      .reverse()
      .map(({ body }) => (body && /^\s*(?:\*\*)?DECISION\b/i.test(body) ? planOf(body) : undefined))
      .find(Boolean) ?? planOf(task.description);
  const summary = decision?.split(/(?<=[.!?])\s+|\s*:\s+/)[0];
  const names = labels.map(({ name }) => previewText(name));
  return {
    key,
    title: clipTo(plainPreview(task.title), 300),
    description: clipTo(plainPreview(description), 2400),
    decision: summary ? clipTo(plainPreview(summary), 320) || null : null,
    status: previewText(task.status),
    priority: previewText(task.priority),
    labels: names,
    version: names.find((name) => /^(?:next-|release[- :]+|v)?\d+\.\d+\.\d+$/i.test(name)) ?? null,
    size:
      names
        .concat(task.description.split("\n"))
        .map((s) => /(?:^|\s)(?:size|размер)(?:\s*[:=-]\s*|\s+)(XS|S|M|L|XL)\b/i.exec(s)?.[1])
        .find(Boolean) ?? null,
    done: subtasks.filter(({ status }) => status === "done").length,
    total: subtasks.length,
  };
}

export function cardPreviewReader(read: (key: string) => Promise<string>) {
  const flights = new Map<string, Promise<ReturnType<typeof cardPreview>>>();
  const waiting: Array<() => void> = [];
  let active = 0;
  async function load(key: string) {
    if (active >= 4) await new Promise<void>((ready) => waiting.push(ready));
    else active++;
    try {
      return cardPreview(JSON.parse(await read(key)));
    } catch {
      return null;
    } finally {
      flights.delete(key);
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }
  return (key: string) => {
    const valid = cardKey(key);
    if (!valid) return Promise.resolve(null);
    const pending = flights.get(valid);
    if (pending) return pending;
    const reading = load(valid);
    flights.set(valid, reading);
    return reading;
  };
}

export const readCardPreview = cardPreviewReader((key) => taskCommand(["show", key], 4 << 20));

/** AGT-295: card I/O, swapped out by tests. */
export interface CardIo {
  preview?(key: string): Promise<{ key: string; title: string } | null>;
  known(key: string): Promise<boolean>;
  comment(key: string, body: string, author: string): Promise<CardCommentResult>;
  /** AGT-333: the card's comments; null when they cannot be read. Absent in older fakes. */
  comments?(key: string): Promise<CardCommentView[] | null>;
}

let io: CardIo = {
  preview: readCardPreview,
  known: (k) => cardKnown(k),
  comment: (k, b, a) => commentOnCard(k, b, a),
  comments: (k) => cardComments(k),
};
const defaultIo = io;
export function cardIo(): CardIo {
  return io;
}
/** AGT-466: true while tests run against the real bb CLI (no fake set): never touch real cards. */
export function realCardsUnderTest(): boolean {
  return process.env.NODE_ENV === "test" && io === defaultIo;
}
/** Tests only. */
export function setCardIo(next: CardIo): void {
  io = next;
}

export const VERDICTS = ["ok", "changes", "blocked", "question", "info"] as const;
export type Verdict = (typeof VERDICTS)[number];

// AGT-333 (CTO spec 03.12): reviewers write «VERDICT: NOT OK — …», «Verdict: OK (0C/0H)»,
// put the line under a heading, or give no verdict and list a critical finding. The
// parser reads what they write; a blocker never becomes a routine note.

/** Strength order: blocked > changes > question > ok > info (info: no verdict given). */
const RANK: Record<Verdict, number> = { info: 0, ok: 1, question: 2, changes: 3, blocked: 4 };

/** The strongest verdict of a list (`info` when empty). */
export function strongest(vs: readonly Verdict[]): Verdict {
  return vs.reduce<Verdict>((a, b) => (RANK[b] > RANK[a] ? b : a), "info");
}

/** A word ends here: the end, a space or punctuation (works for Cyrillic too). */
const END = String.raw`(?=$|[\s,.;!?*_)])`;
const WORDS: Array<[RegExp, Verdict]> = [
  [
    new RegExp(
      String.raw`^(not\s+ok|nok|no-go|no\s+go|fail\S*|block\S*|reject\S*|critical|не\s+ок|не\s+ok|блок\S*)${END}`,
    ),
    "blocked",
  ],
  [new RegExp(String.raw`^(request(ed)?\s+changes|needs?\s+changes|changes)${END}`), "changes"],
  [new RegExp(`^(ok|okay|pass(ed)?|approved?|lgtm|ок)${END}`), "ok"],
  [new RegExp(`^question${END}`), "question"],
  [new RegExp(`^info${END}`), "info"],
];

/** The verdict a text states on a `VERDICT:` line in its first 5 non-empty lines; null when none. */
export function statedVerdict(text: string): Verdict | null {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 5);
  for (const line of lines) {
    const m = /^[#>*_\s-]*verdict\s*\**\s*:\s*\**\s*(.*)$/i.exec(line);
    if (!m) continue;
    const word = (m[1] ?? "")
      .split(/\s[—–-]\s|[:(·]/)[0]
      ?.replace(/[*_`]/g, "")
      .trim()
      .toLowerCase();
    if (!word) return "info";
    for (const [re, v] of WORDS) if (re.test(word)) return v;
    return "info";
  }
  return null;
}

/** A list item (`1.`, `2)`, `-`, `*`) that carries a severity: a finding line. */
const ITEM = /^\s*(\d+[.)]|[-*•])\s+/;
const CRITICAL = /\[(critical|blocker)\]|·\s*critical\s*·|(^|[^а-яёa-z])(?<!не\s)критич/i;
const HIGH = /\[high\]|·\s*high\s*·/i;
const ANY_SEVERITY =
  /\[(critical|blocker|high|major|medium|minor|low|nit)\]|·\s*(critical|high|medium|low)\s*·|(^|[^а-яёa-z])(?<!не\s)критич/i;

/** The finding lines of a text, in order. */
export function findingLines(text: string): string[] {
  return text
    .split("\n")
    .filter((l) => ITEM.test(l) && ANY_SEVERITY.test(l))
    .map((l) => l.trim());
}

/**
 * The verdict of a worker's text: the stated one (AGT-333 words), else `info`;
 * an `info` with a critical finding is `blocked`, with a high one `changes`. A
 * stated `ok` is never raised.
 */
export function verdictOf(text: string): Verdict {
  const stated = statedVerdict(text) ?? "info";
  if (stated !== "info") return stated;
  const found = findingLines(text);
  if (found.some((l) => CRITICAL.test(l))) return "blocked";
  if (found.some((l) => HIGH.test(l))) return "changes";
  return "info";
}

/** The text without its leading VERDICT line (the plugin writes its own head). */
function withoutVerdictLine(text: string): string {
  const lines = text.trim().split("\n");
  const first = lines.findIndex((l) => l.trim());
  if (first >= 0 && statedVerdict(lines[first] ?? "") !== null) {
    const rest = lines
      .slice(first + 1)
      .join("\n")
      .trim();
    return rest;
  }
  return text.trim();
}

/**
 * §3.5 / AGT-333: the comment body for a result: `VERDICT: <final>` first (never a
 * blind info), the worker's own comment under it when it posted one, the ref line last.
 * A leading VERDICT line of the result stays when its wording differs from the head.
 */
export function resultComment(
  text: string,
  ref: string,
  max: number,
  final: Verdict = verdictOf(text),
  ownComment: string | null = null,
): string {
  const body = text.trim();
  const headLine = `VERDICT: ${final}`;
  const firstLine =
    body
      .split("\n")
      .find((l) => l.trim())
      ?.trim() ?? "";
  const kept = firstLine.toLowerCase() === headLine.toLowerCase() ? withoutVerdictLine(body) : body;
  const head = `${headLine}\n${ownComment ? `Worker's own comment: ${ownComment}\n` : ""}`;
  const room = max - head.length - ref.length - 80;
  const cut =
    kept.length > room
      ? `${kept.slice(0, room)}\n\n(cut at ${room} characters; the whole result is in the work's thread)`
      : kept;
  return `${head}${cut}\nref: ${ref}`;
}

/** AGT-333: the ping is urgent for these; urgent pings are never merged away. */
export const urgentVerdict = (v: Verdict) => v === "blocked" || v === "changes" || v === "question";

const clipTo = (t: string, max: number) => (t.length > max ? `${t.slice(0, max - 1)}…` : t);

/**
 * AGT-333 §4: the asker's ping. `blocked`, `changes` and `question` carry the word and
 * the first 2 finding lines (or the first 200 characters of the body), 400 characters
 * at most; `ok` and `info` keep the one-line form.
 */
export function cardPingText(
  card: string,
  by: string,
  final: Verdict,
  source: string,
  commentId?: string,
): string {
  const look = `${commentId ? ` Comment ${commentId}.` : ""} Look: bb tasks show ${card}.`;
  if (!urgentVerdict(final)) return `Card ${card}: comment by «${by}», verdict ${final}.${look}`;
  const head = `Card ${card}: «${by}» — ${final.toUpperCase()}.`;
  const found = findingLines(source).slice(0, 2);
  const parts = found.length
    ? found.map((l) => clipTo(l.replace(/\s+/g, " "), 160))
    : [clipTo(withoutVerdictLine(source).replace(/\s+/g, " "), 200)].filter(Boolean);
  let text = [head, ...parts].join(" ") + look;
  // Keep the whole ping to 400 characters: shorten the findings first.
  if (text.length > 400) {
    const room = Math.max(0, 400 - head.length - look.length - parts.length);
    const each = Math.floor(room / Math.max(1, parts.length));
    text = [head, ...parts.map((p) => clipTo(p, each))].join(" ") + look;
  }
  return text.length > 400 ? `${clipTo(text, 400 - look.length)}${look}`.slice(0, 400) : text;
}
