// The product board: a project's backlog file and its agents' live work as
// Kanban columns, built to act on: what waits on the user says who asks, what
// and why, and takes the answer; every card opens its worker thread or the
// owning agent's chat. Boards are configured per project (lib/boardConfig.ts).
// Read at call time, so the board is always current.
//
// Backlog entries are `### B-NNN title` blocks with `Key: value` fields
// (separated by ` · ` or on their own bullet). Read: Priority, Status, Date,
// Owner (who picks it up), Thread (its worker thread), and for a decision the
// user owns: Waiting (the agent that waits), Ask, Why you, Options (`a / b`).

import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Task } from "./types.ts";

export type BoardColumn = "waiting" | "progress" | "next" | "backlog" | "done";
export const COLUMNS: readonly BoardColumn[] = ["waiting", "progress", "next", "backlog", "done"];

export type WorkerState = "running" | "stuck" | "waiting" | "idle" | "done";

export interface BoardWorker {
  agent: string;
  slug: string | null;
  ref: string | null;
  threadId: string | null;
  title: string;
  state: WorkerState;
  /** Last activity (ISO). */
  lastAt: string | null;
}

export interface BoardAsk {
  /** The agent that waits. */
  who: string;
  whoSlug: string | null;
  threadId: string | null;
  /** What kind of wait: a question, an approval, a result to check, a decision. */
  why: string;
  question: string;
  whyYou: string;
  /** Quick answers; empty: only the reply box. */
  options: string[];
  /** Where the answer goes: the worker's thread or the agent's chat; none: answer in the thread. */
  target: "thread" | "chat" | "none";
}

export interface BoardCard {
  /** Unique on the board (a backlog id can repeat). */
  key: string;
  /** B-0xx, S-0xx or a task ref. */
  id: string;
  title: string;
  priority: string | null;
  owner: string | null;
  column: BoardColumn;
  source: "backlog" | "shipped" | "task";
  status: string;
  badge: string | null;
  at: string | null;
  /** What a click opens: the worker thread, else the owning agent's chat. */
  openThread: string | null;
  openAgent: string | null;
  workers: BoardWorker[];
  ask: BoardAsk | null;
  /** Next: who picks it up and in what order (1 = first). */
  pick: { agent: string; order: number } | null;
}

export interface BoardRoles {
  /** Decides plugin work and refills Next. */
  lead: string | null;
  /** Builds what is in Next. */
  builder: string | null;
  /** Checks UI results before release. */
  designer: string | null;
}

export interface LoopSide {
  agent: string;
  slug: string;
  now: { title: string; threadId: string | null; since: string | null } | null;
  last: { title: string; threadId: string | null; at: string | null } | null;
}

export interface BoardLoop {
  builder: LoopSide | null;
  designer: LoopSide | null;
  lead: LoopSide | null;
  next: number;
}

export interface BoardView {
  boards: { id: string; name: string }[];
  board: { id: string; name: string; backlogPath: string | null } & BoardRoles;
  backlog: boolean;
  backlogAt: string | null;
  loop: BoardLoop;
  cards: BoardCard[];
  readAt: string;
}

export interface AgentTasks {
  slug: string;
  name: string;
  tasks: readonly Task[];
}

export interface ThreadInfo {
  status: string;
  updatedAt: number;
  pending: boolean;
}

