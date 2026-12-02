// B-150 (AGT-138): one summary across agents: what waits on the user, what was
// done in the last 24 hours, what runs and what comes next. `bb agents status`.

import { isLive } from "./runtime.ts";
import type { Task } from "./types.ts";
import type { WaitingItem } from "./waiting.ts";

export interface StatusRow {
  agent: string;
  title: string;
  /** ISO: asked, finished, started or due, by section. */
  at: string | null;
  text?: string;
}

export interface HouseStatus {
  waits: StatusRow[];
  done: StatusRow[];
  running: StatusRow[];
  next: StatusRow[];
  /** Routine runs finished in 24 h: counted, not listed. */
  routineRunsDone: number;
}

export interface AgentInput {
  name: string;
  archived: boolean;
  tasks: readonly Task[];
  waiting: readonly WaitingItem[];
  routines: ReadonlyArray<{ title: string; paused: unknown; nextRunAt: string | null }>;
}

const DAY = 24 * 3_600_000;
const NEXT_MAX = 10;

/** Pure: the agents' state at `now`. Archived agents are left out. */
export function houseStatus(agents: readonly AgentInput[], now: number): HouseStatus {
  const s: HouseStatus = { waits: [], done: [], running: [], next: [], routineRunsDone: 0 };
  for (const a of agents) {
    if (a.archived) continue;
    const byRef = new Map(a.tasks.map((t) => [t.ref, t]));
    for (const w of a.waiting)
      s.waits.push({
        agent: a.name,
        title: w.title,
        at: byRef.get(w.ref)?.needsYou?.since ?? null,
        text: w.text,
      });
    for (const t of a.tasks) {
      if (t.state === "done" && t.finishedAt && now - Date.parse(t.finishedAt) < DAY) {
        if (t.routine) s.routineRunsDone++;
        else s.done.push({ agent: a.name, title: t.title, at: t.finishedAt });
      } else if (isLive(t) && t.state !== "needs_you")
        s.running.push({ agent: a.name, title: t.title, at: t.startedAt ?? t.createdAt });
      else if (t.state === "queued") s.next.push({ agent: a.name, title: t.title, at: null });
    }
    for (const r of a.routines)
      if (!r.paused && r.nextRunAt) s.next.push({ agent: a.name, title: r.title, at: r.nextRunAt });
  }
  const newest = (x: StatusRow, y: StatusRow) => (y.at ?? "").localeCompare(x.at ?? "");
  s.waits.sort((x, y) => (x.at ?? "").localeCompare(y.at ?? ""));
  s.done.sort(newest);
  s.running.sort((x, y) => (x.at ?? "").localeCompare(y.at ?? ""));
  // Queued work first (it starts when a slot frees), then routines by time.
  s.next.sort((x, y) => (x.at === null ? -1 : y.at === null ? 1 : x.at.localeCompare(y.at)));
  s.next = s.next.slice(0, NEXT_MAX);
  return s;
}

const hhmm = (iso: string | null, tz: string) =>
  iso
    ? new Intl.DateTimeFormat("en-GB", {
        timeZone: tz,
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }).format(new Date(iso))
    : "";

const TEXT_ROWS = 10;

/** Plain text for the CLI: four short sections, at most 10 rows each; empty ones say «none». */
export function statusText(s: HouseStatus, tz: string): string {
  const part = (head: string, rows: StatusRow[], when: boolean) =>
    [
      `${head} (${rows.length})`,
      ...(rows.length
        ? rows
            .slice(0, TEXT_ROWS)
            .map(
              (r) =>
                `  ${r.agent}: ${r.title}${when && r.at ? ` · ${hhmm(r.at, tz)}` : r.at === null && head === "Next" ? " · queued" : ""}${r.text ? `\n    ${r.text}` : ""}`,
            )
        : ["  none"]),
      ...(rows.length > TEXT_ROWS
        ? [`  … and ${rows.length - TEXT_ROWS} more (--json lists all)`]
        : []),
    ].join("\n");
  return [
    part("Waits on you", s.waits, true),
    part("Done in 24 h", s.done, true) +
      (s.routineRunsDone ? `\n  plus ${s.routineRunsDone} routine run(s)` : ""),
    part("Running", s.running, true),
    part("Next", s.next, true),
  ].join("\n");
}
