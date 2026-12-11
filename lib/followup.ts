// Follow-up guard: a new task that repeats the matter of recent work goes to that
// work with agents_task_tell instead. Pure functions, no I/O.

import { isOpenMatter } from "./matters.ts";
import type { Task } from "./types.ts";
import { withoutBackground } from "./workBrief.ts";

/** Finished unnamed work shown to the front desk, by count (B-168: no time window). */
export const RECENT_MAX = 6;

/** The brief the front desk wrote, without the plugin's footer. */
export function ownBrief(brief: string): string {
  // Old saved tasks may lack a brief.
  if (typeof brief !== "string") return "";
  // AGT-511: the agent background that leads a new worker's brief is not the work.
  brief = withoutBackground(brief);
  const cut = brief.indexOf("\n\n---\n");
  return cut >= 0 ? brief.slice(0, cut) : brief;
}

/** Words of briefs and paths that name no matter. */
const STOP = new Set([
  "goal",
  "context",
  "setup",
  "answer",
  "result",
  "claude",
  "claude.md",
  "agents.md",
  "readme",
  "skill.md",
  "users",
  "home",
  "library",
  "librar",
  "mobile",
  "docume",
  "documents",
  "desktop",
  "downloads",
  "code",
  "inbox",
  "input",
  "output",
  "russian",
  "english",
  "spanish",
  "opus",
  "sonnet",
  "fable",
  "neon",
  "codex",
  "json",
  "html",
  "pdf",
  "url",
  "api",
  "mcp",
  "bun",
  "git",
  "the",
  "and",
  "for",
  "with",
  "from",
]);

/** Title words too general to tie two pieces of work together. */
const TITLE_STOP = new Set([
  "агент",
  "агенто",
  "задач",
  "работ",
  "провер",
  "перепр",
  "сделат",
  "новый",
  "новая",
  "что",
  "как",
  "для",
  "это",
  "все",
  "всё",
  "или",
  "при",
  "без",
  "сегод",
  "check",
  "agent",
  "the",
  "and",
  "for",
  "with",
  "new",
  "fix",
]);