const TITLE_MAX = 160;
const TEXT_MAX = 1200;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const plain = (s: string) => s.replace(/`/g, "").replace(/\s+/g, " ").trim();
const THREAD_RE = /\bthr_[a-z0-9]{6,}\b/g;

interface Entry {
  id: string;
  title: string;
  body: string[];
  /** Line of the heading in the file. */
  line: number;
}

function entries(md: string, idRe: RegExp): Entry[] {
  const out: Entry[] = [];
  let cur: Entry | null = null;
  md.split("\n").forEach((line, i) => {
    if (line.startsWith("#")) {
      cur = null;
      const m = /^###\s+(\S+)\s+(.*)$/.exec(line);
      if (m?.[1] && idRe.test(m[1])) {
        cur = { id: m[1], title: m[2] ?? "", body: [], line: i };
        out.push(cur);
      }
      return;
    }
    (cur as Entry | null)?.body.push(line);
  });
  return out;
}

/** The value of `Key:` up to the next ` · ` on any body line. */
export function field(body: string[], key: string): string | null {
  const re = new RegExp(`(?:^|·)\\s*-?\\s*${key}:\\s*([^·]*)`, "i");
  for (const line of body) {
    const m = re.exec(line);
    if (m?.[1]?.trim()) return m[1].trim();
  }
  return null;
}

// Waiting on a person, named in the file: «waiting for Ana», «needs Ana's list».
// BB and its maintainers are not that person.
const PERSON = /\b(waiting (for|on)|waits on|needs) (?!BB\b)[A-Z][a-z]+\b/;
const DONE = /^(obsolete|merged|released|fixed|decided|done|shipped|landed|finished)\b/i;
const PROGRESS = /^(in progress|building|built\b)/i;

/** Where a backlog status puts its card. Order matters: the person first. */
export function columnOf(
  status: string,
  priority: string | null,
): { column: BoardColumn; badge: string | null } {
  const s = status.trim();
  if (PERSON.test(s)) return { column: "waiting", badge: null };
  if (DONE.test(s) && !/\bopen\b/i.test(s)) return { column: "done", badge: null };
  if (PROGRESS.test(s)) return { column: "progress", badge: null };
  const top = priority === "P0" || priority === "P1";
  if (/^blocked\b/i.test(s)) return { column: "backlog", badge: "blocked" };
  if (/^waiting for bb\b|needs bb\b/i.test(s)) return { column: "backlog", badge: "waits on BB" };
  if (/^waiting for\b/i.test(s)) return { column: top ? "next" : "backlog", badge: "waiting" };
  if (/^not landed\b|parked/i.test(s)) return { column: "backlog", badge: "parked" };
  return { column: top ? "next" : "backlog", badge: null };
}

export function priorityOf(body: string[], section: string | null): string | null {
  const p = field(body, "Priority");
  const m = p ? /\bP[0-3]\b/.exec(p) : null;
  return m ? m[0] : section;
}

/** An agent by name or slug, case-insensitive. */
export function findAgent(
  agents: readonly { slug: string; name: string }[],
  text: string | null,
): { slug: string; name: string } | null {
  if (!text) return null;
  const t = text.trim().toLowerCase();
  return agents.find((a) => a.name.toLowerCase() === t || a.slug === t) ?? null;
}

/**
 * Who works on an entry, from its status only (the body names reporters too):
 * an agent whose task runs in a thread the status names, or «<agent> task».
 */
export function ownerOf(
  status: string,
  owners: Map<string, string>,
  names: readonly string[] = [],
): string | null {
  for (const m of status.matchAll(THREAD_RE)) {
    const who = owners.get(m[0]);
    if (who) return who;
  }
  for (const name of names) if (status.includes(`${name} task`)) return name;
  return null;
}

const STALE_MS = 2 * 3_600_000;
const TASK_STALE_MS = 15 * 60_000;
const OPEN = ["queued", "starting", "running", "needs_you", "review"];

function iso(ms: number | null | undefined): string | null {
  return ms ? new Date(ms).toISOString() : null;
}

/** A task's worker, with its thread's live state. */
export function taskWorker(
  a: { slug: string; name: string },
  t: Task,
  threads: Map<string, ThreadInfo>,
  now: number,
): BoardWorker {
  const info = t.threadId ? threads.get(t.threadId) : undefined;
  const lastAt = iso(info?.updatedAt) ?? t.finishedAt ?? t.startedAt ?? t.createdAt;
  let state: WorkerState;
  if (t.state === "needs_you" || t.state === "review" || (info?.pending && OPEN.includes(t.state)))
    state = "waiting";
  else if (["queued", "starting", "running"].includes(t.state)) {
    const quiet = now - Date.parse(lastAt ?? t.createdAt) > TASK_STALE_MS;
    state =
      info?.status === "error" || (info && info.status !== "active" && quiet) ? "stuck" : "running";
    if (t.state === "queued" && !t.threadId) state = "running";
  } else state = "done";
  return {
    agent: a.name,
    slug: a.slug,
    ref: t.ref,
    threadId: t.route ? null : t.threadId,
    title: clip(plain(t.title), TITLE_MAX),
    state,
    lastAt,
  };
}

/** A thread named by a backlog entry, with no task of ours behind it. */
function threadWorker(
  threadId: string,
  agent: string,
  threads: Map<string, ThreadInfo>,
  now: number,
): BoardWorker {
  const info = threads.get(threadId);
  let state: WorkerState = "idle";
  if (info?.pending) state = "waiting";
  else if (info?.status === "active") state = "running";
  else if (info?.status === "error" || (info && now - info.updatedAt > STALE_MS)) state = "stuck";
  return { agent, slug: null, ref: null, threadId, title: "", state, lastAt: iso(info?.updatedAt) };
}

export interface BuildInput {
  board: { id: string; name: string; backlogPath: string | null } & BoardRoles;
  boards: { id: string; name: string }[];
  backlogMd: string | null;
  doneMd: string | null;
  backlogAt: string | null;
  /** Agents of this board with their tasks; `all` are every live agent (for names). */
  agents: readonly AgentTasks[];
  all: readonly { slug: string; name: string }[];
  threads: Map<string, ThreadInfo>;
  now?: Date;
}

const RECENT_MS = 12 * 3_600_000;
const FINISHED_MAX = 20;
const SHIPPED_MAX = 12;
const ORDER: Record<string, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };

function waitWhy(t: Task): {
  why: string;
  whyYou: string;
  options: string[];
  target: BoardAsk["target"];
} {
  const n = t.needsYou;
  const stopped = "The worker stopped and asked you; it cannot go on without the answer.";
  if (t.state === "review")
    return {
      why: "Result to check",
      whyYou:
        "The work ended without saying whether it is done; only you can accept it or send it back.",
      options: [],
      target: "thread",
    };
  if (n?.type === "approval")
    return {
      why: "Approval",
      whyYou: "The worker wants to run something it has no standing approval for.",
      options: [],
      target: n.interactionId ? "none" : "thread",
    };
  if (n?.type === "native-question")
    return { why: "Question", whyYou: stopped, options: [], target: "none" };
  const q = plain(n?.text ?? "");
  return {
    why: "Question",
    whyYou: stopped,
    options: /\?\s*$/.test(q) ? ["Да", "Нет"] : [],
    target: "thread",
  };
}

/** Every thread id the board may show: entries not done, and open tasks. */
export function threadIdsFor(backlogMd: string | null, agents: readonly AgentTasks[]): string[] {
  const ids = new Set<string>();
  if (backlogMd)
    for (const e of entries(backlogMd, /^B-\d+$/)) {
      const status = field(e.body, "Status") ?? "";
      if (DONE.test(status.trim())) continue;
      for (const m of `${status} ${field(e.body, "Thread") ?? ""}`.matchAll(THREAD_RE))
        ids.add(m[0]);
    }
  for (const a of agents)
    for (const t of a.tasks) if (t.threadId && OPEN.includes(t.state)) ids.add(t.threadId);
  return [...ids].slice(0, 200);
}

export function buildBoard(input: BuildInput): BoardView {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const { board, agents, threads } = input;
  const names = input.all.map((a) => a.name);
  const byThread = new Map<string, { a: AgentTasks; t: Task }>();
  const owners = new Map<string, string>();
  for (const a of agents)
    for (const t of a.tasks)
      if (t.threadId) {
        byThread.set(t.threadId, { a, t });
        owners.set(t.threadId, a.name);
      }
  const leadAgent = findAgent(input.all, board.lead);
  const builderAgent = findAgent(input.all, board.builder);
  const cards: BoardCard[] = [];

  // ----- backlog ----------------------------------------------------------
  if (input.backlogMd) {
    const sectionAt: (string | null)[] = [];
    let section: string | null = null;
    for (const line of input.backlogMd.split("\n")) {
      const m = /^##\s+(P[0-3])\b/.exec(line);
      if (m?.[1]) section = m[1];
      else if (/^##\s/.test(line)) section = null;
      sectionAt.push(section);
    }
    entries(input.backlogMd, /^B-\d+$/).forEach((e, index) => {
      const priority = priorityOf(e.body, sectionAt[e.line] ?? null);
      const status = plain(field(e.body, "Status") ?? "open");
      let { column, badge } = columnOf(status, priority);
      const answered = e.body.some((l) => /^-\s*Answer \(Board/.test(l));
      if (answered && column === "waiting") {
        column = "next";
        badge = "answered";
      }
      const ownerName = field(e.body, "Owner") ?? ownerOf(status, owners, names);
      const owner = findAgent(input.all, ownerName);
      // Workers: open tasks whose title names the id, and the threads the entry names.
      const idRe = new RegExp(`\\b${e.id}\\b`);
      const workers: BoardWorker[] = [];
      const seen = new Set<string>();
      for (const a of agents)
        for (const t of a.tasks) {
          if (!idRe.test(t.title) || !OPEN.includes(t.state)) continue;
          workers.push(taskWorker(a, t, threads, nowMs));
          if (t.threadId) seen.add(t.threadId);
        }
      const named = [
        ...(field(e.body, "Thread")?.match(THREAD_RE) ?? []),
        ...(status.match(THREAD_RE) ?? []),
      ];
      if (column !== "done")
        for (const id of named) {
          if (seen.has(id)) continue;
          seen.add(id);
          const task = byThread.get(id);
          workers.push(
            task
              ? taskWorker(task.a, task.t, threads, nowMs)
              : threadWorker(id, owner?.name ?? ownerName ?? "worker", threads, nowMs),
          );
        }
      const live = workers.filter((w) => w.state !== "done");
      if (column === "progress" && live.length === 0) badge = "no worker";
      else if (column === "progress" && live.every((w) => w.state === "stuck")) badge = "stuck";
      let ask: BoardAsk | null = null;
      if (column === "waiting") {
        const who = findAgent(input.all, field(e.body, "Waiting")) ?? owner ?? leadAgent;
        const threadId = named[0] ?? null;
        const open = threadId ? byThread.get(threadId) : undefined;
        const liveTask = !!open && OPEN.includes(open.t.state);
        ask = {
          who: who?.name ?? "—",
          whoSlug: who?.slug ?? null,
          threadId,
          why: "Decision",
          question: clip(plain(field(e.body, "Ask") ?? status), TEXT_MAX),
          whyYou: clip(plain(field(e.body, "Why you") ?? ""), TEXT_MAX),
          options: (field(e.body, "Options") ?? "")
            .split("/")
            .map((o) => plain(o))
            .filter(Boolean)
            .slice(0, 4),
          target: liveTask ? "thread" : who ? "chat" : "none",
        };
      }
      const firstThread = live[0]?.threadId ?? named[0] ?? null;
      cards.push({
        key: `${e.id}#${index}`,
        id: e.id,
        title: clip(plain(e.title), TITLE_MAX),
        priority,
        owner: owner?.name ?? ownerName,
        column,
        source: "backlog",
        status: clip(status, TEXT_MAX),
        badge,
        at: field(e.body, "Date")?.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? null,
        openThread: column === "done" ? null : firstThread,
        openAgent: owner?.slug ?? leadAgent?.slug ?? null,
        workers: column === "done" ? [] : workers,
        ask,
        pick: null,
      });
    });
  }

  // ----- shipped ----------------------------------------------------------
  if (input.doneMd) {
    const since = new Date(nowMs - 2 * 86_400_000).toISOString().slice(0, 10);
    let n = 0;
    for (const e of entries(input.doneMd, /^S-\d+$/)) {
      const text = e.body.join(" ");
      const date = text.match(/Date:\s*(\d{4}-\d{2}-\d{2})/)?.[1] ?? null;
      if (!date || date < since || n >= SHIPPED_MAX) continue;
      n++;
      const tag = text.match(/tags?\s+`?(v\d+\.\d+\.\d+)/)?.[1];
      const thread = field(e.body, "Thread")?.match(THREAD_RE)?.[0] ?? null;
      cards.push({
        key: `${e.id}#done`,
        id: e.id,
        title: clip(plain(e.title), TITLE_MAX),
        priority: null,
        owner: builderAgent?.name ?? null,
        column: "done",
        source: "shipped",
        status: tag ? `shipped · ${tag}` : "shipped",
        badge: null,
        at: date,
        openThread: thread,
        openAgent: builderAgent?.slug ?? null,
        workers: [],
        ask: null,
        pick: null,
      });
    }
  }

  // ----- live tasks ---------------------------------------------------------
  const finished: BoardCard[] = [];
  for (const a of agents)
    for (const t of a.tasks) {
      if (t.purpose === "avatar") continue;
      const worker = taskWorker(a, t, threads, nowMs);
      const base = {
        key: `${a.slug}:${t.ref}`,
        id: t.ref,
        title: clip(plain(t.title), TITLE_MAX),
        priority: null,
        owner: a.name,
        source: "task" as const,
        badge: worker.state === "stuck" ? "stuck" : null,
        openThread: t.route ? t.route.threadId : t.threadId,
        openAgent: a.slug,
        workers: [worker],
        pick: null,
      };
      const waiting = (t.state === "needs_you" && !t.needsYou?.dismissedAt) || t.state === "review";
      if (waiting) {
        const w = waitWhy(t);
        cards.push({
          ...base,
          column: "waiting",
          status: t.state,
          at: t.needsYou?.since ?? t.finishedAt ?? t.startedAt ?? t.createdAt,
          ask: {
            who: a.name,
            whoSlug: a.slug,
            threadId: t.route ? null : t.threadId,
            why: w.why,
            // Markdown, line breaks kept: the page renders it.
            question: clip(
              (t.state === "review"
                ? (t.result?.text ?? t.title)
                : (t.needsYou?.text ?? "")
              ).trim(),
              TEXT_MAX,
            ),
            whyYou: w.whyYou,
            options: w.options,
            target: t.route || !t.threadId ? "none" : w.target,
          },
        });
      } else if (["queued", "starting", "running", "needs_you"].includes(t.state)) {
        cards.push({
          ...base,
          column: "progress",
          status: worker.state,
          at: worker.lastAt,
          ask: null,
        });
      } else if (t.finishedAt && nowMs - Date.parse(t.finishedAt) < RECENT_MS) {
        finished.push({ ...base, column: "done", status: t.state, at: t.finishedAt, ask: null });
      }
    }
  finished.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
  cards.push(...finished.slice(0, FINISHED_MAX));

  // ----- order --------------------------------------------------------------
  const col = (c: BoardCard) => COLUMNS.indexOf(c.column);
  const rank = (c: BoardCard) => ORDER[c.priority ?? ""] ?? 9;
  const pos = new Map(cards.map((c, i) => [c.key, i]));
  cards.sort((a, b) => {
    if (a.column !== b.column) return col(a) - col(b);
    if (a.column === "next" || a.column === "backlog")
      // Priority, then the file's own order (the lead's order).
      return rank(a) - rank(b) || (pos.get(a.key) ?? 0) - (pos.get(b.key) ?? 0);
    return rank(a) - rank(b) || (b.at ?? "").localeCompare(a.at ?? "");
  });
  let order = 0;
  for (const c of cards)
    if (c.column === "next")
      c.pick = { agent: c.owner ?? builderAgent?.name ?? "—", order: ++order };

  return {
    boards: input.boards,
    board,
    backlog: input.backlogMd !== null,
    backlogAt: input.backlogAt,
    loop: {
      builder: loopSide(input.all, agents, board.builder, threads, nowMs),
      designer: loopSide(input.all, agents, board.designer, threads, nowMs),
      lead: loopSide(input.all, agents, board.lead, threads, nowMs),
      next: order,
    },
    cards,
    readAt: now.toISOString(),
  };
}

