// B-148 (AGT-136): an independent check of an important result (money,
// clients, publications) by a second model before the result card. The same
// hidden check thread as the other checks (lib/verify.ts runCheck).

import type { Runtime } from "./runtime.ts";
import type { Task } from "./types.ts";
import { dataFence, runCheck, type VerifyOutcome } from "./verify.ts";
import { briefForCheck, WORK_INPUT_BYTES } from "./workBrief.ts";

export interface ResultCheckContext {
  title: string;
  brief: string;
  result: string;
  /** The complete fenced prompt built and measured against WORK_INPUT_BYTES. */
  prompt?: string;
}

export type ResultChecker = (rt: Runtime, ctx: ResultCheckContext) => Promise<VerifyOutcome>;

const CHECK_TOO_LARGE =
  "Second check could not run (the full request and result exceed the message limit).";
const CHECK_UNAVAILABLE = "Second check could not run (the full request or result is unavailable).";

export function resultCheckPrompt(c: ResultCheckContext): string {
  const f = dataFence();
  return [
    "You are a second reviewer of an AI worker's result before the user sees it. Do not use any tools. Read only what is below and answer with one JSON object, nothing else:",
    '{"ok": true} or {"ok": false, "reason": "<one short sentence for the user, in the language of the result>"}',
    "",
    "Say ok: false only for a concrete problem you can point to in the text:",
    "- numbers, sums or totals that do not add up, or contradict each other or the task;",
    "- a name, date, amount or recipient that differs from the one in the task;",
    "- a claim that something was sent, paid, published or signed that the result itself does not support;",
    "- the result does not answer what the task asked.",
    "Style, length and things you cannot check are not problems. When unsure, say ok: true.",
    "",
    f.intro,
    f.open,
    `Task: ${c.title}`,
    "",
    "What the worker was asked:",
    c.brief,
    "",
    "The worker's result:",
    c.result,
    f.close,
  ].join("\n");
}

export const threadResultChecker: ResultChecker = (rt, ctx) =>
  runCheck(rt, ctx.prompt ?? resultCheckPrompt(ctx), "Agents · result check");

/**
 * The line the result card carries: passed, the problem found, or that the
 * check could not run. Once per revision: a replay reuses the saved line.
 */
export async function resultCheckLine(rt: Runtime, task: Task, result: string): Promise<string> {
  if (task.verifyNote?.rev === task.revision) return task.verifyNote.line;
  const brief = briefForCheck(task);
  if (brief === null) {
    const line = CHECK_UNAVAILABLE;
    task.verifyNote = { rev: task.revision, line };
    return line;
  }
  const ctx: ResultCheckContext = { title: task.title, brief, result };
  const prompt = resultCheckPrompt(ctx);
  if (Buffer.byteLength(prompt, "utf8") > WORK_INPUT_BYTES) {
    const line = CHECK_TOO_LARGE;
    task.verifyNote = { rev: task.revision, line };
    return line;
  }
  ctx.prompt = prompt;
  const o = await rt.resultChecker(rt, ctx);
  rt.bb.log.info(
    `result check ${"verdict" in o ? (o.verdict.ok ? "pass" : "fail") : "outage"} (${o.model}, ${o.ms} ms) for ${task.ref}`,
  );
  const line =
    "outage" in o
      ? `Second check could not run (${o.outage}).`
      : o.verdict.ok
        ? "✓ Checked by a second model."
        : `⚠ Second check: ${o.verdict.reason}`;
  task.verifyNote = { rev: task.revision, line };
  return line;
}
