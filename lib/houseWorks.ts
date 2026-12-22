// AGT-611: the overview's one list of work across agents: what waits on the
// user, what failed or is overdue, what runs, and what was done in 24 hours.
//
// It follows the state of the work, never what was read: a question stays until
// it is answered, dismissed or its work moves on (the yellow marks of
// lib/waiting.ts drop a read one). One row per work: a question's card is the
// same row, and leads to the chat that shows it.
//
// Pure, and safe for the page's bundle: lib/ops.ts houseRead gathers the input.

import { clockLabel } from "./agentOrder.ts";
import { plainLine } from "./plainLine.ts";
import { scrub } from "./scrub.ts";
import type { Choice, PublicEntry, Task, TaskEntry } from "./types.ts";
import { STALL_COMPUTER_MS, STALL_MS } from "./watchdog.ts";

export interface WorkRow {
  /** agent, work and revision (or the card's id): the same row while it goes on. */
  key: string;
  /** The agent whose work it is. */
  slug: string;
  agent: string;
  /** Null for a question an agent asks on its own, with no work behind it. */
  ref: string | null;
  title: string;
  status: string;
  /** The time that belongs to the status. */
  by: { word: "until" | "due" | "since"; at: string } | null;
  /** What is asked, or why it failed: one line. */
  text: string | null;
  /** The last known progress. */
  at: string | null;
  /** The card and the agent whose chat shows it; without an entry the row opens the work. */
  chat: string;
  entryId: string | null;
  threadId: string | null;
  /** It runs in a thread of the user's own. */
  routed: boolean;
}

export interface HouseWorks {
  waits: WorkRow[];
  late: WorkRow[];
  running: WorkRow[];
  done: WorkRow[];
  /** Routine runs done in 24 h: counted, not listed. */
  routineRunsDone: number;
}

export interface HouseAgent {
  slug: string;
  name: string;
  archived: boolean;
  sandbox: boolean;
  tasks: readonly Task[];
  entries: readonly PublicEntry[];
  choices: readonly Choice[];
  slotsFull: boolean;
  /** Epoch ms of the newest event in a running work's thread; absent when not known. */
  activity: ReadonlyMap<string, number>;
}

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const FAILED_DAYS = 7;
/** The plugin acts on a deadline in a pass every 10 minutes: late only after that. */
const GRACE_MS = 10 * MINUTE;

/** The rule behind «Failed or overdue», as the page says it. */
export const LATE_RULE = `Failed in the last ${FAILED_DAYS} days and not closed, ${GRACE_MS / MINUTE} minutes past its own time, or no activity for ${STALL_MS / MINUTE} minutes (${STALL_COMPUTER_MS / MINUTE} in a browser).`;

const WAIT_CAUSE: Record<string, string> = {
  limit: "the model limit to reset",
  auth: "the provider sign-in",
  "case-step": "its steps to be confirmed",
};

type Placed = { section: "waits" | "late" | "running" | "done"; row: WorkRow; order: string };
type State = Pick<WorkRow, "status" | "by"> & { late?: boolean };

const iso = (ms: number) => new Date(ms).toISOString();
const line = (text: string | null | undefined) => plainLine(scrub(text ?? ""), 160) || null;

/** What queued work waits for. */
function queuedState(t: Task, slotsFull: boolean): State {
  const waits = (what: string): State => ({ status: `waits for ${what}`, by: null });
  if (t.route) {
    const title = scrub(t.route.title);
    return waits(
      t.route.held ? `our previous message in «${title}»` : `«${title}» to finish its turn`,
    );
  }
  if (t.after) {
    const title = scrub(t.after.title);
    return t.after.ended
      ? { ...waits(`«${title}», which ended without a result`), late: true }
      : waits(`«${title}»`);
  }
  return slotsFull ? waits("a free slot") : { status: "waits to start", by: null };
}

