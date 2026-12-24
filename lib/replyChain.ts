// AGT-637: which message an answer answers, and where a message was answered,
// so the reader can go from one to the other. Computed over the whole chat
// before it is cut into pages: the other end can sit on another page.
//
// Presentation only, on the page's copy: no instruction, permission or routing
// check may read it.

import { internalWork, oneLineResult, rowTiers } from "./chatTier.ts";
import { questions } from "./oneAnswer.ts";
import { isProgress } from "./reply.ts";
import type { PublicEntry } from "./types.ts";

export interface ReplyChain {
  /** The answered message: its id and the first words of it. */
  to?: { id: string; text: string };
  /** The newest answer to this message, and how many there are. */
  from?: { id: string; count: number };
}

/** The first words of a message are enough for one line. */
const TEXT_MAX = 200;

function firstWords(e: PublicEntry): string {
  const text = "text" in e && typeof e.text === "string" ? e.text : "";
  const files = e.kind === "user" ? e.attachments.map((a) => a.name).join(", ") : "";
  return (text.trim() || files).slice(0, TEXT_MAX);
}

/** An answer to the user that shows as a message, not as a line, a question or a sign of work. */
function isAnswer(e: PublicEntry): boolean {
  if (e.kind === "agent")
    return !e.answers && !e.choice && !isProgress(e) && e.audience !== "internal";
  return (
    e.kind === "task" &&
    ["result", "review", "failed"].includes(e.event) &&
    !e.cardId &&
    !e.link &&
    !internalWork(e) &&
    !oneLineResult(e)
  );
}

export function withReplyChain(entries: readonly PublicEntry[]): PublicEntry[] {
  // A part of an answer block is found by its own id and leads to the block.
  const at = new Map<string, { entry: PublicEntry; shown: string }>();
  for (const e of entries) {
    at.set(e.id, { entry: e, shown: e.id });
    for (const p of e.parts ?? []) if (p.id !== e.id) at.set(p.id, { entry: p, shown: e.id });
  }
  const question = questions(entries);
  const tier = rowTiers(entries);

  const to = new Map<string, string>();
  const from = new Map<string, { id: string; count: number; direct: boolean }>();
  /** The row drawn right above the current one. */
  let above: string | undefined;
  for (const e of entries) {
    let target: string | undefined;
    if (e.kind === "user")
      target = e.sender.kind === "user" && e.replyEntry ? e.replyEntry : undefined;
    else {
      const newest = [...(e.parts ?? [e])].reverse().find(isAnswer);
      target = newest && question.get(newest.id);
    }
    const shown = target ? at.get(target)?.shown : undefined;
    if (target && shown && shown !== e.id) {
      const direct = above === shown;
      from.set(shown, { id: e.id, count: (from.get(shown)?.count ?? 0) + 1, direct });
      // The user's own reply already shows its quote (UserEntry.quote).
      if (!direct && e.kind !== "user") to.set(e.id, target);
    }
    if (tier(e) !== "hidden") above = e.id;
  }
  return entries.map((e) => {
    const target = at.get(to.get(e.id) ?? "")?.entry;
    const last = from.get(e.id);
    // The reply that carries this result stands for it.
    const answer = e.carriedBy && !e.parts ? { id: e.carriedBy, count: 1, direct: false } : last;
    const chain: ReplyChain = {
      ...(target ? { to: { id: target.id, text: firstWords(target) } } : {}),
      ...(answer && !(answer.count === 1 && answer.direct)
        ? { from: { id: answer.id, count: answer.count } }
        : {}),
    };
    return chain.to || chain.from ? { ...e, chain } : e;
  });
}