const EDGE = /^[^\p{L}\p{N}@#]+|[^\p{L}\p{N}]+$/gu;
const SENTENCE_END = /[.!?:\n(«"'*#>\-–—]$/;

function norm(w: string): string | null {
  const t = w
    .replace(EDGE, "")
    .replace(/\.(md|pdf|zip|json|ts|tsx|txt|png|jpe?g)$/i, "")
    .toLowerCase();
  if (t.length < 3) return null;
  // Russian and Spanish endings: a stem, so «Олегу» and «Олега» meet.
  const stem = /^\p{L}+$/u.test(t) && t.length > 6 ? t.slice(0, 6) : t;
  return STOP.has(t) || STOP.has(stem) ? null : stem;
}

/**
 * Distinctive tokens of a text: @handles, acronyms, names (a capital letter
 * inside a sentence), tokens with digits or underscores, and the last two
 * segments of a path.
 */
export function anchors(text: string): Set<string> {
  return new Set(taggedAnchors(text).keys());
}

/**
 * Anchors that name one matter rather than its kind: @handles, names, folder
 * and file names, tokens with underscores. Form numbers, acronyms and dates
 * («A-1», «ID») are shared by every client of the same kind of work.
 */
export function strongAnchors(text: string): Set<string> {
  const out = new Set<string>();
  for (const [a, strong] of taggedAnchors(text)) if (strong) out.add(a);
  return out;
}

/** True after a line start or a sentence end: a capital there is not a name. */
function sentenceStart(text: string, index: number): boolean {
  const head = text.slice(0, index).replace(/[ \t]+$/, "");
  return head === "" || head.endsWith("\n") || SENTENCE_END.test(head);
}

function taggedAnchors(text: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const add = (w: string, strong: boolean) => {
    const t = norm(w);
    if (!t) return;
    if (strong && /^\d{4}-\d{2}-\d{2}$/.test(t)) strong = false;
    out.set(t, (out.get(t) ?? false) || strong);
  };
  for (const m of text.matchAll(/\S+/g)) {
    const raw = m[0];
    if (raw.includes("/")) {
      const segs = raw.split("/").filter((x) => /[\p{L}\p{N}]/u.test(x));
      for (const seg of segs.slice(-2)) add(seg, true);
      continue;
    }
    const w = raw.replace(EDGE, "");
    if (!w) continue;
    if (w.startsWith("@") || w.startsWith("#")) add(w, true);
    else if (w.includes("_")) add(w, true);
    else if (/\d/.test(w) && (/\p{L}/u.test(w) || w.replace(/\D/g, "").length >= 4)) add(w, false);
    else if (/^\p{Lu}[\p{Lu}\d]{2,}$/u.test(w)) add(w, false);
    else if (/^\p{Lu}\p{Ll}/u.test(w) && !sentenceStart(text, m.index ?? 0)) add(w, true);
  }
  return out;
}

/** @handles in a text: two different people mean two different matters. */
function handles(text: string): Set<string> {
  return new Set([...anchors(text)].filter((a) => a.startsWith("@")));
}

/** Words of a title, stemmed. */
export function titleStems(title: string): Set<string> {
  const out = new Set<string>();
  for (const m of title.toLowerCase().matchAll(/[\p{L}\p{N}@]+/gu)) {
    const w = m[0];
    if (w.length < 3) continue;
    const stem = w.length > 5 ? w.slice(0, 5) : w;
    if (TITLE_STOP.has(w) || TITLE_STOP.has(stem) || TITLE_STOP.has(w.slice(0, 6))) continue;
    out.add(stem);
  }
  return out;
}

/** Older than this, work tells what the agent's topic is rather than the matter at hand. */
const TOPIC_AGE_MS = 3 * 60 * 60_000;

/**
 * Tokens and title words found in at least 40% of the agent's older work: its
 * topic (a repo, a service it always uses), not a matter. Older work only, so
 * a run of follow-ups on one client does not hide that client.
 */
export function topicWords(tasks: readonly Task[], now: number): Set<string> {
  const old = tasks
    .filter((t) => plainWork(t) && now - Date.parse(t.createdAt) > TOPIC_AGE_MS)
    .slice(-60);
  const out = new Set<string>();
  if (old.length < 3) return out;
  const df = new Map<string, number>();
  for (const t of old) {
    const words = new Set([...anchors(`${t.title}\n${ownBrief(t.brief)}`), ...titleStems(t.title)]);
    for (const w of words) df.set(w, (df.get(w) ?? 0) + 1);
  }
  for (const [w, n] of df) if (n / old.length >= 0.4) out.add(w);
  return out;
}

/** A worker of the front desk's own, not a routed message, routine run or agent exchange. */
export function plainWork(t: Task): boolean {
  return !t.route && !t.routine && !t.exchange;
}

export interface FollowupArgs {
  title: string;
  brief: string;
  kind: string;
  where: { mode: string; projectId?: string; path?: string };
  computer?: boolean | undefined;
}

export interface FollowupMatch {
  task: Task;
  shared: string[];
  /** The state of open work, or how long ago it finished. */
  when: string;
}

function lastActivity(t: Task): number {
  const at = Date.parse(t.finishedAt ?? t.startedAt ?? t.createdAt);
  return Number.isFinite(at) ? at : 0;
}

const OPEN = new Set(["queued", "running", "needs_you", "review"]);
const TELLABLE = new Set([...OPEN, "done", "failed", "stopped"]);

/**
 * Work a follow-up can go to (B-168): open work of the front desk's own, or an
 * open matter whatever its age. Finished unnamed work is not a place to return to.
 */
export function followsUp(t: Task): boolean {
  if (!TELLABLE.has(t.state)) return false;
  if (t.route || t.routine) return false;
  if (isOpenMatter(t)) return true;
  return plainWork(t) && OPEN.has(t.state);
}

/**
 * The recent work that a new task most likely continues, or null.
 * `turn` is the chat entry of the current front-desk turn: work started in the
 * same turn is a split of one message (seed rule 3), never a duplicate.
 * A match needs a title word in common and two distinctive tokens (a handle,
 * a name, a folder, an id) shared by the two briefs.
 */
export function findFollowupTarget(
  tasks: readonly Task[],
  args: FollowupArgs,
  turn: string | null,
  now: number,
  /** The user's name: every brief names them, so it ties nothing together. */
  ownerName = "",
): FollowupMatch | null {
  if (args.kind === "judge" || args.kind === "image") return null;
  const topic = topicWords(tasks, now);
  for (const w of ownerName.split(/\s+/)) {
    const n = w.length >= 3 ? w.toLowerCase() : "";
    // The name and its case forms (Ivan, Ivan's; Иван, Ивана, Ивану).
    if (n)
      for (const k of [n, `${n}'s`, `${n}а`, `${n}у`, `${n}a`]) {
        topic.add(k);
        topic.add(k.slice(0, 6));
      }
  }
  const myText = `${args.title}\n${ownBrief(args.brief)}`;
  const mine = anchors(myText);
  const myStrong = strongAnchors(myText);
  const myHandles = handles(myText);
  const myStems = titleStems(args.title);
  for (const a of anchors(args.title)) myStems.add(a);
  for (const w of topic) {
    mine.delete(w);
    myStems.delete(w);
  }
  let best: FollowupMatch | null = null;
  let bestScore = 0;
  for (const t of tasks) {
    if (!followsUp(t)) continue;
    if (t.kind === "judge" || t.kind === "image") continue;
    if (turn && t.turn === turn) continue;
    // A worker without a thread is still starting: a follow-up could be lost.
    if (!t.threadId && t.state !== "queued") continue;
    // Another place or browser: a follow-up there could not do the new work.
    if (Boolean(args.computer) !== Boolean(t.computer)) continue;
    if (args.where.mode === "edit" || t.where.mode === "edit") {
      if (args.where.mode !== t.where.mode) continue;
      if (args.where.projectId !== (t.where as { projectId?: string }).projectId) continue;
    }
    if (args.where.mode === "write" || t.where.mode === "write") {
      if (args.where.mode !== t.where.mode) continue;
      if (args.where.path !== (t.where as { path?: string }).path) continue;
    }
    const theirStems = titleStems(t.title);
    for (const a of anchors(t.title)) theirStems.add(a);
    const stems = [...myStems].filter((s) => theirStems.has(s));
    if (stems.length === 0) continue;
    // Kind of work decides the model through the routing table; a tell keeps the old one.
    if (args.kind !== t.kind) continue;
    const theirText = `${t.title}\n${ownBrief(t.brief)}\n${t.lastInstruction ?? ""}`;
    const theirs = anchors(theirText);
    const shared = [...mine].filter((a) => theirs.has(a));
    if (shared.length < 2) continue;
    // One shared name, handle or folder at least: the same kind of work for
    // another client shares only form names and acronyms.
    const theirStrong = strongAnchors(theirText);
    if (![...myStrong].some((a) => theirStrong.has(a) && !topic.has(a))) continue;
    const theirHandles = handles(theirText);
    if (myHandles.size && theirHandles.size && ![...myHandles].some((h) => theirHandles.has(h)))
      continue;
    const score = shared.length + 2 * stems.length;
    if (score > bestScore) {
      bestScore = score;
      best = {
        task: t,
        shared: shared.slice(0, 5),
        when: OPEN.has(t.state)
          ? t.state
          : `last used ${(t.matter?.lastUseAt ?? new Date(lastActivity(t)).toISOString()).slice(0, 10)}`,
      };
    }
  }
  return best;
}

export function followupRefusal(m: FollowupMatch): string {
  if (m.task.matter && !OPEN.has(m.task.state))
    return `Not started yet: this looks like matter «${m.task.matter.title}» (${m.task.matter.key}; ${m.when}; both name ${m.shared.join(", ")}). Pass matter: "${m.task.matter.key}" to go on in its own thread, or separate: true if it is other work.`;
  return [
    `Not started yet: is this a follow-up to «${m.task.title}» (ref ${m.task.ref}, ${m.when}; both name ${m.shared.join(", ")})?`,
    `If it is the same matter, pass it on with agents_task_tell { ref: "${m.task.ref}", message }: that worker keeps its context and continues, also after it finished.`,
    "If it is another client or matter, or needs what a follow-up cannot carry (files, sources, another model, a wake), call agents_task_start again with separate: true.",
  ].join(" ");
}
