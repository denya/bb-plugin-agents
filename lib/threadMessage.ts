/**
 * AGT-557: what the plugin writes into a worker's thread. The user opens that
 * thread, so BB shows only a person's words (or one line of who asks for what);
 * the whole instruction goes to the model as an agent-only part, unchanged.
 */
import { CHAT_LABELS } from "./chatLanguage.ts";
import { plainLine } from "./plainLine.ts";
import type { Runtime, WorkerFileItem } from "./runtime.ts";
import type { TextItem } from "./stateblock.ts";
import type { Task } from "./types.ts";

const LINE_MAX = 200;

/**
 * `text` is all the model reads; `shown` is what the thread shows. The shown part
 * comes last: the start of a brief stays the same between runs (prompt cache).
 * Without `shown` (an item saved by an earlier build) the text goes as one part,
 * so a row already in BB's queue still compares equal. "" shows nothing.
 * An optional overflow attachment sits immediately after private text and before visible items.
 */
export function workerText(rt: Runtime, text: string, shown: string | undefined): TextItem[];
export function workerText(
  rt: Runtime,
  text: string,
  shown: string | undefined,
  overflowFile: WorkerFileItem | undefined,
): Array<TextItem | WorkerFileItem>;
export function workerText(
  rt: Runtime,
  text: string,
  shown: string | undefined,
  overflowFile?: WorkerFileItem,
): Array<TextItem | WorkerFileItem> {
  if (shown === undefined || !rt.agentOnly) {
    const out: Array<TextItem | WorkerFileItem> = [{ type: "text", text, mentions: [] }];
    if (overflowFile) out.push(overflowFile);
    return out;
  }
  return [
    { type: "text", text, mentions: [], visibility: "agent-only" },
    ...(overflowFile ? [overflowFile] : []),
    ...(shown.trim() ? [{ type: "text" as const, text: shown, mentions: [] as [] }] : []),
  ];
}

/** Who asks, and for what, in one line. */
export const askLine = (who: string, what: string) => `${who}: ${plainLine(what, LINE_MAX)}`;

/** What the thread shows for an instruction of the running front-desk turn. */
export function shownWords(
  rt: Runtime,
  slug: string,
  turn: { kind: "user" } | { kind: "agent"; slug: string } | null,
  user: string | undefined,
  what: string,
): string {
  if (turn?.kind === "user" && user?.trim()) return user;
  const who = turn?.kind === "agent" ? turn.slug : slug;
  const line = askLine(rt.store.get(who)?.agent.name ?? who, what);
  return turn?.kind === "agent" && user?.trim() ? `${line}\n\n${user}` : line;
}

/** The words of a task's thread; a routine's are the same every run. */
export function taskWords(task: Task): string {
  if (task.words) return task.words;
  return task.routine ? `${CHAT_LABELS.routine} «${task.routine.title}»` : task.title;
}

export const joinWords = (a: string | undefined, b: string | undefined) =>
  a && b ? `${a}\n\n${b}` : (a ?? b);
