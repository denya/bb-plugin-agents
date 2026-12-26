// Display lineage only. Never pass these links to instruction, permission or routing checks.

import { rowTiers } from "./chatTier.ts";
import { peerFold } from "./peerLine.ts";
import type { AgentEntry, FileLinkRecord, PublicEntry, Task, TaskEntry } from "./types.ts";
import { carries } from "./wakeDup.ts";
import { wakeRefOf } from "./wakeRef.ts";

export interface AnswerLink {
  root: string;
  revision?: number;
  // A wider assignment explicitly includes this task's finding.
  covers?: string;
  coversRevision?: number;
  // A desk reply only replaces the result it actually read.
  source?: string;
}
export type Part = TaskEntry | AgentEntry;

export function answerLink(t: Task): AnswerLink | undefined {
  if (t.exchange || t.handoff || t.chain) return;
  if (t.routine) return { root: `run:${t.routine.run}`, revision: t.revision };
  if (t.answer && t.answer.revision === t.revision) return t.answer;
  if (t.revision > 1 && t.tellTurn) return { root: t.tellTurn, revision: t.revision };
  return undefined;
}

export function assignment(
  tasks: Task[],
  turn: string | null | undefined,
  ref: string,
  args: { answerOf?: string; coversAnswer?: boolean; independentAnswer?: boolean },
) {
  const parent = args.answerOf || wakeRefOf(turn);
  const prior = parent && tasks.find((t) => t.ref === parent);
  const link = prior ? answerLink(prior) : undefined;
  if (args.answerOf && !link) throw new Error("Choose a current direct task for answerOf.");
  if (args.independentAnswer) return { root: ref, revision: 1 };
  if (link)
    return {
      root: link.root,
      revision: 1,
      ...(args.coversAnswer && parent ? { covers: parent, coversRevision: link.revision } : {}),
    };
  if (turn?.startsWith("c_")) return { root: turn, revision: 1 };
  return undefined;
}

export function deskLink(entries: PublicEntry[], key: string | null | undefined) {
  const ref = wakeRefOf(key);
  if (!ref) return;
  const source = [...entries]
    .reverse()
    .find(
      (e) =>
        e.kind === "task" &&
        e.task === ref &&
        e.answer &&
        (e.event === "result" || e.event === "review") &&
        key === `wake:${ref}:${e.answer.revision}`,
    );
  if (source?.answer) return { root: source.answer.root, source: source.id };
}

/**
 * AGT-637: the turn whose confirmed result an entry shows, from its stored key
 * `confirmed:<turn>:<root>:…` (Runtime.dispatched). The root can hold a colon
 * itself; a turn that is no chat entry (a wake) names no question.
 */
export function confirmedTurn(eventKey: string | undefined): string | undefined {
  return /^confirmed:(c_\d+):/.exec(eventKey ?? "")?.[1];
}

/**
 * AGT-637: the user's message each answer answers, by the answer's id, from what
 * is stored and never from where it stands: the turn that asked (`reportRoot`),
 * the user's own reply to that work (`replyTo`), the turn that confirmed the
 * result (confirmedTurn), then the root of the answer. A
 * reply on a result it read answers what the result answered.
 */
export function questions(entries: readonly PublicEntry[]): Map<string, string> {
  const own = new Set(
    entries.flatMap((e) => (e.kind === "user" && e.sender.kind === "user" ? [e.id] : [])),
  );
  const known = (id: string | undefined) => (id && own.has(id) ? id : undefined);
  const followUp = new Map<string, string>();
  const out = new Map<string, string>();
  for (const e of entries.flatMap((x): PublicEntry[] => x.parts ?? [x])) {
    if (e.kind === "user" && own.has(e.id) && e.replyTo) followUp.set(e.replyTo, e.id);
    if (e.kind !== "task" && e.kind !== "agent") continue;
    const work = e.kind === "task" ? e.task : e.about;
    const question =
      known(e.reportRoot) ??
      out.get(e.answer?.source ?? "") ??
      followUp.get(work ?? "") ??
      known(confirmedTurn(e.eventKey)) ??
      known(e.answer?.root);
    if (question) out.set(e.id, question);
  }
  return out;
}

/**
 * A message between agents that folds into their line, and nothing else: when
 * unsure, the row is a boundary. An approval, a notice and the agent's own note
 * can fold or show small too, but they are words to the user.
 */
function agentsTraffic(e: PublicEntry): boolean {
  if (e.kind === "task" || e.ownNote) return false;
  if (e.kind === "user" && e.sender.kind !== "agent") return false;
  return peerFold(e) !== null;
}

