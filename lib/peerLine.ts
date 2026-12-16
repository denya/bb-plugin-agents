// Messages between agents show folded to one line in the chat (the owner's
// request: otherwise it multiplies spam endlessly). No Node imports: the
// page uses this. The summary is a cheap heuristic, never a model call.

import type { PublicEntry } from "./types.ts";
import type { Verdict } from "./verdictLine.ts";

/** Longest summary kept; the row cuts it further to its width. */
export const PEER_SUMMARY_MAX = 160;
/** A first sentence shorter than this takes the next one too. */
const PEER_SUMMARY_MIN = 40;

const VIS_LINE = /^\s*::agents-vis\{[^}]*\}\s*$/;
const ASK_PREFIX = /^\s*[^:\n]{1,60} (?:asks|просит):\s*/;
const BB_PREFIX = /^\s*\[bb message from thread:[^\]]*\]\s*/;

/** AGT-121: a thread's message without BB's «[bb message from thread:…]» line. */
export const withoutBbPrefix = (text: string): string => text.replace(BB_PREFIX, "");

const NO_ANSWERS: ReadonlyMap<string, string> = new Map();

/**
 * The agent's replies that answer another agent's ask, by entry id, for
 * entries written before replies carried `answers`: a reply right after an
 * ask, until the next message or a task card that reports back. AGT-504
 * (D-100): only before the chat's first reply that carries `answers` (later
 * replies say it themselves), and a reply with a card for the user never is one.
 */
export function answeredAsks(entries: readonly PublicEntry[]): Map<string, string> {
  const out = new Map<string, string>();
  let asker: string | null = null;
  const cutoff = entries.findIndex((e) => e.kind === "agent" && !!e.answers);
  const legacy = cutoff < 0 ? entries : entries.slice(0, cutoff);
  for (const e of legacy) {
    if (e.kind === "user")
      asker = e.sender.kind === "agent" && !e.sender.returnOf ? e.sender.slug : null;
    else if (e.kind === "agent") {
      if (asker && !e.choice && !e.audience) out.set(e.id, asker);
    } else if (e.kind !== "task" || (e.event !== "queued" && e.event !== "started")) asker = null;
  }
  return out;
}

/** The old implementation logged a return before delivering the same event. */
export function duplicateReturnEntries(entries: readonly PublicEntry[]): Set<string> {
  const wakeKeys = new Set(
    entries.flatMap((e) =>
      e.kind === "user" && e.sender.kind === "agent" && e.sender.returnOf?.kind === "returned"
        ? [`${e.sender.exchange.id}:returned`]
        : [],
    ),
  );
  const noticeKeys = new Set(
    entries.flatMap((e) =>
      e.kind === "notice" && e.eventKey?.endsWith(":returned") ? [e.eventKey] : [],
    ),
  );
  const duplicates = new Set<string>();
  for (const e of entries) {
    if (e.kind === "notice" && e.eventKey && wakeKeys.has(e.eventKey)) duplicates.add(e.id);
    if (
      e.kind === "relay" &&
      e.eventKey?.endsWith(":returned@worker") &&
      (noticeKeys.has(e.eventKey.slice(0, -7)) || wakeKeys.has(e.eventKey.slice(0, -7)))
    )
      duplicates.add(e.id);
  }
  return duplicates;
}

/** A plugin outcome, even on old records that stored the assignee as sender. */
export function isRequestReturn(e: PublicEntry): boolean {
  if (e.kind === "notice") return e.eventKey?.endsWith(":returned") ?? false;
  if (e.kind === "relay") return e.eventKey?.endsWith(":returned@worker") ?? false;
  return e.kind === "user" && e.sender.kind === "agent" && e.sender.returnOf?.kind === "returned";
}

/** Model-facing card pointers get a short, localized display label. */
export function cardResult(e: PublicEntry): { card: string; verdict: Verdict } | null {
  if (e.kind === "user") {
    if (
      e.sender.kind !== "agent" ||
      !e.sender.ping ||
      (e.sender.returnOf?.kind !== "answer" && e.sender.returnOf?.kind !== "result")
    )
      return null;
  } else if (e.kind !== "relay" || e.dir !== "in") return null;
  const match =
    /^(?:Late, the request was already closed: )?Card ([A-Z][A-Z0-9]*-\d+): (?:comment by «[^»]+», verdict (ok|info)\.|«[^»]+» — (BLOCKED|CHANGES|QUESTION)\.)/.exec(
      e.text,
    );
  return match?.[1]
    ? { card: match[1], verdict: (match[2] ?? match[3] ?? "info").toLowerCase() as Verdict }
    : null;
}

/**
 * AGT-556 (D5.4): a request that points at its card comment («Card AGT-1, comment
 * 01… (REQUEST) by «…»: bb tasks show AGT-1»), as this agent sent it or as it
 * arrived. The chat shows «AGT-1 · request»; the opened row keeps the whole text.
 */
