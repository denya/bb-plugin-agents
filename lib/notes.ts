// Agent memory notes: operations, the seed
// rendering and the size rule. Callers run these inside the agent's queue.

import { randomBytes } from "node:crypto";
import { sensitiveKind } from "./sensitive.ts";
import { charCount, LIMITS, type Note, type NoteKind, type NotesJson } from "./types.ts";

const ALNUM = "abcdefghijklmnopqrstuvwxyz0123456789";
export function newNoteId(): string {
  const b = randomBytes(6);
  return `n_${Array.from(b, (x) => ALNUM[x % ALNUM.length]).join("")}`;
}

/** The Memory block of the seed: oldest first, `- n_id · date · text`. */
export function renderNotes(notes: readonly Note[]): string {
  return [...notes]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((n) => `- ${n.id} · ${n.createdAt.slice(0, 10)} · ${n.text.replace(/\s+/g, " ").trim()}`)
    .join("\n");
}

export const notesUsed = (notes: readonly Note[]): number => charCount(renderNotes(notes));

export const SENSITIVE_REFUSAL =
  "This looks like a document number, an address, health or bank data, or a secret. Notes hold rules and preferences, not such data.";

export type NoteResult =
  | { ok: true; note: Note; existed?: boolean }
  | { ok: false; reason: string; used: number; limit: number };

const norm = (t: string) => t.trim().replace(/\s+/g, " ").toLocaleLowerCase();

/** Sync state for a new revision. */
function syncFor(text: string, sending: boolean): Note["sync"]["state"] {
  if (!sending) return "off";
  return sensitiveKind(text) ? "local-only" : "pending";
}

/**
 * Whether a note may be saved. allowHealth: the agent's `healthNotes` switch
 * (exception to PRINCIPLES 11,); other sensitive kinds still refuse.
 */
function refusedSensitive(text: string, allowHealth: boolean | undefined): boolean {
  return sensitiveKind(text, { allowHealth }) !== null;
}

function checkText(text: string): string | null {
  const t = text.trim();
  if (!t) return "A note needs some text.";
  if (charCount(t) > LIMITS.noteText) return `A note holds at most ${LIMITS.noteText} characters.`;
  return null;
}

export function addNote(
  file: NotesJson,
  input: {
    text: string;
    kind?: NoteKind | undefined;
    by: "agent" | "user";
    allowHealth?: boolean | undefined;
  },
  sending: boolean,
  now = new Date().toISOString(),
): NoteResult {
  const text = input.text.trim();
  const bad = checkText(text);
  const used = notesUsed(file.notes);
  if (bad) return { ok: false, reason: bad, used, limit: LIMITS.notes };
  if (refusedSensitive(text, input.allowHealth))
    return { ok: false, reason: SENSITIVE_REFUSAL, used, limit: LIMITS.notes };
  const same = file.notes.find((n) => norm(n.text) === norm(text));
  if (same) return { ok: true, note: same, existed: true };
  const note: Note = {
    id: newNoteId(),
    text,
    kind: input.kind ?? "preference",
    by: input.by,
    createdAt: now,
    updatedAt: now,
    rev: 1,
    sync: { state: syncFor(text, sending), rev: 0, at: null, error: null },
  };
  const after = notesUsed([...file.notes, note]);
  if (after > LIMITS.notes)
    return {
      ok: false,
      reason: `Memory is full: ${used} of ${LIMITS.notes} characters. Merge or remove notes first.`,
      used,
      limit: LIMITS.notes,
    };
  file.notes.push(note);
  return { ok: true, note };
}