/**
 * The answer blocks of a chat, keyed by the id of each block's first part.
 * AGT-637: a block holds parts of one answer to one question that stand next to
 * each other. A row the page draws between them ends it, so a later result is
 * never lifted above what was written before it; the reply chain
 * (lib/replyChain.ts) leads back to the question. A failure always starts its
 * own block: it is news, also under an answer already read. One exception, from
 * AGT-556: the agent's reply on a result it just read joins that result across
 * folded messages between agents (agentsTraffic), never across another row.
 */
export function answerParts(entries: readonly PublicEntry[], shown = entries) {
  const groups = new Map<string, Part[]>();
  const question = questions(entries);
  const tier = rowTiers(shown);
  let open: Part[] = [];
  let apart = false;
  for (const [i, e] of entries.entries()) {
    const part = answerPart(e);
    if (!part) {
      const row = shown[i] ?? e;
      const drawn = tier(row);
      if (drawn === "activity" && agentsTraffic(row)) apart = true;
      else if (drawn !== "hidden") open = [];
      continue;
    }
    const first = open[0];
    const read = part.kind === "agent" && open.some((p) => p.id === part.answer?.source);
    const joins =
      first?.answer?.root === part.answer?.root &&
      question.get(first?.id ?? "") === question.get(part.id) &&
      !(part.kind === "task" && part.event === "failed") &&
      (!apart || read);
    if (!first || !joins) {
      open = [];
      groups.set(e.id, open);
      apart = false;
    }
    open.push(part);
  }
  return groups;
}

/** The entry as a part of an answer to the user. */
function answerPart(e: PublicEntry): Part | null {
  if (!e.answer || e.audience !== "user" || (e.kind !== "task" && e.kind !== "agent") || e.choice)
    return null;
  const other =
    e.kind === "task"
      ? e.cardId || e.returnedTo || e.link || !["result", "review", "failed"].includes(e.event)
      : // AGT-637: a note about a card folds once the card is settled, on its own.
        e.answers || e.ownerProposal || e.aboutCard?.length;
  return other ? null : e;
}

const fileRefs = (files: readonly FileLinkRecord[] | undefined): string[] | undefined =>
  files?.map((f) => ("url" in f ? `${f.label} ${f.url}` : `${f.label} ${f.target.path}`));

const fileKey = (f: FileLinkRecord): string =>
  "url" in f
    ? f.url
    : JSON.stringify([
        f.target.kind,
        f.target.kind === "host"
          ? f.target.hostId
          : f.target.kind === "workspace"
            ? f.target.environmentId
            : f.target.threadId,
        f.target.path,
      ]);

/** The agent's reply stands for the result it read: the result's text need not show again. */
const stands = (reply: AgentEntry, result: TaskEntry): boolean =>
  result.compact === "on" ||
  carries(reply.text, { text: result.text ?? "", files: fileRefs(result.files) });

const isUserReply = (e: PublicEntry): e is AgentEntry =>
  e.kind === "agent" &&
  (e.audience === "user" || !e.audience || !!e.ownNote) &&
  !e.answers &&
  !e.choice;

/**
 * AGT-647: find the standalone AgentEntry that carries a folded TaskEntry
 * (compact === "on" or carriedBy) when not merged into the same AnswerMessage.
 */
function carrierOf(
  entries: readonly PublicEntry[],
  index: number,
  task: TaskEntry,
): AgentEntry | undefined {
  if (task.carriedBy) {
    const target = entries.find((e) => e.id === task.carriedBy);
    return target?.kind === "agent" ? target : undefined;
  }
  if (task.compact !== "on") return undefined;
  let fallback: AgentEntry | undefined;
  for (let i = index + 1; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.kind === "user" && e.sender.kind === "user") break;
    if (!isUserReply(e)) continue;
    if (e.answer?.source === task.id || e.about === task.task) return e;
    fallback ??= e;
  }
  return fallback;
}

