// AGT-647 (SPEC v2): pure grouping and data contract for inter-agent exchange
// blocks. Groups all activity-tier entries of an exchange into one segment
// without crossing user messages or day boundaries, and separates exchange
// groups above non-exchange Activity stacks. Pure: no Node or React imports.

import {
  cardRequest,
  cardResult,
  endedReturn,
  isRequestReturn,
  peerFold,
  peerSummary,
  withoutLate,
} from "./peerLine.ts";
import type { PublicEntry, TaskEntry } from "./types.ts";

export type ExchangeStatus =
  | "waiting"
  | "working"
  | "question"
  | "done"
  | "failed"
  | "dropped"
  | "unsent"
  | "answered-below";

export type ExchangeStepKind =
  | "ask"
  | "receipt"
  | "read"
  | "answer"
  | "result"
  | "question"
  | "verdict"
  | "returned"
  | "ended";

export interface ExchangeStepData {
  entry: PublicEntry;
  dir: "out" | "in";
  kind: ExchangeStepKind;
  peerSlug: string;
  ts: string;
  title: string | null;
  summary: string;
  failed: boolean;
}

export interface ExchangeBlockData {
  segmentId: string;
  exchangeId: string;
  segmentIndex: number;
  askedBy: "self" | "peer";
  peerSlug: string;
  direction: "out" | "in" | "both";
  status: ExchangeStatus;
  droppedReason?: "cancelled" | "not-sent";
  waitsFor?: string;
  continuedFromTs?: string;
  prevSegmentId?: string;
  continuedAtTs?: string;
  nextSegmentId?: string;
  summary: string;
  startedAt: string;
  endedAt: string;
  entryIds: string[];
  steps: ExchangeStepData[];
}

export interface FeedInputItem {
  entry: PublicEntry;
  tier: "talk" | "activity";
  day?: string;
}

export type PlannedFeedPart =
  | { kind: "talk"; entry: PublicEntry; day?: string }
  | { kind: "exchanges"; blocks: ExchangeBlockData[]; day?: string }
  | { kind: "activity"; entries: PublicEntry[]; day?: string };

/** Unfinished or failed exchanges are pinned and never folded into "N earlier". */
export function isPinnedExchange(status: ExchangeStatus): boolean {
  return (
    status === "waiting" ||
    status === "working" ||
    status === "question" ||
    status === "unsent" ||
    status === "failed"
  );
}

const isInternalTask = (e: TaskEntry): boolean =>
  e.audience === "internal" || !!e.returnedTo || e.askedBy === "agent";

const SILENT_READ_RE = /read «.*» and did not reply\.?$/;

function isSilentReadNotice(e: PublicEntry): string | null {
  if (e.kind !== "notice" || !e.eventKey) return null;
  const m = /^([^:\s]+):answer(?::|$)/.exec(e.eventKey);
  return m?.[1] && SILENT_READ_RE.test(e.text) ? m[1] : null;
}

/** The exchange id an eligible activity entry belongs to, or null. */
export function exchangeIdOf(e: PublicEntry): string | null {
  if (e.kind === "relay") return e.exchange || null;
  if (e.kind === "user" && e.sender.kind === "agent") return e.sender.exchange.id || null;
  if (e.kind === "notice" && e.eventKey) {
    if (e.eventKey.endsWith(":returned")) return e.eventKey.slice(0, -":returned".length) || null;
    const readEx = isSilentReadNotice(e);
    if (readEx) return readEx;
  }
  if (e.kind === "agent" && e.exchange) return e.exchange;
  if (e.kind === "task" && e.exchange && isInternalTask(e)) return e.exchange;
  return null;
}

function peerSlugOf(e: PublicEntry): string {
  if (e.kind === "relay") return e.peer;
  if (e.kind === "user" && e.sender.kind === "agent") return e.sender.slug;
  if (e.kind === "agent") return e.answers ?? "";
  if (e.kind === "task") return e.returnedTo ?? "";
  return "";
}

function stepDirOf(e: PublicEntry): "out" | "in" {
  if (e.kind === "relay") return e.dir;
  if (e.kind === "agent" || e.kind === "task") return "out";
  return "in";
}

function stepTitleOf(e: PublicEntry): string | null {
  if (e.kind === "relay") return e.title;
  if (e.kind === "user" && e.sender.kind === "agent") return e.sender.returnOf?.title ?? null;
  if (e.kind === "task") return e.title;
  return null;
}

