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

export function answerParts(entries: readonly PublicEntry[]) {
  const groups = new Map<string, Part[]>();
  for (const e of entries) {
    if (!e.answer || e.audience !== "user" || (e.kind !== "task" && e.kind !== "agent") || e.choice)
      continue;
    if (
      e.kind === "task"
        ? e.cardId || e.returnedTo || e.link || !["result", "review", "failed"].includes(e.event)
        : e.answers || e.ownerProposal
    )
      continue;
    let group = groups.get(e.answer.root);
    if (!group) {
      group = [];
      groups.set(e.answer.root, group);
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
  const groups = answerParts(entries);
  return entries
    .filter((e) => !e.answerAnchor || e.answerAnchor === e.id)
    .map((e) => {
      if (!e.answer || (e.kind !== "task" && e.kind !== "agent")) return e;
      const parts = groups.get(e.answer.root);
      return parts?.[0] === e && parts.length > 1 ? { ...e, parts } : e;
    });
}

export function visibleParts(parts: Part[]) {
  const covered = new Map<string, number | undefined>();
  const summaries = new Map<string, Part>();
  for (const p of parts) {
    if (p.kind === "task" && p.event === "result" && p.answer?.covers)
      covered.set(p.answer.covers, p.answer.coversRevision);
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
  const seen = new Set<string>();
  const newest = new Map<string, Part>();
  for (const p of parts) if (p.kind === "task" && p.event === "result") newest.set(p.task, p);
  return parts
    .filter((p) => {
      if (p.kind === "agent" && p.answer?.source && summaries.has(p.answer.source)) return false;
      return (
        p.kind !== "task" ||
        p.event !== "result" ||
        ((!covered.has(p.task) || covered.get(p.task) !== p.answer?.revision) &&
          newest.get(p.task) === p)
      );
    })
    .map((p) => summaries.get(p.id) ?? p)
    .filter((p) => {
      if (!p.text || p.vis?.length || p.details || (p.kind === "task" && p.event === "failed"))
        return true;
      if (seen.has(p.text)) return false;
      seen.add(p.text);
      return true;
    });
}
