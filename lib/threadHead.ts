/**
 * AGT-557: the header of an agent's work thread, from the stored record, with no
 * model call: what it is about, what waits on the user or how it ended, and why
 * the thread stands in BB's list. Pure.
 */
import type { ApprovalDetail } from "./approvalFormat.ts";
import { chatLabels } from "./chatLanguage.ts";
import { expectedLanguage } from "./language.ts";
import { plainLine } from "./plainLine.ts";
import type { Task } from "./types.ts";
import { shownResult } from "./verdictLine.ts";

const TEXT_MAX = 400;

export interface ThreadHead {
  about: string;
  /** `you`: it waits on the user. `work`: it runs or waits for a slot. */
  state: "you" | "work" | "done" | "failed";
  label: string;
  text: string;
  why?: string;
  /** The language of its words and buttons. */
  language: string;
}

export function threadHead(task: Task): ThreadHead {
  const language = expectedLanguage(task) ?? "";
  const words = chatLabels(language).head;
  const why = task.matter?.shown && task.matter.keep;
  const head = {
    about: task.title,
    language,
    ...(why ? { why: `${words.why}: ${why}` } : {}),
  };
  const q = task.needsYou;
  if (q && !q.dismissedAt) {
    const text =
      q.type === "approval"
        ? words.allow[q.approval?.subjectKind ?? approvalKind(q.text)]
        : line(asked(q.text));
    return { ...head, state: "you", label: words.you, text };
  }
  if (["queued", "starting", "running"].includes(task.state))
    return { ...head, state: "work", label: words.work, text: "" };
  const failed = task.state === "failed";
  return {
    ...head,
    state: failed ? "failed" : "done",
    label: failed ? words.failed : task.state === "stopped" ? words.stopped : words.done,
    text: line(task.result?.text ?? ""),
  };
}

/** The kind of an approval saved without its detail, from its «approval: …» line. */
const approvalKind = (text: string): ApprovalDetail["subjectKind"] =>
  text.startsWith("approval: run ")
    ? "command"
    : text.startsWith("approval: change files")
      ? "file_change"
      : text.startsWith("approval: a plan")
        ? "plan"
        : text.startsWith("approval: use ")
          ? "tool_use"
          : "permissions";

/** The question itself: a worker tells what it did first, and asks last. */
const asked = (text: string) =>
  shownResult(text)
    .text.split(/\n\s*\n/)
    .filter((p) => p.includes("?"))
    .at(-1) ?? text;

const line = (text: string) => plainLine(shownResult(text).text, TEXT_MAX);

/** The newest work of each thread: a reused thread (a routine's) tells its latest run. */
export function threadTasks(tasks: readonly Task[]): Map<string, Task> {
  const out = new Map<string, Task>();
  for (const t of tasks) {
    if (!t.threadId || t.route) continue;
    const seen = out.get(t.threadId);
    if (!seen || t.createdAt > seen.createdAt) out.set(t.threadId, t);
  }
  return out;
}
