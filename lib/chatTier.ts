// AGT-556: the two layers of an agent's chat. The user's conversation with the
// agent (their messages, the agent's replies, questions to them, their
// decisions, failures of work they asked for) is always in sight: «talk».
// Everything else is «activity»: one line per entry, and a run of them between
// two talk rows folds into one quiet block that opens in place. Nothing is
// removed. Work that runs now shows in the tray above the composer only, so its
// «started» line is «hidden». Pure, no Node imports: the page uses it.
//
// Presentation only: never pass a tier to instruction, permission or routing
// checks. What counts as unread stays in lib/unread.ts (countsForUnread).

import { cardLive } from "./cardAsk.ts";
import { chatNum } from "./chatNum.ts";
import { type FeedInputItem, planFeed } from "./exchangeGroup.ts";
import { shownLevel } from "./handoffPlan.ts";
import { answeredAsks, duplicateReturnEntries, isRequestReturn, peerFold } from "./peerLine.ts";
import type { ChoiceView, PublicEntry, Task, TaskEntry } from "./types.ts";
import { isMessageTask } from "./unread.ts";
import { needsCardLive } from "./waiting.ts";

export type ChatTier = "talk" | "activity" | "hidden";

export interface TierContext {
  /** The entry's task as `tasks.list` gives it; undefined when its record is gone. */
  task?: { state: string } | undefined;
  /** The entry is its task's newest on the page, parts of answer blocks counted. */
  latest?: boolean;
  /** A worker's card that still waits on the user (lib/cardAsk.ts cardLive). */
  cardLive?: boolean;
  /** A question, step or approval that still waits on the user (lib/waiting.ts needsCardLive). */
  needsLive?: boolean;
  /** The entry holds an item of «what waits on you» (its Dismiss stays in sight). */
  waits?: boolean;
  /** lib/peerLine.ts answeredAsks, for replies written before `answers` existed. */
  answered?: ReadonlyMap<string, string>;
}

/** Work that runs now: only such a task has a spinner, a timer or Stop anywhere. */
export const runsNow = (task: { state: string } | undefined): boolean =>
  task?.state === "starting" || task?.state === "running" || task?.state === "queued";

/** The user's own decision on a choice card: a tap on an option or a typed answer. */
export const userDecided = (choice: ChoiceView | undefined): boolean =>
  choice?.state === "chosen" || choice?.state === "answered-in-text";

/** AGT-564: a card that asks the user to allow a command, a tool or a file change. */
export const approvalChoice = (choice: ChoiceView | undefined): boolean =>
  !!choice && (!!choice.detail || /^approval: /.test(choice.question));

/**
 * A result, review or failure that is not the user's: work another agent asked
 * for, or one whose result went back to an agent. An entry without `audience`
 * is the user's, as in countsForUnread.
 */
export const internalWork = (e: TaskEntry): boolean =>
  e.audience === "internal" || !!e.returnedTo || e.askedBy === "agent";

/** A result card shown as one line: the desk's reply carries it, or it is not the user's. */
export function oneLineResult(e: TaskEntry): boolean {
  if (e.event !== "result" && e.event !== "review" && e.event !== "failed") return false;
  if (e.link || e.cardId) return false;
  if (internalWork(e) || e.carriedBy) return true;
  if (e.uncarried) return false;
  return e.event !== "failed" && (e.compact === "pending" || e.compact === "on");
}

/**
 * «Agent is reading the result…»: only while the card is its task's newest
 * entry and younger than this. A card the wake never settled is a plain line.
 */
export const READING_MAX_MS = 10 * 60_000;
export function readingNow(
  e: Pick<TaskEntry, "compact" | "ts">,
  latest: boolean,
  now: number,
): boolean {
  if (e.compact !== "pending" || !latest) return false;
  const at = Date.parse(e.ts);
  return Number.isFinite(at) && now - at < READING_MAX_MS;
}

/**
 * AGT-556 (D8): «the agent is reading the result» holds for ten minutes. After
 * that the agent did not answer (its turn failed, the plugin restarted): the
 * mark goes, and the return is a full message again, shown once.
 */
export function settledReturn<T extends PublicEntry>(e: T, now: number): T {
  if (e.returnShown?.as !== "reading") return e;
  const at = Date.parse(e.ts);
  if (Number.isFinite(at) && now - at < READING_MAX_MS) return e;
  const { returnShown: _, ...rest } = e;
  return rest as T;
}

function taskTier(e: TaskEntry, ctx: TierContext): ChatTier {
  if (e.cardId) return ctx.cardLive ? "talk" : "activity";
  if (isMessageTask(e)) {
    if (oneLineResult(e)) return "activity";
    // A question or a step of work the user did not ask for is the agents' business.
    if (e.event === "needs_you" && internalWork(e) && !ctx.needsLive) return "activity";
    return "talk";
  }
  if (e.event === "needs_you" && (e.settled || e.askedOf))
    // A question that waits on the user in another chat still asks them.
    return e.askedUser && !e.settled ? "talk" : "activity";
  // A status line shows only as its task's newest entry.
  if (!ctx.latest || e.event === "closed") return "hidden";
  if (e.event === "started" || e.event === "queued")
    // The tray shows running work; a routed message is not in it.
    return e.link && runsNow(ctx.task) ? "activity" : "hidden";
  return ctx.needsLive ? "talk" : "activity";
}

/**
 * Where an entry of the page shows. `entry.parts` (an answer block) is talk.
 */
