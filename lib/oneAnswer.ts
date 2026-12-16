// Display lineage only. Never pass these links to instruction, permission or routing checks.

import type { AgentEntry, PublicEntry, Task, TaskEntry } from "./types.ts";
import { substantiveReply } from "./wakeDup.ts";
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
 * The answer blocks of a chat, keyed by the id of each block's first part.
 * AGT-556: a block never crosses a message of the user. A routine's root lives
 * while its thread is reused and a later revision keeps its root, so the first
 * part after the user wrote starts a new block of the same root: an answer
 * always stands below the message it answers.
 */
export function answerParts(entries: readonly PublicEntry[]) {
  const groups = new Map<string, Part[]>();
  let open = new Map<string, Part[]>();
  for (const [index, e] of entries.entries()) {
    if (e.kind === "user" && e.sender.kind === "user") {
      open = new Map();
      continue;
    }
    if (!e.answer || e.audience !== "user" || (e.kind !== "task" && e.kind !== "agent") || e.choice)
      continue;
    if (
      e.kind === "task"
        ? e.cardId || e.returnedTo || e.link || !["result", "review", "failed"].includes(e.event)
        : e.answers || e.ownerProposal
    )
      continue;
    let group = open.get(e.answer.root);
    // Folding a stop into the first answer must never lift it above an intervening row.
    if (
      group &&
      e.kind === "task" &&
      e.event === "failed" &&
      entries[index - group.length] !== group[0]
    )
      continue;
    if (!group) {
      group = [];
      open.set(e.answer.root, group);
      groups.set(e.id, group);
    }
    group.push(e);
  }
  return groups;
}

// Keep the log, original ids, star targets and reply quotes intact. Collapse only
// in the read model, before windowing. The first card owns the read cursor.
export function markAnswers(entries: readonly PublicEntry[]) {
  const anchors = new Map<string, string>();
  for (const group of answerParts(entries).values()) {
    if (group.length < 2) continue;
    const first = group[0]!;
    for (const e of group) anchors.set(e.id, first.id);
  }
  return entries.map((e) => (anchors.has(e.id) ? { ...e, answerAnchor: anchors.get(e.id) } : e));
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
      const key =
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
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (files?.length || p.event === "failed") out.push({ ...p, files });
  }
  return out.reverse();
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
      parts.some(
        (t) =>
          t.id === p.answer?.source &&
          t.kind === "task" &&
          (t.compact === "on" || substantiveReply(p.text, t.text ?? "")),
      )
    )
      summaries.set(p.answer.source, p);
  }
  const current = parts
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