function stepSummaryOf(e: PublicEntry): string {
  if (isSilentReadNotice(e)) return "Read, no reply";
  const cr = cardResult(e);
  if (cr) {
    const verdict =
      cr.verdict === "ok"
        ? "ok"
        : cr.verdict === "changes"
          ? "changes needed"
          : cr.verdict === "blocked"
            ? "blocked"
            : cr.verdict === "question"
              ? "question"
              : "note";
    return `${cr.card} · ${verdict}`;
  }
  const req = cardRequest(e);
  if (req) return `${req.card} · request`;
  const ended = endedReturn(e);
  if (ended) return ended.title ? `${ended.title} · ${ended.how}` : ended.how;
  const raw = "text" in e && typeof e.text === "string" ? withoutLate(e.text) : "";
  return peerSummary(raw) || stepTitleOf(e) || "";
}

function stepFailed(e: PublicEntry): boolean {
  const ended = endedReturn(e);
  if (ended && !ended.byUser) return true;
  if (isRequestReturn(e)) return true;
  if (cardResult(e)?.verdict === "blocked") return true;
  if (peerFold(e)?.tag === "failed") return true;
  if (e.kind === "task" && e.event === "failed") return true;
  return false;
}

function rawStepKind(e: PublicEntry): ExchangeStepKind {
  if (isRequestReturn(e)) return "returned";
  if (isSilentReadNotice(e)) return "read";
  if (endedReturn(e)) return "ended";
  if (cardResult(e)) return "verdict";
  if (e.kind === "relay") {
    if (e.dir === "out") return "ask";
    return e.result ? "result" : "answer";
  }
  if (e.kind === "user" && e.sender.kind === "agent") {
    const ret = e.sender.returnOf;
    if (!ret) return "ask";
    if (ret.kind === "question") return "question";
    if (ret.kind === "verdict") return "verdict";
    if (ret.kind === "result") return "result";
    return "answer";
  }
  if (e.kind === "task") return "result";
  return "answer";
}

function isIncomingAnswerCandidate(e: PublicEntry, exchangeId: string): boolean {
  if (e.eventKey === `${exchangeId}:answer`) return true;
  if (e.kind === "relay" && e.dir === "in" && !e.result && !e.edit) return true;
  if (e.kind === "user" && e.sender.kind === "agent" && e.sender.returnOf?.kind === "answer")
    return true;
  return false;
}

function deriveAskedBy(entries: readonly PublicEntry[]): "self" | "peer" {
  const first = entries[0];
  if (first?.kind === "relay" && first.dir === "out") return "self";
  if (first?.kind === "user" && first.sender.kind === "agent") {
    return first.sender.returnOf ? "self" : "peer";
  }
  if (entries.some((e) => e.kind === "relay" && e.dir === "out")) return "self";
  if (entries.some((e) => e.kind === "user" && e.sender.kind === "agent" && !e.sender.returnOf))
    return "peer";
  if (entries.some((e) => e.kind === "agent" || e.kind === "task")) return "peer";
  return "self";
}