export function cardRequest(e: PublicEntry): { card: string } | null {
  if (e.kind === "user") {
    if (e.sender.kind !== "agent" || e.sender.returnOf) return null;
  } else if (e.kind !== "relay") return null;
  const match =
    /^(?:[^:\n]{1,60} (?:asks|просит):\s*)?Card ([A-Z][A-Z0-9]*-\d+), comment \S+ \(REQUEST\) by «[^»]+»/.exec(
      e.text,
    );
  return match?.[1] ? { card: match[1] } : null;
}

export function returnedResult(entry: PublicEntry): boolean {
  return (
    (entry.kind === "user" &&
      entry.sender.kind === "agent" &&
      entry.sender.returnOf?.kind === "result") ||
    (entry.kind === "relay" && entry.result === true)
  );
}

/**
 * AGT-504 (D-100): a return (answer or result) of a request no message of the
 * user started is agent talk; one of the user's own requests, or one whose
 * origin is not recorded, stays open (when in doubt, it does not fold).
 */
function agentOnlyReturn(e: PublicEntry): boolean {
  if (e.kind === "relay") return e.dir === "in" && !e.forUser && e.result !== true;
  if (e.kind !== "user" || e.forUser || e.sender.kind !== "agent") return false;
  const ret = e.sender.returnOf;
  if (ret?.kind !== "result" && ret?.kind !== "answer") return false;
  // A wake may carry work the user started: only plainly agent-born requests fold.
  const origin = e.sender.exchange.origin;
  return origin === "agent" || origin === "routine";
}

/**
 * Who wrote it to whom, for an entry that folds; null for one that stays open:
 * the user's own messages, replies and results for the user, task cards that
 * need the user, and anything else that is not traffic between agents.
 * AGT-504: a message with a card for the user never folds.
 * AGT-556 (D7): a pointer at a card comment («AGT-1 · changes needed») carries
 * no content of its own (the agent's own reply does), so it always folds, also
 * as the return of a request the user started.
 */
export function peerFold(
  e: PublicEntry,
  answered: ReadonlyMap<string, string> = NO_ANSWERS,
): { from: "peer" | "self"; tag: string | null; title: string | null; peer?: string } | null {
  if (e.kind === "agent") {
    if (e.choice) return null;
    // AGT-556 (D5.3): the agent's own note, not a message from «another thread».
    if (e.audience === "internal" && !e.answers) return { from: "self", tag: "note", title: null };
    const peer = e.answers ?? answered.get(e.id);
    return peer ? { from: "self", tag: "answer", title: null, peer } : null;
  }
  if (!cardResult(e)) {
    if ("forUser" in e && e.forUser) return null;
    if (isRequestReturn(e)) return null;
    if (returnedResult(e) && !agentOnlyReturn(e)) return null;
  }
  if (e.kind === "relay")
    return { from: e.dir === "out" ? "self" : "peer", tag: null, title: e.title };
  if (e.kind === "user") {
    if (e.sender.kind === "user") return null;
    if (e.sender.kind === "agent") {
      const ret = e.sender.returnOf;
      return { from: "peer", tag: ret ? ret.kind : "ask", title: ret?.title ?? null };
    }
    // Another BB thread (`bb agents say` inside it) or the command line.
    return { from: "peer", tag: null, title: null };
  }
  // A routed send that failed. A routed thread's reply stays open (AGT-257):
  // it answers the user, and folded it read as a bare "…" line. "Reply to
  // check" and questions wait for the user and stay open too.
  if (e.kind === "task" && e.link && e.event === "failed")
    return { from: "self", tag: e.event, title: null };
  return null;
}

/** One line of a message: its first sentence, without markup. */
export function peerSummary(text: string, max = PEER_SUMMARY_MAX): string {
  // Only the head is read: a long message costs the same as a short one.
  const paras = text
    .slice(0, 2000)
    .replace(BB_PREFIX, "")
    // composeAsk's "<Name> asks:": the row names the sender already.
    .replace(ASK_PREFIX, "")
    .split(/\n[ \t]*\n/)
    .map(flatten)
    .filter(Boolean);
  // The first sentence; a short one ("Bug for the backlog.") takes the next
  // ones of its paragraph, and a heading alone takes the next paragraph.
  const sentence = /^.+?[.!?…](?=\s|$)/;
  let first = "";
  for (const para of paras) {
    if (first && !first.endsWith(":")) break;
    let rest = para;
    while (rest && (first.length < PEER_SUMMARY_MIN || first.endsWith(":"))) {
      const part = sentence.exec(rest)?.[0] ?? rest;
      first = first ? `${first} ${part}` : part;
      rest = rest.slice(part.length).trimStart();
    }
  }
  if (first.length <= max) return first;
  const cut = first.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

/** One paragraph on one line, without markup. */
function flatten(para: string): string {
  return (
    para
      .split("\n")
      .filter((l) => !VIS_LINE.test(l) && !/^\s*```/.test(l))
      // A heading leads into its text: "## Done" + "Build passes." reads "Done: Build passes."
      .map((l) => l.replace(/^\s{0,3}#{1,6}\s+(.*?[^\s.!?…:])\s*$/, "$1:"))
      .map((l) => l.replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, ""))
      .join(" ")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\*+|~~|`+|(^|\s)_+|_+(?=\s|$)/g, "$1")
      .replace(/\s+/g, " ")
      .trim()
  );
}
