// AGT-556 (D8): one answer, not two. Another agent's result for a request the
// user made used to stay a full message, and the front desk's reply right
// after it said the same again. The reply is the answer the user reads; the
// return is its source. Here the return gets a mark that says how it shows:
// not at all (the reply's details hold it), as one line of the «Activity»
// block (the reply stands for it), or as a quiet line while the agent has not
// answered yet. Without a mark it stays a message, as before.
//
// Presentation only, on the page's copy: the log is never changed, and no
// instruction, permission or routing check may read the mark. Over the whole
// chat, before it is cut into pages: a reply replaced in place can sit on
// another page than its return. Server side (the text cleaning needs Node).

import { reportId } from "./audience.ts";
import { peerFold, withoutLate } from "./peerLine.ts";
import { sourceText } from "./reportSources.ts";
import { splitResultDetails } from "./turns.ts";
import type { AgentEntry, ExchangeItem, PublicEntry } from "./types.ts";
import { substantiveReply } from "./wakeDup.ts";

/**
 * What the front desk is told on the return of its own request, next to «one
 * consolidated answer»: the user reads this reply only.
 */
export const DESK_RETURN_RULE =
  "The user sees only your reply; the returned text stays folded in its details. Put everything they asked for into the reply itself, once and whole (a draft or a text in full, not a summary of it). Name a limit of a check in plain words at the start; never write «Second check», a model's name or a verdict code.";

/** The head of a text as a report's details hold it, without whitespace. */
const HEAD = 200;
/** A shorter text must be a whole source: «Done.» stands inside many others. */
const LOOSE_MIN = 80;
const packed = (text: string): string =>
  sourceText(text).replaceAll("<", "&lt;").replace(/\s+/g, "");

/** The details the page shows under a reply: the stored ones, else the marked section of its text. */
const detailsOf = (e: AgentEntry): string => e.details ?? splitResultDetails(e.text).details ?? "";

/** The fenced sources of the details (lib/reportSources.ts), without their label lines. */
function sourcesIn(details: string): string[] {
  const lines = details.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const mark = lines[i] ?? "";
    const end = /^`{3,}$/.test(mark) ? lines.indexOf(mark, i + 1) : -1;
    if (end < 0) continue;
    out.push(packed(lines.slice(i + 2, end).join("\n")));
    i = end;
  }
  return out;
}

function holds(reply: AgentEntry, returned: string): boolean {
  const whole = packed(withoutLate(returned));
  if (!whole) return false;
  const details = detailsOf(reply);
  if (whole.length < LOOSE_MIN) return sourcesIn(details).includes(whole);
  return packed(details).includes(whole.slice(0, HEAD));
}

/** A reply of the agent to the user that can stand for a result: no question card, no answer to an agent. */
const toUser = (e: PublicEntry): e is AgentEntry =>
  e.kind === "agent" &&
  (e.audience === "user" || !e.audience || !!e.ownNote) &&
  !e.answers &&
  !e.choice;

/** A return that stays a full message today: an answer or result of the user's own request. */
function openReturn(e: PublicEntry): e is PublicEntry & { kind: "user"; text: string } {
  if (e.kind !== "user" || e.sender.kind !== "agent" || e.forUser) return false;
  const kind = e.sender.returnOf?.kind;
  return (kind === "result" || kind === "answer") && peerFold(e) === null;
}

/** AGT-574: the start of own work a silent turn on the user's message made: the newest line of that start. */
function withHandOffs(entries: readonly PublicEntry[]): PublicEntry[] {
  const out = [...entries];
  const open = new Map<string, number | null>();
  const mark = (ref: string) => {
    const at = open.get(ref);
    if (typeof at === "number") out[at] = { ...(out[at] as PublicEntry), handOff: true };
    open.delete(ref);
  };
  for (const [i, e] of entries.entries()) {
    if (e.kind === "user" && e.handedTo) for (const ref of e.handedTo) open.set(ref, null);
    if (e.kind !== "task" || !open.has(e.task)) continue;
    if (e.event === "queued" || e.event === "started") open.set(e.task, i);
    if (e.event !== "queued") mark(e.task);
  }
  for (const ref of [...open.keys()]) mark(ref);
  return out;
}

export function markCarried(
  entries: readonly PublicEntry[],
  exchanges: readonly ExchangeItem[],
): PublicEntry[] {
  const roots = new Map(exchanges.map((x) => [x.id, reportId(x)]));
  // The agent's answers per request root, oldest first (AGT-574: one per turn).
  const reports = new Map<string, Array<{ entry: AgentEntry; at: number }>>();
  for (const [at, e] of entries.entries())
    if (e.kind === "agent" && (e.audience === "user" || e.ownNote) && e.reportRoot)
      reports.set(e.reportRoot, [...(reports.get(e.reportRoot) ?? []), { entry: e, at }]);
  // Work whose reply stands below the current entry.
  const told = new Set<string>();
  const out = withHandOffs(entries);
  // From the end: what follows each return up to the user's next message.
  let userAfter = false;
  let plain: AgentEntry | null = null;
  let any: AgentEntry | null = null;
  for (let i = out.length - 1; i >= 0; i--) {
    const e = out[i] as PublicEntry;
    if (e.kind === "user" && e.sender.kind === "user") {
      userAfter = true;
      plain = null;
      any = null;
      continue;
    }
    if (toUser(e)) {
      any = e;
      if (e.about) told.add(e.about);
      if (!e.reportRoot) plain = e;
      continue;
    }
    // AGT-574: a folded result whose reply is not below it would be nowhere in sight.
    if (e.kind === "task" && e.compact === "on" && !any && !told.has(e.task)) {
      out[i] = { ...e, uncarried: true };
      continue;
    }
    if (!openReturn(e) || e.sender.kind !== "agent") continue;
    const root = roots.get(e.sender.exchange.id);
    const found = (root && reports.get(root)) || [];
    // An answer above that does not hold this return was written before it
    // came: a late result whose turn failed must not stay in the block only.
    // The answer that holds it wins, wherever it stands: older logs replaced an
    // answer in place, above the return.
    // Else the first one below it with substance: «the next step has started» does
    // not stand for a result (AGT-574: a request has several answers now).
    const report = (
      found.find((r) => holds(r.entry, e.text)) ??
      found.find((r) => r.at > i && substantiveReply(r.entry.text, e.text))
    )?.entry;
    // A request whose record is gone has no root: the reply right after it.
    const reply = report ?? (root ? plain : any);
    let shown: PublicEntry["returnShown"];
    if (reply && (report || reply.reportRoot) && holds(reply, e.text))
      shown = { as: "hidden", by: reply.id };
    else if (reply && (report || substantiveReply(reply.text, e.text)))
      shown = { as: "line", by: reply.id };
    // A short reply does not stand for the result: it stays a message.
    else if (!reply && !userAfter && !found.some((r) => r.at > i)) shown = { as: "reading" };
    if (shown) out[i] = { ...e, returnShown: shown };
  }
  return out;
}