function buildSegment(
  exchangeId: string,
  segmentIndex: number,
  entries: readonly PublicEntry[],
): ExchangeBlockData {
  const segmentId = segmentIndex === 0 ? `x:${exchangeId}` : `x:${exchangeId}:${segmentIndex}`;
  const askedBy = deriveAskedBy(entries);
  const meta = [...entries].reverse().find((e) => e.exchangeMeta)?.exchangeMeta;
  const peerSlug = entries.map(peerSlugOf).find(Boolean) ?? "";

  // Build steps and mark receipt steps when accepted or followed by a later result/verdict.
  const rawKinds = entries.map(rawStepKind);
  const steps: ExchangeStepData[] = entries.map((entry, idx) => {
    let kind = rawKinds[idx]!;
    if (
      kind === "answer" &&
      isIncomingAnswerCandidate(entry, exchangeId) &&
      (meta?.state === "accepted" ||
        rawKinds
          .slice(idx + 1)
          .some((k) => k === "result" || k === "verdict" || k === "returned" || k === "ended"))
    ) {
      kind = "receipt";
    }
    return {
      entry,
      dir: stepDirOf(entry),
      kind,
      peerSlug: peerSlugOf(entry) || peerSlug,
      ts: entry.ts,
      title: stepTitleOf(entry),
      summary: stepSummaryOf(entry),
      failed: stepFailed(entry),
    };
  });

  const hasOut = steps.some((s) => s.dir === "out");
  const hasIn = steps.some((s) => s.dir === "in");
  const direction: "out" | "in" | "both" = hasOut && hasIn ? "both" : hasOut ? "out" : "in";

  // Extract dropped / unsent metadata from outgoing relay.
  const outRelay = entries.find((e) => e.kind === "relay" && e.dir === "out");
  const dropped = outRelay?.kind === "relay" ? outRelay.dropped : undefined;
  const unsent = outRelay?.kind === "relay" ? outRelay.unsent : undefined;

  const hasFailedStep = steps.some((s) => s.failed);
  const lastStep = steps.at(-1);
  const isQuestion =
    lastStep?.kind === "question" &&
    !(
      lastStep.entry.kind === "user" &&
      lastStep.entry.sender.kind === "agent" &&
      lastStep.entry.sender.returnOf?.edit
    ) &&
    meta?.state !== "resolved";

  let status: ExchangeStatus;
  let droppedReason: "cancelled" | "not-sent" | undefined;
  let waitsFor: string | undefined;

  if (dropped || meta?.resolution === "withdrawn") {
    status = "dropped";
    droppedReason = dropped ?? "cancelled";
  } else if (unsent) {
    status = "unsent";
    waitsFor = unsent.waitsFor;
  } else if (meta?.resolution === "returned" || hasFailedStep) {
    status = "failed";
  } else if (isQuestion) {
    status = "question";
  } else if (meta?.state === "accepted") {
    status = "working";
  } else if (meta?.state === "sent") {
    status = "waiting";
  } else {
    // Resolved, or historical/pruned record with no live exchangeMeta: show time only, never eternal Waiting.
    status = "done";
  }

  const summary = pickSummary(steps, status, waitsFor);

  return {
    segmentId,
    exchangeId,
    segmentIndex,
    askedBy,
    peerSlug,
    direction,
    status,
    ...(droppedReason ? { droppedReason } : {}),
    ...(waitsFor ? { waitsFor } : {}),
    summary,
    startedAt: entries[0]!.ts,
    endedAt: entries.at(-1)!.ts,
    entryIds: entries.map((e) => e.id),
    steps,
  };
}

function pickSummary(
  steps: readonly ExchangeStepData[],
  status: ExchangeStatus,
  waitsFor?: string,
): string {
  if (status === "failed") {
    return [...steps].reverse().find((s) => s.failed)?.summary || steps.at(-1)?.summary || "";
  }
  if (status === "unsent") {
    return waitsFor ? `Waits for ${waitsFor}` : (steps[0]?.summary ?? "");
  }
  if (
    status === "waiting" ||
    status === "working" ||
    status === "dropped" ||
    status === "answered-below"
  ) {
    return steps.find((s) => s.kind === "ask")?.summary || steps[0]?.summary || "";
  }
  return (
    [...steps]
      .reverse()
      .find(
        (s) =>
          s.kind === "result" ||
          s.kind === "answer" ||
          s.kind === "verdict" ||
          s.kind === "question" ||
          s.kind === "read",
      )?.summary ||
    steps.at(-1)?.summary ||
    ""
  );
}

const isUserBarrier = (e: PublicEntry): boolean => e.kind === "user" && e.sender.kind === "user";

/**
 * AGT-647 (SPEC v2): plan the chat feed into talk rows, exchange groups (above
 * Activity), and non-exchange activity stretches.
 */