/** What a role's agent is on now, and what it delivered last. */
function loopSide(
  all: readonly { slug: string; name: string }[],
  agents: readonly AgentTasks[],
  role: string | null,
  threads: Map<string, ThreadInfo>,
  now: number,
): LoopSide | null {
  const who = findAgent(all, role);
  if (!who) return null;
  const tasks = agents.find((a) => a.slug === who.slug)?.tasks ?? [];
  const open = tasks
    .filter((t) => OPEN.includes(t.state))
    .sort((a, b) => (b.startedAt ?? b.createdAt).localeCompare(a.startedAt ?? a.createdAt))[0];
  const last = tasks
    .filter((t) => (t.state === "done" || t.state === "closed") && t.finishedAt)
    .sort((a, b) => (b.finishedAt ?? "").localeCompare(a.finishedAt ?? ""))[0];
  return {
    agent: who.name,
    slug: who.slug,
    now: open
      ? {
          title: clip(plain(open.title), TITLE_MAX),
          threadId: open.route ? null : open.threadId,
          since: taskWorker(who, open, threads, now).lastAt,
        }
      : null,
    last: last
      ? {
          title: clip(plain(last.title), TITLE_MAX),
          threadId: last.route ? null : last.threadId,
          at: last.finishedAt,
        }
      : null,
  };
}

