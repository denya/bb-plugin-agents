// Replies to an earlier chat message (Telegram-style): which work a reply
// continues, and the quote the reply keeps. Pure, so the rules are tested.

import { matterKey } from "./matterKey.ts";
import type { Runtime } from "./runtime.ts";
import { runOf } from "./turnRun.ts";
import { splitResultDetails, withResultDetails } from "./turns.ts";
import type {
  FrontDesk,
  PublicEntry,
  ReplyQuote,
  ShownReply,
  Task,
  TaskTopic,
  UserEntry,
} from "./types.ts";
import { wakeRefOf } from "./wakeRef.ts";

export function attemptId(task: Task) {
  return JSON.stringify([task.revision, task.threadId, task.attempts?.length ?? 0, task.model]);
}

const PROGRESS = " · in progress";

/** The plugin's own line that a work runs. */
const progressLine = (title: string) => `${title}${PROGRESS}`;

/**
 * AGT-636: the message holds nothing but such lines. New ones say so themselves
 * (`AgentEntry.progress`); one stored before that is known by its lines.
 */
export function isProgress(e: { text: string; progress?: true }): boolean {
  if (e.progress) return true;
  const lines = e.text.split("\n").filter((l) => l.trim());
  return lines.length > 0 && lines.every((l) => l.length > PROGRESS.length && l.endsWith(PROGRESS));
}