export function planFeed(items: readonly FeedInputItem[]): PlannedFeedPart[] {
  // 1. Split into barrier-separated stretches (user message or day change).
  type Stretch = { day?: string; items: FeedInputItem[] };
  const stretches: Stretch[] = [];
  let current: Stretch | null = null;
  let lastDay: string | undefined;

  for (const item of items) {
    const dayChanged = item.day !== undefined && lastDay !== undefined && item.day !== lastDay;
    if (item.day !== undefined) lastDay = item.day;
    if (isUserBarrier(item.entry)) {
      current = null;
      stretches.push({ ...(item.day !== undefined ? { day: item.day } : {}), items: [item] });
      continue;
    }
    if (!current || dayChanged) {
      current = { ...(item.day !== undefined ? { day: item.day } : {}), items: [] };
      stretches.push(current);
    }
    current.items.push(item);
  }

  // 2. Group exchanges within each stretch (anchored at first occurrence), tracking continuations across barriers.
  const segCount = new Map<string, number>();
  const firstSeg = new Map<string, ExchangeBlockData>();
  const prevSeg = new Map<string, ExchangeBlockData>();

  type StretchNode =
    | { kind: "talk"; entry: PublicEntry; day?: string }
    | { kind: "exchange"; block: ExchangeBlockData; day?: string }
    | { kind: "activity"; entry: PublicEntry; day?: string };

  const stretchNodes: StretchNode[][] = [];

  for (const stretch of stretches) {
    const byExchange = new Map<string, { anchorIdx: number; entries: PublicEntry[] }>();
    for (let i = 0; i < stretch.items.length; i++) {
      const it = stretch.items[i]!;
      if (it.tier !== "activity") continue;
      const exId = exchangeIdOf(it.entry);
      if (!exId) continue;
      const existing = byExchange.get(exId);
      if (existing) existing.entries.push(it.entry);
      else byExchange.set(exId, { anchorIdx: i, entries: [it.entry] });
    }

    const anchoredAt = new Map<number, ExchangeBlockData>();
    for (const [exId, group] of byExchange) {
      const idx = segCount.get(exId) ?? 0;
      segCount.set(exId, idx + 1);
      const block = buildSegment(exId, idx, group.entries);
      if (idx === 0) {
        firstSeg.set(exId, block);
      } else {
        const seg0 = firstSeg.get(exId)!;
        block.continuedFromTs = seg0.startedAt;
        block.prevSegmentId = seg0.segmentId;
        const prior = prevSeg.get(exId);
        if (prior) {
          prior.continuedAtTs = block.endedAt;
          prior.nextSegmentId = block.segmentId;
          // Priority 4: "answered-below" when prior segment had no final response before barrier.
          const priorHasFinal = prior.steps.some(
            (s) =>
              s.kind === "answer" ||
              s.kind === "result" ||
              s.kind === "verdict" ||
              s.kind === "read" ||
              s.kind === "ended",
          );
          if (
            !priorHasFinal &&
            prior.status !== "dropped" &&
            prior.status !== "unsent" &&
            prior.status !== "failed"
          ) {
            prior.status = "answered-below";
            prior.summary = pickSummary(prior.steps, prior.status, prior.waitsFor);
          }
        }
      }
      prevSeg.set(exId, block);
      anchoredAt.set(group.anchorIdx, block);
    }

    const nodes: StretchNode[] = [];
    for (let i = 0; i < stretch.items.length; i++) {
      const it = stretch.items[i]!;
      if (it.tier === "talk") {
        nodes.push({
          kind: "talk",
          entry: it.entry,
          ...(it.day !== undefined ? { day: it.day } : {}),
        });
        continue;
      }
      const exId = exchangeIdOf(it.entry);
      if (exId) {
        const block = anchoredAt.get(i);
        if (block) {
          nodes.push({ kind: "exchange", block, ...(it.day !== undefined ? { day: it.day } : {}) });
        }
        // Non-anchor entries of this exchange are already inside `block`.
        continue;
      }
      nodes.push({
        kind: "activity",
        entry: it.entry,
        ...(it.day !== undefined ? { day: it.day } : {}),
      });
    }
    stretchNodes.push(nodes);
  }

  // 3. Between talk rows (and stretch boundaries), emit exchanges above non-exchange activity.
  const out: PlannedFeedPart[] = [];
  for (const nodes of stretchNodes) {
    let pendingEx: ExchangeBlockData[] = [];
    let pendingAct: PublicEntry[] = [];
    let pendingDay: string | undefined;

    const flush = () => {
      if (pendingEx.length) {
        out.push({
          kind: "exchanges",
          blocks: pendingEx,
          ...(pendingDay !== undefined ? { day: pendingDay } : {}),
        });
        pendingEx = [];
      }
      if (pendingAct.length) {
        out.push({
          kind: "activity",
          entries: pendingAct,
          ...(pendingDay !== undefined ? { day: pendingDay } : {}),
        });
        pendingAct = [];
      }
      pendingDay = undefined;
    };

    for (const node of nodes) {
      if (node.kind === "talk") {
        flush();
        out.push({
          kind: "talk",
          entry: node.entry,
          ...(node.day !== undefined ? { day: node.day } : {}),
        });
      } else if (node.kind === "exchange") {
        pendingDay ??= node.day;
        pendingEx.push(node.block);
      } else {
        pendingDay ??= node.day;
        pendingAct.push(node.entry);
      }
    }
    flush();
  }

  return out;
}