function runningState(t: Task, active: number | undefined, now: number, stepsMs: number): State {
  if (t.unread)
    return {
      status: "its thread cannot be read",
      by: { word: "since", at: t.unread.since },
      late: now - Date.parse(t.unread.since) > GRACE_MS,
    };
  const wait = t.recovery?.phase === "waiting" ? t.recovery : null;
  if (wait) {
    const status = `waits for ${WAIT_CAUSE[wait.cause] ?? "the provider to answer again"}`;
    const until =
      wait.cause === "case-step" && t.caseWait
        ? iso(Date.parse(t.caseWait.since) + stepsMs)
        : wait.until;
    if (!until) return { status, by: null };
    const late = now - Date.parse(until) > GRACE_MS;
    return { status, by: { word: late ? "due" : "until", at: until }, late };
  }
  if (active !== undefined && now - active >= (t.computer ? STALL_COMPUTER_MS : STALL_MS))
    return { status: "no activity", by: { word: "since", at: iso(active) }, late: true };
  return { status: t.state === "starting" ? "starting" : "working", by: null };
}

export function houseWorks(
  agents: readonly HouseAgent[],
  now: number,
  /** How long an approval and a run's own steps may wait (the runtime's limits). */
  limits: { approvalMs: number; stepsMs: number },
): HouseWorks {
  const live = agents.filter((a) => !a.archived && !a.sandbox);
  const placed: Placed[] = [];
  let routineRunsDone = 0;
  const later = (until: string | null | undefined) => !!until && Date.parse(until) > now;
  const since = (at: string | null | undefined, ms: number) => !!at && now - Date.parse(at) < ms;

  /** Puts a question among what waits on the user, or aside until the time they chose. */
  const ask = (
    row: Omit<WorkRow, "status" | "by">,
    putOff: string | null | undefined,
    by: WorkRow["by"],
  ) => {
    const off = later(putOff);
    placed.push({
      section: off ? "running" : "waits",
      order: row.at ?? "",
      row: {
        ...row,
        status: off ? "put off by you" : "waits on you",
        by: off && putOff ? { word: "until", at: putOff } : by,
      },
    });
  };

  // Open cards first: one that asks for a work belongs to that work's row.
  const cards = new Map<string, { chat: string; card: Choice }>();
  for (const a of live)
    for (const c of a.choices) {
      if (c.state !== "open") continue;
      const chat = c.shownIn ?? a.slug;
      if (c.from.kind === "desk") {
        ask(
          {
            key: `${a.slug}:${c.id}`,
            slug: a.slug,
            agent: a.name,
            ref: null,
            title: line(c.question) ?? "A question",
            text: null,
            at: c.at,
            chat,
            entryId: c.entryId || null,
            threadId: null,
            routed: false,
          },
          c.laterUntil,
          null,
        );
        continue;
      }
      const owner = c.from.kind === "held" ? c.from.owner : a.slug;
      for (const ref of new Set([c.from.task, ...(c.members ?? []).map((m) => m.task)])) {
        const key = `${owner}:${ref}`;
        // Of two copies the one in another agent's chat was put there for the user.
        if (!cards.has(key) || chat !== owner) cards.set(key, { chat, card: c });
      }
    }

  for (const a of live) {
    const newest = new Map<string, TaskEntry>();
    for (const e of a.entries) if (e.kind === "task") newest.set(`${e.task}|${e.event}`, e);
    /** The work's card in the chat; one kept between agents is no place to lead to. */
    const cardOf = (t: Task, event: TaskEntry["event"]) => {
      const e = newest.get(`${t.ref}|${event}`);
      return e && e.audience !== "internal" && !e.returnedTo ? e.id : null;
    };
    const okRuns = new Map<string, string>();
    for (const t of a.tasks)
      if (t.routine && t.state === "done" && t.finishedAt)
        if (t.finishedAt > (okRuns.get(t.routine.id) ?? "")) okRuns.set(t.routine.id, t.finishedAt);

    for (const t of a.tasks) {
      const base = {
        key: `${a.slug}:${t.ref}:${t.revision}`,
        slug: a.slug,
        agent: a.name,
        ref: t.ref,
        title: scrub(t.route?.title ?? t.title),
        text: null,
        chat: a.slug,
        entryId: null,
        threadId: t.route?.threadId ?? t.threadId ?? null,
        routed: !!t.route,
      };
      const put = (section: Placed["section"], row: Partial<WorkRow>, order: string | null) =>
        placed.push({
          section,
          order: order ?? "",
          row: { ...base, status: "", by: null, at: order, ...row },
        });
      const n = t.needsYou;
      const ended = t.finishedAt ?? t.startedAt ?? t.createdAt;
      switch (t.state) {
        case "needs_you": {
          if (!n || n.dismissedAt) break;
          const c = cards.get(`${a.slug}:${t.ref}`);
          const asked = n.since ?? t.startedAt ?? t.createdAt;
          if (n.askedOf && !n.atDesk && !c) {
            put(
              "running",
              { status: `waits for ${n.askedOfName ?? n.askedOf}`, text: line(n.text) },
              n.askedOfAt ?? asked,
            );
            break;
          }
          ask(
            {
              ...base,
              text: line(n.text),
              at: asked,
              chat: c?.chat ?? a.slug,
              entryId:
                c?.card.entryId ||
                (c && c.chat !== a.slug ? null : newest.get(`${t.ref}|needs_you`)?.id) ||
                null,
            },
            c?.card.laterUntil ?? n.snoozedUntil,
            // An approval nobody answers stops the work then.
            n.type === "approval" && n.since
              ? { word: "until", at: iso(Date.parse(n.since) + limits.approvalMs) }
              : null,
          );
          break;
        }
        case "queued": {
          const { late, ...s } = queuedState(t, a.slotsFull);
          put(late ? "late" : "running", s, t.createdAt);
          break;
        }
        case "starting":
        case "running": {
          const active = a.activity.get(t.ref);
          const { late, ...s } = runningState(t, active, now, limits.stepsMs);
          const started = t.startedAt ?? t.createdAt;
          put(late ? "late" : "running", { ...s, at: active ? iso(active) : started }, started);
          break;
        }
        case "failed":
          if (!since(ended, FAILED_DAYS * DAY)) break;
          // The next run of the routine did the work.
          if (t.routine && (okRuns.get(t.routine.id) ?? "") > ended) break;
          put(
            "late",
            { status: "failed", text: line(t.result?.text), entryId: cardOf(t, "failed") },
            ended,
          );
          break;
        case "stopped":
          if (t.stoppedFor !== "approval" || t.stoppedBy === "user") break;
          if (!since(ended, FAILED_DAYS * DAY)) break;
          put(
            "late",
            { status: "stopped: an approval got no answer", entryId: cardOf(t, "stopped") },
            ended,
          );
          break;
        case "done":
        case "review":
          if (!since(ended, DAY)) break;
          if (t.routine && t.state === "done") {
            routineRunsDone++;
            break;
          }
          put(
            "done",
            {
              status: t.state === "done" ? "done" : "finished without a clear result",
              entryId: cardOf(t, t.state === "done" ? "result" : "review"),
            },
            ended,
          );
          break;
        default:
          break;
      }
    }
  }

  // By a stored time, then the key: a row moves only when its state changes.
  const section = (name: Placed["section"], newestFirst: boolean) =>
    placed
      .filter((p) => p.section === name)
      .sort(
        (x, y) =>
          (newestFirst ? y.order.localeCompare(x.order) : x.order.localeCompare(y.order)) ||
          x.row.key.localeCompare(y.row.key),
      )
      .map((p) => p.row);
  return {
    waits: section("waits", false),
    late: section("late", true),
    running: section("running", false),
    done: section("done", true),
    routineRunsDone,
  };
}

/** «waits for X until 14:30»; another day carries its date. */
export function statusWords(row: Pick<WorkRow, "status" | "by">, now: number): string {
  if (!row.by) return row.status;
  const d = new Date(row.by.at);
  if (Number.isNaN(d.getTime())) return row.status;
  const day =
    d.toDateString() === new Date(now).toDateString()
      ? ""
      : `${new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }).format(d)}, `;
  return `${row.status} ${row.by.word} ${day}${clockLabel(d)}`;
}
