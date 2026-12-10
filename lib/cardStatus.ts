// AGT-466 (SPEC v1, D-087): the plugin moves a card's status itself at its own work
// transitions, so the board never depends on anyone remembering `bb tasks update`.
// Start or revive → In Progress; a delivered result → In Review; the user closes
// delivered work → Done. Done and Canceled are never touched. A failed call is
// logged and never blocks the work.
import { execFile } from "node:child_process";
import { bbCli, cardIo, cardKey, realCardsUnderTest } from "./cardComment.ts";

export const CARD_STATUSES = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "canceled",
] as const;
export type CardStatus = (typeof CARD_STATUSES)[number];
export type CardEvent = "start" | "deliver" | "accept";

const RULE: Record<CardEvent, { to: CardStatus; from: readonly CardStatus[] }> = {
  start: { to: "in_progress", from: ["backlog", "todo", "in_review"] },
  deliver: { to: "in_review", from: ["backlog", "todo", "in_progress"] },
  accept: { to: "done", from: ["backlog", "todo", "in_progress", "in_review"] },
};

/** The status an event moves the card to, or null when it stays. */
export function nextStatus(current: string | null, event: CardEvent): CardStatus | null {
  const rule = RULE[event];
  return current && (rule.from as readonly string[]).includes(current) ? rule.to : null;
}

/** The card's live status, or null when it cannot be read. Never throws. */
export function readCardStatus(key: string, bb = bbCli()): Promise<string | null> {
  if (!bb) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      bb,
      ["tasks", "show", key, "--json"],
      { timeout: 30_000, maxBuffer: 16 << 20 },
      (err, stdout) => {
        if (err) return resolve(null);
        try {
          const status: unknown = JSON.parse(stdout)?.task?.status;
          resolve(typeof status === "string" ? status : null);
        } catch {
          resolve(null);
        }
      },
    );
  });
}

/** Sets the card's status. Never throws. */
export function writeCardStatus(
  key: string,
  status: CardStatus,
  bb = bbCli(),
): Promise<{ ok: boolean; detail: string }> {
  if (!bb) return Promise.resolve({ ok: false, detail: "the bb CLI was not found" });
  return new Promise((resolve) => {
    execFile(
      bb,
      ["tasks", "update", key, "--status", status, "--json"],
      { timeout: 30_000, maxBuffer: 1 << 20 },
      (err, _stdout, stderr) =>
        resolve(
          err
            ? { ok: false, detail: (stderr || err.message).trim().slice(0, 300) }
            : { ok: true, detail: status },
        ),
    );
  });
}

export interface StatusIo {
  status(key: string): Promise<string | null>;
  setStatus(key: string, status: CardStatus): Promise<{ ok: boolean; detail: string }>;
}

// Under `bun test` the default is inert: a test never reads or moves a real card.
const inertUnderTest: StatusIo = {
  status: async () => null,
  setStatus: async () => ({ ok: false, detail: "test" }),
};
let io: StatusIo =
  process.env.NODE_ENV === "test"
    ? inertUnderTest
    : { status: (k) => readCardStatus(k), setStatus: (k, s) => writeCardStatus(k, s) };
export function statusIo(): StatusIo {
  return io;
}
/** Tests only. */
export function setStatusIo(next: StatusIo): void {
  io = next;
}

// One chain per card: a start and a delivery of the same card run in order.
const chains = new Map<string, Promise<unknown>>();

/**
 * Moves the card for an event, after the ones queued before it. Reads the live
 * status first, so a replay or a hand move is never undone by a stale guess.
 * Resolves to what happened; never rejects. `log` gets one line on a failure.
 */
export function moveCard(
  rawKey: string,
  event: CardEvent,
  log: (line: string) => void,
): Promise<CardStatus | null> {
  const key = cardKey(rawKey);
  if (!key) return Promise.resolve(null);
  const run = async (): Promise<CardStatus | null> => {
    try {
      const current = await io.status(key);
      if (current === null) {
        if (process.env.NODE_ENV !== "test" || io !== inertUnderTest)
          log(`card ${key} ${event}: its status could not be read`);
        return null;
      }
      const to = nextStatus(current, event);
      if (!to) return null;
      const out = await io.setStatus(key, to);
      if (!out.ok) {
        log(`card ${key} ${event}: ${out.detail}`);
        return null;
      }
      return to;
    } catch (err) {
      log(`card ${key} ${event}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };
  const next = (chains.get(key) ?? Promise.resolve()).then(run, run);
  chains.set(key, next);
  void next.then(() => {
    if (chains.get(key) === next) chains.delete(key);
  });
  return next;
}

/** Tests only: every queued move has run. */
export async function cardMovesSettled(): Promise<void> {
  while (chains.size) await Promise.all([...chains.values()]);
}

/** The distinct card-like keys a brief names, at most `cap` (AGT-466 §2.4). */
export function briefCardKeys(brief: string, cap = 5): string[] {
  const keys = new Set<string>();
  for (const m of brief.matchAll(/(?<![\w-])([A-Z][A-Z0-9]{0,15}-\d{1,7})(?![\w-])/g)) {
    const key = cardKey(m[1]);
    if (key) keys.add(key);
    if (keys.size > cap) return [];
  }
  return [...keys];
}

/** The brief's one key BB Tasks knows; null with none or several known. */
export async function briefCard(brief: string): Promise<string | null> {
  const keys = briefCardKeys(brief);
  if (!keys.length || realCardsUnderTest()) return null;
  const known = [];
  for (const key of keys) if (await cardIo().known(key)) known.push(key);
  return known.length === 1 ? (known[0] ?? null) : null;
}

/** The user's answer on a carded work, as a DECISION comment (AGT-466 §2.5). */
export function decisionComment(text: string, at: string, title: string): string {
  const quoted = text
    .trim()
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
  return `DECISION (the user, ${at.slice(0, 10)}, on «${title}»):\n\n${quoted}`;
}
