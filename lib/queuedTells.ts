// AGT-370: follow-ups waiting in BB's queue of a worker thread behind its
// running turn. BB's queue is the source of truth; the plugin only mirrors it
// on the task so the agent's chat shows what waits and the mark goes when BB
// delivers it (no plugin-side counter to clear by hand).

import { sha256 } from "./ids.ts";
import type { Runtime } from "./runtime.ts";
import { scrub } from "./scrub.ts";
import { OPEN_STATES, type Task } from "./types.ts";

/** Bind the source to the content without including the row's schedule or metadata. */
export function queuedContentHash(content: unknown): string | null {
  if (
    !Array.isArray(content) ||
    !content.length ||
    !content.every((item) => item && typeof item === "object" && typeof item.type === "string")
  )
    return null;
  try {
    const normalized = content.map((item) => {
      if (
        item &&
        typeof item === "object" &&
        ((item as { type?: unknown }).type === "localFile" ||
          (item as { type?: unknown }).type === "localImage")
      ) {
        const { sourceProjectId: _consumed, ...rest } = item as Record<string, unknown>;
        return rest;
      }
      return item;
    });
    return sha256(
      JSON.stringify(normalized, (_, value: unknown) =>
        value && typeof value === "object" && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
          : value,
      ),
    );
  } catch {
    return null;
  }
}

type Row = { content?: unknown; createdAt?: unknown };

/** The first non-empty text line of a queued row, cut at 120 characters. */
export function queuedRowText(row: Row | undefined): string {
  const all: unknown[] = Array.isArray(row?.content) ? row.content : [];
  // AGT-557: the part the thread shows, not the instruction behind it.
  const open = all.filter(
    (i) => (i as { visibility?: unknown } | null)?.visibility !== "agent-only",
  );
  const content = open.length ? open : all;
  for (const item of content) {
    if (!item || typeof item !== "object" || (item as { type?: unknown }).type !== "text") continue;
    const text = (item as { text?: unknown }).text;
    if (typeof text !== "string") continue;
    const line = text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0);
    if (line) return line.length > 120 ? `${line.slice(0, 119)}…` : line;
  }
  return "(no text)";
}

/** The mark for these rows; `prev` keeps its time when a row carries none. */
export function queuedMark(rows: readonly Row[], prev: Task["queuedTells"], now: string) {
  if (!rows.length) return null;
  const at = rows[0]?.createdAt;
  return {
    count: rows.length,
    since: typeof at === "string" ? at : (prev?.since ?? now),
    text: scrub(queuedRowText(rows[0])),
  };
}

/**
 * Read the worker thread's BB queue into task.queuedTells. A failed read keeps
 * the last value. Returns true when the value changed (saved when `save`).
 */
export async function settleQueuedTells(
  rt: Runtime,
  slug: string,
  task: Task,
  save = true,
): Promise<boolean> {
  const before = JSON.stringify(task.queuedTells ?? null);
  if (!task.threadId || !OPEN_STATES.includes(task.state)) task.queuedTells = null;
  else {
    let rows: readonly Row[];
    try {
      rows = await rt.sdk.threads.queuedMessages.list({ threadId: task.threadId });
    } catch {
      return false;
    }
    task.queuedTells = queuedMark(rows, task.queuedTells, new Date().toISOString());
  }
  const changed = JSON.stringify(task.queuedTells ?? null) !== before;
  if (changed && save) await rt.store.saveTasks(slug);
  return changed;
}
