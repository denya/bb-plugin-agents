// Replies to an earlier chat message (Telegram-style): which work a reply
// continues, and the quote the reply keeps. Pure, so the rules are tested.

import type { Runtime } from "./runtime.ts";
import { runOf } from "./turnRun.ts";
import { splitResultDetails, withResultDetails } from "./turns.ts";
import type { FrontDesk, PublicEntry, ReplyQuote, ShownReply, Task, UserEntry } from "./types.ts";
import { wakeRefOf } from "./wakeRef.ts";

export function attemptId(task: Task) {
  return JSON.stringify([task.revision, task.threadId, task.attempts?.length ?? 0, task.model]);
}

// Explicit progress markers carry the attempt. For legacy unmarked prose, split
// off first-person activity clauses without matching a list of task phrases.
function unmarkedContent(raw: string) {
  const clauses = raw.split(/(?<=[.!?;])(?=\s)|(?=\n)/u);
  return clauses
    .filter((clause) => {
      const start = clause.trimStart().replace(/^[-*> ]+/, "");
      if (start.endsWith("?") || start.startsWith("::agents-vis")) return true;
      const firstPerson =
        /^(?:(?:я|уже|сейчас)\s+){0,2}[а-яё]{2,}(?:ю|жу|ду|шу|ну|ру|зу|му|чу)(?:сь)?(?=\s|[.!…,]|$)/iu;
      const ongoing = /^(?:[a-z]+ing\s|I(?:['’](?:m|ll)| (?:am|will))\s|(?:estoy|voy a)\s)/iu;
      return !firstPerson.test(start) && !ongoing.test(start);
    })
    .join("")
    .trim();
}

export function currentProgress(
  raw: string,
  dispatch: FrontDesk["dispatch"],
  turn: string | null | undefined,
  tasks: Task[],
  substantive: boolean,
) {
  const attempts = dispatch && dispatch.turn === turn ? dispatch.attempts : {};
  const active = (ref: string) => {
    const task = tasks.find((t) => t.ref === ref);
    return (
      task &&
      task.state === "running" &&
      task.threadId &&
      !task.pendingTell &&
      !task.stoppedByPlugin &&
      (!task.recovery || task.recovery.step === "switch") &&
      attempts[ref] === attemptId(task)
    );
  };
  const lines = raw.split("\n");
  const marker = /^\s*\[\[progress:(t_[a-z0-9]+)\]\]\s*/;
  if (lines.some((line) => marker.test(line)))
    return lines
      .map((line) => {
        const match = marker.exec(line);
        return !match ? line : active(match[1]!) ? line.slice(match[0].length) : "";
      })
      .join("\n")
      .trim();
  const refs = Object.keys(attempts);
  return substantive || !refs.length || refs.every(active) ? raw : unmarkedContent(raw);
}

/** Longest quote kept on a reply and given to the front desk. */
export const QUOTE_MAX = 300;

/** Ids of the chat entries a reply may point to. */
export const ENTRY_ID = /^c_[0-9]{6,}$/;

const one = (s: string) =>
  s
    .split("\n")
    .filter((l) => !/^\s*::agents-vis\b/.test(l))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * The kinds of message a reply can quote: messages and the task cards the
 * chat shows as messages (a result, a reply to check, a failure, a question);
 * not status lines, notices or patches.
 */
export function canQuote(e: PublicEntry): boolean {
  if (e.kind === "user" || e.kind === "agent" || e.kind === "relay") return true;
  if (e.kind === "task")
    return (
      e.event === "result" ||
      e.event === "review" ||
      e.event === "failed" ||
      // AGT-441 (SPEC v1 D): a step card keeps its Reply target too.
      (e.event === "needs_you" && (e.needsType === "question" || e.needsType === "step"))
    );
  return false;
}

/** The quote a reply keeps of the message it answers. */
export function quoteOf(e: PublicEntry): ReplyQuote | null {
  if (!canQuote(e)) return null;
  const clip = (s: string) => {
    const t = one(s);
    return t.length > QUOTE_MAX ? `${t.slice(0, QUOTE_MAX - 1)}…` : t;
  };
  switch (e.kind) {
    case "user":
      return e.sender.kind === "user"
        ? { by: "user", label: "", text: clip(e.text) }
        : {
            by: "relay",
            label: e.sender.kind === "agent" ? e.sender.slug : "",
            text: clip(e.text),
          };
    case "agent":
      return { by: "agent", label: "", text: clip(splitResultDetails(e.text).text) };
    case "relay":
      return { by: "relay", label: e.peer, text: clip(splitResultDetails(e.text).text) };
    case "task":
      return {
        by: "task",
        label: one(e.link?.title ?? e.title),
        text: clip(splitResultDetails(e.text ?? "").text),
        ...(e.event === "review" || e.event === "failed" || e.event === "needs_you"
          ? { event: e.event }
          : {}),
      };
    default:
      return null;
  }
}

/**
 * The task a message belongs to, so a reply to it continues that work: a
 * task card names its task; an agent message the task its turn was about;
 * a user message the task it replied to. Only a task that still exists.
 */
export function workOf(e: PublicEntry, tasks: readonly Task[]): string | null {
  const ref =
    e.kind === "task"
      ? e.task
      : e.kind === "agent"
        ? (e.about ?? null)
        : e.kind === "user"
          ? e.replyTo
          : null;
  return ref && tasks.some((t) => t.ref === ref) ? ref : null;
}

/**
 * What a front-desk reply is about, from its turn: a wake names its task; a
 * user message its reply target; otherwise the one task the turn started.
 */
export function turnWork(
  turnEntryId: string | null,
  turnEntry: PublicEntry | undefined,
  tasks: readonly Task[],
): string | null {
  if (!turnEntryId) return null;
  const wake = wakeRefOf(turnEntryId);
  if (wake) return tasks.some((t) => t.ref === wake) ? wake : null;
  if (turnEntry?.kind === "user" && turnEntry.replyTo) return turnEntry.replyTo;
  const started = tasks.filter((t) => t.turn === turnEntryId);
  return started.length === 1 ? (started[0]?.ref ?? null) : null;
}

/**
 * The front-desk turn (user entry id or wake key) a finished turn answered,
 * from the keys in one request. A grouped request belongs to the entry
 * that carries its saved group. Otherwise the latest known key wins.
 */
export function turnOfKeys(
  keys: readonly string[],
  entries: readonly PublicEntry[],
): string | null {
  for (let i = keys.length - 1; i >= 0; i--) {
    const k = keys[i] as string;
    if (k.startsWith("wake:")) return k;
    const e = entries.find((x) => x.kind === "user" && x.clientKey === k);
    if (!e) continue;
    const owner = entries.find(
      (x) => x.kind === "user" && keys.includes(x.clientKey) && x.turnWith?.includes(e.id),
    );
    return (owner ?? e).id;
  }
  return null;
}

/** How far a message is swiped left before it lifts to reply (touch screens). */
export const SWIPE_REPLY_PX = 56;
const SWIPE_MAX_PX = 72;

/**
 * Which way a drag goes, decided once the finger has moved 8 px: "x" for a
 * mostly sideways drag to the left (a reply swipe), "y" for anything else
 * (a scroll, which the swipe then leaves alone). Null: not decided yet.
 */
export function swipeAxis(dx: number, dy: number): "x" | "y" | null {
  if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return null;
  return dx < 0 && Math.abs(dx) >= Math.abs(dy) * 1.5 ? "x" : "y";
}

/** Where a message sits during a reply swipe: left only, at most SWIPE_MAX_PX. */
export function swipeOffset(dx: number): number {
  return Math.max(Math.min(dx, 0), -SWIPE_MAX_PX);
}

/** AGT-515: what follows a preview that was cut: its full length and how to read it. */
export const cutMark = (length: number, ref: string) =>
  `[cut: ${length} characters; full text: agents_task_read ${ref}]`;

/** The mark of a reply whose quote of a task card is cut; "" when it is whole. */
export function quoteCut(e: PublicEntry | undefined, ref: string | null): string {
  if (e?.kind !== "task" || !ref) return "";
  const length = one(e.text ?? "").length;
  return length > QUOTE_MAX ? ` ${cutMark(length, ref)}` : "";
}

/** The state-block line that quotes the replied message to the front desk. */
export function replyLine(q: ReplyQuote, ts: string | null, mark = ""): string {
  const who =
    q.by === "user"
      ? "the user's own message"
      : q.by === "agent"
        ? "your message"
        : q.by === "task"
          ? `the ${
              q.event === "needs_you"
                ? "question"
                : q.event === "failed"
                  ? "failure"
                  : q.event === "review"
                    ? "reply-to-check"
                    : "result"
            } card «${q.label}»`
          : q.label
            ? `the message of agent ${q.label}`
            : "a message from another agent";
  const when = ts ? ` (${ts.slice(0, 16).replace("T", " ")} UTC)` : "";
  return `Replying to ${who}${when}: «${q.text}»${mark}`;
}

export const USER_WORDS_WINDOW = 24 * 3_600_000;

/** The chat content a user's turn answered, with its formatting intact. */
export function shownBefore(
  entries: readonly PublicEntry[],
  user: UserEntry,
  now: number,
  name?: string,
): ShownReply | null {
  if (user.sender.kind !== "user") return null;
  const make = (entry: PublicEntry, marked: boolean): ShownReply | null => {
    if (!canQuote(entry) || entry.kind === "user") return null;
    if (!("text" in entry) || !entry.text) return null;
    const when = entry.ts.slice(0, 16).replace("T", " ");
    const by = name ? `«${name}»` : "the agent";
    const what =
      entry.kind === "task" ? `the result card «${entry.title}»` : `what ${by} showed the user`;
    const raw = entry.text.replace(/^[^\S\r\n]*::agents-vis[^\r\n]*/gm, "[visual not quoted]");
    const details =
      (entry.kind === "task" || entry.kind === "agent") && entry.details
        ? entry.details
        : undefined;
    return {
      label: marked
        ? `${what} and the user replied to (${when} UTC)`
        : `${by}'s last message shown before it; the user did not mark a reply (${when} UTC)`,
      text: withResultDetails(raw, details),
      ts: entry.ts,
      entryId: entry.id,
    };
  };
  if (user.replyEntry) {
    const entry = entries.find((e) => e.id === user.replyEntry);
    const shown = entry && make(entry, true);
    if (shown) return shown;
  }
  for (let i = entries.findIndex((e) => e.id === user.id) - 1; i >= 0; i--) {
    const e = entries[i];
    if (!e || now - Date.parse(e.ts) > USER_WORDS_WINDOW) break;
    if (e.kind === "user" && e.sender.kind === "user") break;
    if ((e.kind === "agent" || e.kind === "task") && canQuote(e)) return make(e, false);
  }
  return null;
}

/**
 * AGT-441 (SPEC v1 A): the work this turn's user messages replied to (their
 * Reply targets). Empty for a wake, a routine or a turn with no reply.
 */
export function turnReplyTargets(
  rt: Pick<Runtime, "store">,
  slug: string,
): { refs: string[]; firstTitle: string | null } {
  const id = rt.store.require(slug).agent.frontDesk.turnEntryId;
  const first = id && !id.startsWith("wake:") ? rt.store.entry(slug, id) : undefined;
  if (first?.kind !== "user") return { refs: [], firstTitle: null };
  const refs = [
    ...new Set(
      runOf(rt, slug, first)
        .map((u) => u.replyTo)
        .filter((r): r is string => !!r),
    ),
  ];
  return { refs, firstTitle: refs[0] ? (rt.store.task(slug, refs[0])?.title ?? null) : null };
}

export type ReplyTarget = { ref: string } | { matterKey: string } | { threadId: string };

/**
 * AGT-441: the plugin, not the model, keeps the user's reply in the case they
 * replied to. Refuses only a proven mismatch: the reply's work has a matter and
 * the target belongs to another matter (or is another work with no shared
 * matter). Anything it cannot tell passes (a thread of the user's it does not
 * know, a start whose reply work has no matter).
 */
export function replyTargetRefusal(
  rt: Pick<Runtime, "store">,
  slug: string,
  target: ReplyTarget,
): string | null {
  const { refs } = turnReplyTargets(rt, slug);
  if (!refs.length) return null;
  const tasks = rt.store.require(slug).tasks.tasks;
  const byRef = (ref: string) => tasks.find((t) => t.ref === ref);
  const matterOf = (ref: string) => byRef(ref)?.matter?.key ?? null;
  const allowed = refs.map((r) => ({ ref: r, matter: matterOf(r) }));
  const allHaveMatter = allowed.every((a) => a.matter !== null);
  let wrong: Task | undefined;
  if ("ref" in target) {
    if (refs.includes(target.ref)) return null;
    const m = matterOf(target.ref);
    if (m !== null && allowed.some((a) => a.matter === m)) return null;
    wrong = byRef(target.ref);
    if (!wrong) return null;
  } else if ("matterKey" in target) {
    if (!allHaveMatter || allowed.some((a) => a.matter === target.matterKey)) return null;
    wrong = tasks.find((t) => t.matter?.key === target.matterKey);
    if (!wrong) return refusalText(rt, slug, allowed[0]?.ref ?? "", null, target.matterKey);
  } else {
    wrong = tasks.find(
      (t) =>
        !!t.matter && (t.threadId === target.threadId || t.matter.prev?.includes(target.threadId)),
    );
    if (!wrong?.matter || !allHaveMatter) return null;
    const m = wrong.matter.key;
    if (allowed.some((a) => a.matter === m)) return null;
  }
  return refusalText(rt, slug, allowed[0]?.ref ?? "", wrong ?? null, null);
}

function refusalText(
  rt: Pick<Runtime, "store">,
  slug: string,
  replied: string,
  wrong: Task | null,
  newMatter: string | null,
): string {
  const x = rt.store.task(slug, replied);
  const name = (t: Task | null | undefined) =>
    t ? `«${t.title}»${t.matter ? ` (${t.matter.title})` : ""}` : "";
  const to = wrong ? name(wrong) : `a new case «${newMatter}»`;
  return `Refused: the user replied to ${name(x)}, and this goes to ${to}. Send it to the work they replied to. If their message is really about another case, ask them one short question.`;
}