export function replaceNote(
  file: NotesJson,
  input: {
    id: string;
    text: string;
    kind?: NoteKind | undefined;
    by: "agent" | "user";
    allowHealth?: boolean | undefined;
  },
  sending: boolean,
  now = new Date().toISOString(),
): NoteResult {
  const note = file.notes.find((n) => n.id === input.id);
  const used = notesUsed(file.notes);
  if (!note) return { ok: false, reason: "No such note.", used, limit: LIMITS.notes };
  const text = input.text.trim();
  const bad = checkText(text);
  if (bad) return { ok: false, reason: bad, used, limit: LIMITS.notes };
  if (refusedSensitive(text, input.allowHealth))
    return { ok: false, reason: SENSITIVE_REFUSAL, used, limit: LIMITS.notes };
  const next: Note = {
    ...note,
    text,
    kind: input.kind ?? note.kind,
    by: input.by,
    updatedAt: now,
    rev: note.rev + 1,
    // sync.rev and sync.text keep the last revision that reached Hindsight.
    sync: { ...note.sync, state: syncFor(text, sending), error: null },
  };
  const after = notesUsed(file.notes.map((n) => (n.id === note.id ? next : n)));
  if (after > LIMITS.notes)
    return {
      ok: false,
      reason: `Memory is full: ${used} of ${LIMITS.notes} characters.`,
      used,
      limit: LIMITS.notes,
    };
  file.notes = file.notes.map((n) => (n.id === note.id ? next : n));
  return { ok: true, note: next };
}

/** Removes a note; one that reached Hindsight leaves a pending retraction. */
export function removeNote(file: NotesJson, id: string, now = new Date().toISOString()): boolean {
  const note = file.notes.find((n) => n.id === id);
  if (!note) return false;
  file.notes = file.notes.filter((n) => n.id !== id);
  if (note.sync.text !== undefined && note.sync.rev > 0) {
    file.retractions.push({
      id: note.id,
      text: note.sync.text,
      removedAt: now,
      lastRev: note.rev,
      sync: { state: "pending", at: null, error: null },
    });
  }
  return true;
}

/**
 * Brings notes in line with whether this agent sends to Hindsight: "off"
 * notes become pending (or local-only when they look sensitive) when sending
 * is on; pending notes become "off" when it is off. Returns whether anything
 * changed. Synced, failed and local-only notes are left alone.
 */
export function alignSync(file: NotesJson, sending: boolean): boolean {
  let changed = false;
  for (const n of file.notes) {
    if (sending && n.sync.state === "off") {
      n.sync.state = sensitiveKind(n.text) ? "local-only" : "pending";
      changed = true;
    } else if (!sending && n.sync.state === "pending") {
      n.sync.state = "off";
      changed = true;
    }
  }
  return changed;
}

/** One note per non-empty MEMORY.md line, dates from `- YYYY-MM-DD: `. */
export function notesFromMemory(memory: string, sending: boolean, fallbackDate: string): Note[] {
  const out: Note[] = [];
  for (const rawLine of memory.split("\n")) {
    let line = rawLine.trim();
    if (!line) continue;
    line = line.replace(/^-\s+/, "");
    let created = fallbackDate;
    const m = /^(\d{4}-\d{2}-\d{2}):\s*/.exec(line);
    if (m?.[1]) {
      created = `${m[1]}T00:00:00.000Z`;
      line = line.slice(m[0].length);
    }
    if (!line) continue;
    for (const part of splitAtSentences(line, LIMITS.noteText)) {
      out.push({
        id: newNoteId(),
        text: part,
        kind: "preference",
        by: "agent",
        createdAt: created,
        updatedAt: created,
        rev: 1,
        sync: { state: syncFor(part, sending), rev: 0, at: null, error: null },
      });
    }
  }
  return out;
}

function splitAtSentences(text: string, max: number): string[] {
  if (charCount(text) <= max) return [text];
  const sentences = text.match(/[^.!?…]+[.!?…]+\s*|[^.!?…]+$/g) ?? [text];
  const out: string[] = [];
  let cur = "";
  for (const s of sentences) {
    if (charCount(cur + s) > max && cur) {
      out.push(cur.trim());
      cur = "";
    }
    if (charCount(s) > max) {
      const chars = [...s];
      for (let i = 0; i < chars.length; i += max)
        out.push(
          chars
            .slice(i, i + max)
            .join("")
            .trim(),
        );
      continue;
    }
    cur += s;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}