// Keep the log, original ids, star targets and reply quotes intact. Collapse only
// in the read model, before windowing. The first card owns the read cursor.
// `shown`: the same entries with the page's marks (lib/chatReturn.ts), which say
// what the page draws between two parts.
export function markAnswers(entries: readonly PublicEntry[], shown = entries) {
  const anchors = new Map<string, string>();
  const groups = answerParts(entries, shown);
  const parts = new Map<string, Part>();
  for (const group of groups.values()) {
    for (const e of group) parts.set(e.id, e);
    if (group.length < 2) continue;
    for (const e of group) anchors.set(e.id, group[0]!.id);
  }
  // A reply in another block carries the result it read: the content shows once, there.
  const carried = new Map<string, string>();
  const inPlace = new Set<string>();
  for (const p of parts.values()) {
    const source = p.kind === "agent" ? parts.get(p.answer?.source ?? "") : undefined;
    if (p.kind !== "agent" || source?.kind !== "task" || !stands(p, source)) continue;
    const together = anchors.has(p.id) && anchors.get(p.id) === anchors.get(source.id);
    if (together) inPlace.add(source.id);
    else carried.set(source.id, p.id);
  }
  const marked = entries.map((e) => {
    const answerAnchor = anchors.get(e.id);
    const carriedBy = inPlace.has(e.id) ? undefined : carried.get(e.id);
    if (!answerAnchor && !carriedBy) return e;
    return { ...e, ...(answerAnchor ? { answerAnchor } : {}), ...(carriedBy ? { carriedBy } : {}) };
  });

  // AGT-647: preserve files and vis from folded TaskEntry cards under their
  // standalone carrying AgentEntry (read-model only, never stored).
  const extraFiles = new Map<string, FileLinkRecord[]>();
  const seenFiles = new Map<string, Set<string>>();
  const extraVis = new Map<string, string[]>();
  const seenVis = new Map<string, Set<string>>();
  for (const [i, e] of marked.entries()) {
    if (e.kind !== "task" || (!e.files?.length && !e.vis?.length)) continue;
    if (e.compact !== "on" && !e.carriedBy) continue;
    const carrier = carrierOf(marked, i, e);
    if (!carrier) continue;
    if (carrier.answerAnchor && carrier.answerAnchor === e.answerAnchor) continue;
    if (e.files?.length) {
      let seen = seenFiles.get(carrier.id);
      if (!seen) {
        seen = new Set<string>();
        seenFiles.set(carrier.id, seen);
      }
      const list = extraFiles.get(carrier.id) ?? [];
      for (const f of e.files) {
        const key = fileKey(f);
        if (seen.has(key)) continue;
        seen.add(key);
        list.push(f);
      }
      if (list.length) extraFiles.set(carrier.id, list);
    }
    if (e.vis?.length) {
      let seen = seenVis.get(carrier.id);
      if (!seen) {
        seen = new Set<string>(carrier.vis ?? []);
        seenVis.set(carrier.id, seen);
      }
      const list = extraVis.get(carrier.id) ?? [];
      for (const id of e.vis) {
        if (seen.has(id)) continue;
        seen.add(id);
        list.push(id);
      }
      if (list.length) extraVis.set(carrier.id, list);
    }
  }
  if (!extraFiles.size && !extraVis.size) return marked;
  return marked.map((e) => {
    if (e.kind !== "agent") return e;
    const carriedFiles = extraFiles.get(e.id);
    const carriedVis = extraVis.get(e.id);
    if (!carriedFiles && !carriedVis) return e;
    return {
      ...e,
      ...(carriedFiles ? { carriedFiles } : {}),
      ...(carriedVis ? { carriedVis } : {}),
    };
  });
}

export function answerPage(entries: readonly PublicEntry[]) {
  // The stored view decided the blocks (answerAnchor): rows filtered out for
  // display, a user's message among them, never change that grouping.
  const groups = new Map<string, Part[]>();
  for (const e of entries) {
    if (!e.answerAnchor || (e.kind !== "task" && e.kind !== "agent")) continue;
    const group = groups.get(e.answerAnchor);
    if (group) group.push(e);
    else groups.set(e.answerAnchor, [e]);
  }
  return entries
    .filter((e) => !e.answerAnchor || e.answerAnchor === e.id)
    .map((e) => {
      const parts = groups.get(e.id);
      return parts && parts.length > 1 ? { ...e, parts } : e;
    });
}

// Keep the version list intact, including old file metadata and reply ids.
// A routine run has its own root, even if a later run reuses the thread.
export function answerSources(parts: Part[]) {
  const groups = new Map<string, Part[]>();
  for (const p of parts) {
    const key = p.kind === "task" ? p.task : p.id;
    const versions = groups.get(key) ?? [];
    versions.push(p);
    groups.set(key, versions);
  }
  return [...groups.values()].map((versions) =>
    versions.sort((a, b) => (a.answer?.revision ?? 0) - (b.answer?.revision ?? 0)),
  );
}