// Progress is a projection of the recorded attempt. Never publish the desk's
// wording as status. null asks the caller to extract legacy facts first.
export function currentProgress(
  raw: string,
  dispatch: FrontDesk["dispatch"],
  turn: string | null | undefined,
  tasks: Task[],
  substantive: boolean,
  facts: string | null | undefined,
): { text: string; progress: boolean } | null {
  const attempts = dispatch && dispatch.turn === turn ? dispatch.attempts : {};
  const status = (ref: string) => {
    const task = tasks.find((t) => t.ref === ref);
    return task &&
      task.state === "running" &&
      task.threadId &&
      !task.pendingTell &&
      !task.stoppedByPlugin &&
      (!task.recovery || task.recovery.step === "switch") &&
      attempts[ref] === attemptId(task)
      ? progressLine(task.title)
      : "";
  };
  const refs = Object.keys(attempts);
  const separated = refs.length > 0 && refs.every((ref) => dispatch?.separated?.includes(ref));
  const own = (text: string) => ({ text, progress: false });
  const states = () => {
    const text = refs.map(status).filter(Boolean).join("\n");
    return { text, progress: !!text };
  };
  if (separated && !substantive) return states();
  const lines = raw.split("\n");
  const marker = /^\s*\[\[progress:(t_[a-z0-9]+)\]\]\s*/;
  if (lines.some((line) => marker.test(line))) {
    const text = lines
      .map((line) => {
        const match = marker.exec(line);
        return match ? status(match[1]!) : line;
      })
      .join("\n")
      .trim();
    return { text, progress: !!text && lines.every((line) => !line.trim() || marker.test(line)) };
  }
  if (substantive || !refs.length) return own(raw);
  if (facts === undefined) return null;
  return facts ? own(facts) : states();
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
        ...(e.inReplyTo ? { inReplyTo: one(e.inReplyTo) } : {}),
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

/** AGT-600: the mark of work that began as a reply to another work, after its title. */
export const inReplyTo = (title: string | undefined) =>
  title ? ` · In reply to «${one(title)}»` : "";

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
            } card «${q.label}»${inReplyTo(q.inReplyTo)}`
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
  tasks: readonly Task[] = [],
): ShownReply | null {
  // A tap that chose a work carries the message it is about, not the question before it.
  if (user.sender.kind !== "user" || user.workPick) return null;
  const make = (entry: PublicEntry, marked: boolean): ShownReply | null => {
    if (!canQuote(entry) || entry.kind === "user") return null;
    if (!("text" in entry) || !entry.text) return null;
    const when = entry.ts.slice(0, 16).replace("T", " ");
    const by = name ? `«${name}»` : "the agent";
    const what =
      entry.kind === "task" ? `the result card «${entry.title}»` : `what ${by} showed the user`;
    const ref = workOf(entry, tasks);
    const work = ref ? tasks.find((t) => t.ref === ref) : undefined;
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
      ...(marked ? { marked: true as const } : {}),
      ...(work ? { work: { ref: work.ref, title: work.title } } : {}),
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
 * AGT-600: the work the last message shown belongs to, for a message of the user that
 * marks no reply: the front desk hears where that text may go before it picks.
 */
export function lastShownWork(
  rt: Pick<Runtime, "store">,
  slug: string,
  user: UserEntry,
): ShownReply["work"] | null {
  if (user.replyTo) return null;
  const { tasks } = rt.store.require(slug).tasks;
  const shown = shownBefore(rt.store.view(slug), user, Date.parse(user.ts), undefined, tasks);
  return (!shown?.marked && shown?.work) || null;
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

/** AGT-600: the root of a work's topic: the first work the user replied to, or the work itself. */
export const topicOf = (t: Task): TaskTopic =>
  t.topic ?? { ref: t.ref, title: t.title, ...(t.matter ? { key: t.matter.key } : {}) };

/**
 * AGT-600 (D-153): the stored references of a work: its ref, its matter and its
 * threads, with those of the work it was a reply to. Never a title, a word or a
 * board card (one card often holds several subjects).
 */
export function topicKeys(
  t: Pick<Task, "ref" | "topic" | "matter" | "threadId" | "route">,
): Set<string> {
  const keys = [`w:${t.ref}`];
  if (t.topic) keys.push(`w:${t.topic.ref}`);
  // A route holds its matter as a title.
  const routed = t.route?.matterKey ? matterKey(t.route.matterKey) : "";
  for (const m of [t.matter?.key, t.topic?.key, routed]) if (m) keys.push(`m:${m}`);
  for (const id of [t.threadId, t.route?.threadId, ...(t.matter?.prev ?? [])])
    if (id) keys.push(`t:${id}`);
  return new Set(keys);
}

/** Two works share a topic when their stored references meet; topics are never merged. */
export function sameTopic(a: Task, b: Task): boolean {
  const mine = topicKeys(a);
  return [...topicKeys(b)].some((k) => mine.has(k));
}

/** The work this turn's message replied to, while its record is there. */
export function repliedTask(rt: Pick<Runtime, "store">, slug: string): Task | null {
  const ref = turnReplyTargets(rt, slug).refs[0];
  return (ref && rt.store.task(slug, ref)) || null;
}

/** A BB thread id the user wrote into this turn's message: exact, never a tapped label. */
function namesThread(rt: Pick<Runtime, "store">, slug: string, id: string): boolean {
  const turn = rt.store.require(slug).agent.frontDesk.turnEntryId;
  const e = turn ? rt.store.entry(slug, turn) : undefined;
  if (e?.kind !== "user" || e.sender.kind !== "user") return false;
  return runOf(rt, slug, e).some((u) => !u.choice && u.text.split(/[^A-Za-z0-9_-]+/).includes(id));
}

/**
 * AGT-441, AGT-600: the plugin, not the model, keeps the user's reply with the work
 * they replied to. Another work it knows (closed ones and earlier threads count) is
 * refused, also when the answered work has no matter. What it cannot tell passes: a
 * thread it does not know, a new matter when the answered work has none.
 */
export function replyTargetRefusal(
  rt: Pick<Runtime, "store">,
  slug: string,
  target: ReplyTarget,
): string | null {
  const answered = repliedTask(rt, slug);
  if (!answered) return null;
  const { tasks, routes } = rt.store.require(slug);
  const mine = topicKeys(answered);
  const key = "matterKey" in target ? target.matterKey : null;
  const wanted =
    "ref" in target
      ? `w:${target.ref}`
      : "threadId" in target
        ? `t:${target.threadId}`
        : `m:${target.matterKey}`;
  if (mine.has(wanted)) return null;
  // A name taught to one of its threads is its own too.
  if (
    key !== null &&
    routes.routes.some(
      (r) => mine.has(`t:${r.threadId}`) && r.keys.some((k) => matterKey(k) === key),
    )
  )
    return null;
  const known = tasks.tasks.filter((t) =>
    "ref" in target ? t.ref === target.ref : topicKeys(t).has(wanted),
  );
  if (known.some((t) => sameTopic(answered, t))) return null;
  if (
    known.some((t) =>
      [...topicKeys(t)].some((k) => k.startsWith("t:") && namesThread(rt, slug, k.slice(2))),
    )
  )
    return null;
  const wrong = known.at(-1);
  if (wrong) return refusalText(answered, wrong, null);
  const hasMatter = [...mine].some((k) => k.startsWith("m:"));
  return key !== null && hasMatter ? refusalText(answered, null, key) : null;
}

/**
 * AGT-600: the previous message goes along only when the user marked it, when it
 * belongs to no work, or when it belongs to the target's topic. Otherwise one line
 * says whose it is. `target` null: new work with no topic.
 */
export function shownFor<
  C extends { shown?: ShownReply | undefined; leftOut?: ShownReply["work"] | undefined },
>(ctx: C, tasks: readonly Task[], target: Task | null): C {
  const work = ctx.shown?.work;
  if (!work || ctx.shown?.marked) return ctx;
  const owner = tasks.find((t) => t.ref === work.ref);
  if (target && (topicKeys(target).has(`w:${work.ref}`) || (owner && sameTopic(target, owner))))
    return ctx;
  const { shown: _, ...rest } = ctx;
  return { ...rest, leftOut: work } as C;
}

function refusalText(answered: Task, wrong: Task | null, newMatter: string | null): string {
  const name = (t: Task) => `«${t.title}»${t.matter ? ` (${t.matter.title})` : ""}`;
  const to = wrong ? name(wrong) : `a new matter «${newMatter}»`;
  const works = JSON.stringify([wrong?.ref ?? null, answered.ref]);
  return `Refused: the user replied to ${name(answered)}, and this goes to ${to}. Send it to the work they replied to (${answered.ref}), or leave out \`matter\` in agents_task_start to begin new work inside its topic. If their message is really about the other one, ask them with agents_choice and works: ${works}; their tap decides.`;
}