/**
 * The `.dev/` folder of the main checkout: beside the source, or, in a git
 * worktree, beside the repository the worktree belongs to.
 */
export function devDir(sourceDir: string | null): string | null {
  if (!sourceDir) return null;
  const own = join(sourceDir, ".dev");
  if (existsSync(join(own, "backlog.md"))) return own;
  const git = join(sourceDir, ".git");
  try {
    if (!statSync(git).isFile()) return null;
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(git, "utf8"));
    if (!m?.[1]) return null;
    const gitdir = isAbsolute(m[1]) ? m[1] : resolve(sourceDir, m[1]);
    const repo = dirname(dirname(dirname(gitdir)));
    const main = join(repo, ".dev");
    return existsSync(join(main, "backlog.md")) ? main : null;
  } catch {
    return null;
  }
}

/** Reads a backlog file and the done.md beside it. Missing files read as null. */
export function readBacklog(path: string | null): {
  backlogMd: string | null;
  doneMd: string | null;
  backlogAt: string | null;
} {
  if (!path) return { backlogMd: null, doneMd: null, backlogAt: null };
  const read = (p: string) => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return null;
    }
  };
  const backlogMd = read(path);
  let backlogAt: string | null = null;
  try {
    backlogAt = statSync(path).mtime.toISOString();
  } catch {}
  return { backlogMd, doneMd: read(join(dirname(path), "done.md")), backlogAt };
}

/**
 * Adds an «Answer (Board, time): text» line under the entry `id` (its
 * `index`-th B- entry). Returns the new file text, or null when the entry
 * moved or vanished.
 */
export function withAnswer(
  md: string,
  id: string,
  index: number,
  text: string,
  at: Date,
): string | null {
  const e = entries(md, /^B-\d+$/)[index];
  if (!e || e.id !== id) return null;
  const lines = md.split("\n");
  let end = e.line + 1 + e.body.length;
  while (end > e.line + 1 && (lines[end - 1] ?? "").trim() === "") end--;
  const stamp = at.toISOString().slice(0, 16).replace("T", " ");
  lines.splice(end, 0, `- Answer (Board, ${stamp} UTC): ${plain(text).replace(/·/g, "-")}`);
  return lines.join("\n");
}
