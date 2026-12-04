/**
 * AGT-263 (owner's rule): an agent changes its own description (IDENTITY.md) on
 * the user's command. Only its own file (the slug is the calling front desk's,
 * never an argument), only in a turn that is the user's own message in this
 * agent's chat with nothing else's text read since (userCommandTurn; Lead
 * 02.12). The same words from anywhere else never count: another agent's ask
 * (a delegate's too), a quote of the user's message relayed by another agent,
 * a worker's result, a routine run, a wake, `bb agents say`, another thread.
 * Workers leave agent configuration alone; their own skill attachments use the Skills CLI (AGT-407).
 *
 * Owner 02.12 (amends the above): the user's own words quoted by the plugin in
 * another agent's request, and a super delegate's direct request, count as the
 * user's command too (userSayOfTurn).
 */

import { userSayOfTurn } from "./delegate.ts";
import { turnEntry, userCommandTurn } from "./exchange.ts";
import { sha256 } from "./ids.ts";
import type { Runtime } from "./runtime.ts";
import { LIMITS } from "./types.ts";

export interface IdentityEdit {
  old: string;
  new: string;
}
export interface SelfUpdateArgs {
  edits?: IdentityEdit[] | undefined;
  text?: string | undefined;
  why?: string | undefined;
}

const REFUSED =
  "Refused: your description changes on the user's own message in your chat, their words quoted in another agent's request, or a super delegate's request. Show the user the change you propose (old → new); their next message can apply it.";

/** Why this turn may not change the agent's own description, or null when it may. */
export function selfUpdateRefusal(rt: Runtime, slug: string): string | null {
  // Owner 02.12: also the user's words quoted in another agent's request, or a super delegate's request.
  return userCommandTurn(rt, slug) || userSayOfTurn(rt, slug) ? null : REFUSED;
}

/** The new text, or a reason it cannot be made. Each `old` must occur exactly once. */
export function applyEdits(
  current: string,
  args: SelfUpdateArgs,
): { text: string } | { refused: string } {
  const edits = args.edits ?? [];
  if (args.text !== undefined && edits.length)
    return { refused: "Give either edits or text, not both." };
  if (args.text === undefined && !edits.length)
    return { refused: "Give edits (old → new) or the whole new text." };
  let text = args.text ?? current;
  for (const [i, e] of edits.entries()) {
    if (!e.old) return { refused: `Edit ${i + 1}: old is empty.` };
    const at = text.indexOf(e.old);
    if (at < 0) return { refused: `Edit ${i + 1}: old text not found in your description.` };
    if (text.indexOf(e.old, at + 1) >= 0)
      return { refused: `Edit ${i + 1}: old text occurs more than once; give more of it.` };
    text = text.slice(0, at) + e.new + text.slice(at + e.old.length);
  }
  if (!text.trim()) return { refused: "The description cannot be empty." };
  if (text.length > LIMITS.identity)
    return { refused: `Too long: ${text.length} of ${LIMITS.identity} characters.` };
  return { text };
}

/** A compact line diff: removed lines with "- ", added with "+ ", unchanged ones left out. */
export function lineDiff(before: string, after: string, max = 3000): string {
  const a = before.split("\n");
  const b = after.split("\n");
  // Trim the common head and tail, then an LCS on the middle (descriptions are short).
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  const x = a.slice(head, a.length - tail);
  const y = b.slice(head, b.length - tail);
  const n = x.length;
  const m = y.length;
  const out: string[] = [];
  if (n * m > 250_000) {
    for (const l of x) out.push(`- ${l}`);
    for (const l of y) out.push(`+ ${l}`);
  } else {
    const t: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        (t[i] as number[])[j] =
          x[i] === y[j]
            ? ((t[i + 1] as number[])[j + 1] as number) + 1
            : Math.max((t[i + 1] as number[])[j] as number, (t[i] as number[])[j + 1] as number);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && x[i] === y[j]) {
        i++;
        j++;
      } else if (
        j >= m ||
        (i < n && ((t[i + 1] as number[])[j] as number) >= ((t[i] as number[])[j + 1] as number))
      )
        out.push(`- ${x[i++]}`);
      else out.push(`+ ${y[j++]}`);
    }
  }
  const s = out.join("\n");
  return s.length > max ? `${s.slice(0, max)}\n… (diff cut)` : s;
}

/** agents_self_update. Runs inside the agent's queue (the tool wraps it). */
export async function selfUpdate(
  rt: Runtime,
  slug: string,
  args: SelfUpdateArgs,
): Promise<{ changed: boolean; diff: string; chars: number; kept?: string } | { refused: string }> {
  const refusal = selfUpdateRefusal(rt, slug);
  if (refusal) return { refused: refusal };
  const before = await rt.store.readFileText(slug, "identity");
  const made = applyEdits(before, args);
  if ("refused" in made) return made;
  const after = made.text;
  if (after === before) return { changed: false, diff: "", chars: after.length };
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const keptName = `identity-${stamp}.md`;
  await rt.store.writeLogFile(slug, keptName, before);
  await rt.store.writeFileText(slug, "identity", after);
  const entry = turnEntry(rt, slug)?.id ?? "-";
  const why = (args.why ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  await rt.store.appendLog(
    slug,
    `identity changed by the agent on the user's message (entry ${entry}): ${sha256(before).slice(0, 8)} → ${sha256(after).slice(0, 8)}, previous text in log/${keptName}${why ? `; ${why}` : ""}`,
  );
  // New instructions reach the agent before its next message (as filesWrite does).
  const agent = rt.store.require(slug).agent;
  if (agent.frontDesk.threadId) {
    agent.seedDirty = true;
    await rt.store.saveAgent(slug);
  }
  await rt.rebuildSeed(slug);
  rt.signal(slug, "files");
  return {
    changed: true,
    diff: lineDiff(before, after),
    chars: after.length,
    kept: `log/${keptName}`,
  };
}