export function answerFiles(parts: Part[]) {
  const seen = new Set<string>();
  const out: TaskEntry[] = [];
  for (const p of [...parts].reverse()) {
    if (p.kind !== "task") continue;
    const files = p.files?.filter((f) => {
      const key = fileKey(f);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (files?.length || p.event === "failed") out.push({ ...p, files });
  }
  return out.reverse();
}

/** AGT-647: visualizations from folded/summarized task parts not already shown in visible parts. */
export function answerVis(parts: Part[], shown = visibleParts(parts)): string[] {
  const visible = new Set<string>();
  for (const p of shown) for (const id of p.vis ?? []) visible.add(id);
  const out: string[] = [];
  for (const p of parts) {
    if (p.kind !== "task") continue;
    for (const id of p.vis ?? []) {
      if (visible.has(id)) continue;
      visible.add(id);
      out.push(id);
    }
  }
  return out;
}

// Compare complete prose units only within an explicitly linked answer. Do not
// split a table, code block, list, link or visualization into partial Markdown.
function units(text: string) {
  if (/^```|^~~~/m.test(text)) return [text];
  return text
    .split(/(\n\n+)/)
    .flatMap((block) =>
      /^(?:\s*[-*+>#|]|\s*\d+[.)] )/m.test(block) || block.includes("](")
        ? [block]
        : block.split(/(?<=[.!?])(?=\s+\p{Lu})|(?= · )/u),
    );
}

// An explicit scope hint alone cannot certify that a report is complete.
// A before/after pair may also appear as a single Markdown transition.
function withoutRepeatedPair(text: string, report: string) {
  return text.replace(
    /^\*\*(?:Было|Before)\*\* — (https?:\/\/\S+)\n\n\*\*(?:Станет|After)\*\* — (https?:\/\/\S+)$/gm,
    (pair, from, to) =>
      report
        .split("\n")
        .some((line) => line.includes(`](${from}) → [`) && line.includes(`](${to})`))
        ? ""
        : pair,
  );
}

function covers(p: Part, other: Part) {
  return (
    other.kind === "task" &&
    p.answer?.covers === other.task &&
    p.answer.coversRevision === other.answer?.revision
  );
}

export function visibleParts(parts: Part[]) {
  const summaries = new Map<string, Part>();
  const newest = new Map<string, TaskEntry>();
  for (const p of parts) {
    if (p.kind === "task" && p.event === "result") {
      const prev = newest.get(p.task);
      if (!prev || (prev.answer?.revision ?? 0) <= (p.answer?.revision ?? 0)) newest.set(p.task, p);
    }
    if (
      p.kind === "agent" &&
      p.answer?.source &&
      parts.some((t) => t.id === p.answer?.source && t.kind === "task" && stands(p, t))
    )
      summaries.set(p.answer.source, p);
  }
  const current = parts
    .filter((p) => !p.carriedBy)
    .filter((p) =>
      p.kind === "agent"
        ? !p.answer?.source || !summaries.has(p.answer.source)
        : p.event !== "result" || newest.get(p.task) === p,
    )
    .map((p) => summaries.get(p.id) ?? p);
  // A late partial desk answer belongs before the unresolved stop it accompanies.
  const unresolved = (p: Part) =>
    p.kind === "task" &&
    p.event === "failed" &&
    (newest.get(p.task)?.answer?.revision ?? 0) <= (p.answer?.revision ?? 0);
  current.sort((a, b) => Number(unresolved(a)) - Number(unresolved(b)));
  const owners = new Map<string, Part>();
  const pieces = new Map<Part, string[]>();
  for (const p of current) {
    if (!p.text || p.vis?.length || (p.kind === "task" && p.event === "failed")) continue;
    const text = p.text.includes("**")
      ? current.reduce(
          (text, q) =>
            q !== p && q.text?.includes(" → ") ? withoutRepeatedPair(text, q.text) : text,
          p.text,
        )
      : p.text;
    const blocks = units(text);
    pieces.set(p, blocks);
    for (const block of blocks) {
      const key = block.trim();
      if (!key) continue;
      const owner = owners.get(key);
      if (
        !owner ||
        covers(p, owner) ||
        (!covers(owner, p) && (owner.text?.length ?? 0) < p.text.length)
      )
        owners.set(key, p);
    }
  }
  return current.flatMap((p) => {
    const blocks = pieces.get(p);
    if (!blocks) return [p];
    const text = blocks
      .filter((b) => !b.trim() || owners.get(b.trim()) === p)
      .join("")
      .trim();
    if (!text && !p.details) return [];
    return [text === p.text ? p : { ...p, text }];
  });
}