export function chatTier(e: PublicEntry, ctx: TierContext = {}): ChatTier {
  if (ctx.waits) return "talk";
  // AGT-556 (D8): the reply's details hold this return; it shows there, once.
  if (e.returnShown?.as === "hidden") return "hidden";
  // AGT-574: the only word about who has the user's request stays in sight.
  if (e.handOff) return "talk";
  if (e.kind === "agent" || e.kind === "task") {
    if (e.parts) return "talk";
    if (e.choice?.state === "open" || userDecided(e.choice)) return "talk";
    // AGT-564: an approval nobody needs any more is a line of the block.
    if (e.choice?.state === "closed" && approvalChoice(e.choice)) return "activity";
  }
  if (e.kind === "notice") {
    // A settled system line (an approval already answered, a stopped turn) is noise.
    if (e.settled || (e.level === "info" && e.text === "The agent was stopped.")) return "hidden";
    return shownLevel(e) === "error" || e.action || e.loginLanguage ? "talk" : "activity";
  }
  if (isRequestReturn(e)) return "activity";
  if (peerFold(e, ctx.answered)) return "activity";
  if (e.kind === "task") return taskTier(e, ctx);
  return "talk";
}

/** What the page knows of a task (a `tasks.list` row), as the tiers need it. */
export interface TierTask {
  state: Task["state"];
  interactionId: string | null;
  needsDismissed: boolean;
}

/**
 * Per task, the id of its newest entry on the page. AGT-556 (D2): the parts of
 * an answer block count: a result folded into a block above is still its task's
 * newest entry, not the «started» line left below it.
 */
export function latestTaskEntries(entries: readonly PublicEntry[]): Map<string, string> {
  const m = new Map<string, string>();
  const see = (e: PublicEntry) => {
    if (e.kind === "task" && chatNum(e.id) >= chatNum(m.get(e.task) ?? null)) m.set(e.task, e.id);
  };
  for (const e of entries) {
    see(e);
    for (const p of e.parts ?? []) see(p);
  }
  return m;
}

/** The context of one entry, from what the page has loaded. */
export function tierContext(
  e: PublicEntry,
  page: {
    tasks: ReadonlyMap<string, TierTask>;
    latestOfTask: ReadonlyMap<string, string>;
    /** Entry ids that hold an item of «what waits on you». */
    waiting?: ReadonlySet<string> | undefined;
    answered?: ReadonlyMap<string, string> | undefined;
  },
): TierContext & { task: TierTask | undefined; latest: boolean; needsLive: boolean } {
  const task = e.kind === "task" ? page.tasks.get(e.task) : undefined;
  const latestId = e.kind === "task" ? (page.latestOfTask.get(e.task) ?? null) : null;
  return {
    task,
    latest: latestId === e.id,
    needsLive: e.kind === "task" && needsCardLive(e, task, latestId),
    cardLive: e.kind === "task" && cardLive(e, task),
    waits: page.waiting?.has(e.id) ?? false,
    ...(page.answered ? { answered: page.answered } : {}),
  };
}

/**
 * AGT-637: the page's decision for every entry, from the chat alone: the one
 * answer to «is this row drawn» for the answer blocks and the reply chain. A
 * card or a question to the user counts as talk also once it is settled, so
 * that settling it never moves an answer over it.
 */
export function rowTiers(entries: readonly PublicEntry[]): (e: PublicEntry) => ChatTier {
  const latest = latestTaskEntries(entries);
  const answered = answeredAsks(entries);
  const duplicates = duplicateReturnEntries(entries);
  return (e) => {
    if (duplicates.has(e.id)) return "hidden";
    if (e.kind !== "task") return chatTier(e, { answered });
    // A start that is still its task's newest entry is work that runs.
    const tier = chatTier(e, { latest: latest.get(e.task) === e.id, task: { state: "running" } });
    const asked = e.event === "needs_you" && !internalWork(e);
    return asked && tier === "activity" ? "talk" : tier;
  };
}

export type FeedPart =
  | { kind: "row"; id: string }
  | { kind: "exchanges"; ids: string[] }
  | { kind: "block"; ids: string[] };

/**
 * The rows of the chat, in order: a talk row, an exchange group, or a block of
 * non-exchange activity rows. The page draws exactly this (ui/Chat.tsx:
 * chatTier per entry, planFeed over the rows); here without React, for the
 * tests and for counting. A day change breaks a block, as the day divider does
 * on the page.
 */
export function feedPlan(
  entries: readonly PublicEntry[],
  page: {
    tasks: ReadonlyMap<string, TierTask>;
    waiting?: ReadonlySet<string> | undefined;
    dayOf?: ((ts: string) => string) | undefined;
    /** The page's clock, for «reading» marks (settledReturn); without it they hold. */
    now?: number | undefined;
  },
): FeedPart[] {
  const latestOfTask = latestTaskEntries(entries);
  const answered = answeredAsks(entries);
  const duplicates = duplicateReturnEntries(entries);
  const items: FeedInputItem[] = [];
  for (const raw of entries) {
    if (duplicates.has(raw.id)) continue;
    const e = page.now === undefined ? raw : settledReturn(raw, page.now);
    const tier = chatTier(e, tierContext(e, { ...page, latestOfTask, answered }));
    if (tier === "hidden") continue;
    const day = page.dayOf?.(e.ts);
    items.push({ entry: e, tier, ...(day !== undefined ? { day } : {}) });
  }
  return planFeed(items).flatMap((part): FeedPart[] => {
    if (part.kind === "talk") return [{ kind: "row", id: part.entry.id }];
    if (part.kind === "exchanges")
      return [{ kind: "exchanges", ids: part.blocks.map((b) => b.segmentId) }];
    const ids = part.entries.map((e) => e.id);
    if (ids.length >= 2) return [{ kind: "block", ids }];
    return ids.map((id) => ({ kind: "row" as const, id }));
  });
}
