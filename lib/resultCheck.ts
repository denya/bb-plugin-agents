// B-148 (AGT-136): an independent check of an important result (money,
// clients, publications) by a second model before the result card. The same
// hidden check thread as the other checks (lib/verify.ts runCheck).

import type { Runtime } from "./runtime.ts";
import type { Task } from "./types.ts";
import { dataFence, runCheck, type VerifyOutcome } from "./verify.ts";
import { withoutBackground } from "./workBrief.ts";

export interface ResultCheckContext {
  title: string;
  brief: string;
  result: string;
}

export type ResultChecker = (rt: Runtime, ctx: ResultCheckContext) => Promise<VerifyOutcome>;

const cut = (s: string, n: number) => {
  const a = [...s.trim()];
  return a.length <= n ? a.join("") : `${a.slice(0, n - 1).join("")}…`;
};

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
    "For a reply, the report language is separate. Only the user's latest direct choice sets a language. Otherwise use the latest substantive inbound message without quotes or signature. Check the greeting, body and closing separately. Flag a foreign greeting or sign-off even if the body is correct. Exclude preserved quotes and signature. Never attribute routing notes or a worker's assumptions to the user. If the original is missing, do not claim a language was verified.",
    "Style, length and things you cannot check are not problems. When unsure, say ok: true.",
    "",
    f.intro,
    f.open,
    `Task: ${cut(c.title, 200)}`,
    "",
    "What the worker was asked:",
    cut(c.brief, 4000),
    "",
    "The worker's result:",
    cut(c.result, 6000),
    f.close,
  ].join("\n");
}

export const threadResultChecker: ResultChecker = (rt, ctx) =>
  runCheck(rt, resultCheckPrompt(ctx), "Agents · result check");

/**
 * The line the result card carries: passed, the problem found, or that the
 * check could not run. Once per revision: a replay reuses the saved line.
 */
export async function resultCheckLine(rt: Runtime, task: Task, result: string): Promise<string> {
  if (task.verifyNote?.rev === task.revision) return task.verifyNote.line;
  const o = await rt.resultChecker(rt, {
    title: task.title,
    brief: task.lastInstruction ?? withoutBackground(task.brief),
    result,
  });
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
