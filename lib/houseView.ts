// AGT-627: the words and the small rules of the overview's bar, its list of work
// and its settings sheet. Pure, and safe for the page's bundle.

import type { HouseWorks, WorkRow } from "./houseWorks.ts";

export interface LabelPart {
  text: string;
  tone: "warning" | "destructive" | "muted";
}

/** The work button: what waits on the user, what failed or is overdue, what runs; or «Work». */
export function workLabel(data: HouseWorks | undefined): LabelPart[] {
  const parts: LabelPart[] = [];
  const waits = data?.waits.length ?? 0;
  const failed = data?.late.filter((r) => r.status === "failed").length ?? 0;
  const overdue = (data?.late.length ?? 0) - failed;
  const running = data?.running.length ?? 0;
  if (waits) parts.push({ text: `${waits} wait${waits === 1 ? "s" : ""} on you`, tone: "warning" });
  if (failed) parts.push({ text: `${failed} failed`, tone: "destructive" });
  if (overdue) parts.push({ text: `${overdue} overdue`, tone: "destructive" });
  if (running) parts.push({ text: `${running} running`, tone: "muted" });
  return parts.length ? parts : [{ text: "Work", tone: "muted" }];
}

/** What Retry and Close send: the work, and the state the row showed it in. */
export interface WorkAct {
  slug: string;
  task: string;
  expect: { state: "failed"; revision: number };
}

/** Retry and Close need work that failed; an overdue one still goes on. */
export const actOn = (row: WorkRow): WorkAct | null =>
  row.ref !== null && row.revision !== null && row.status === "failed"
    ? { slug: row.slug, task: row.ref, expect: { state: "failed", revision: row.revision } }
    : null;

export const canAct = (row: WorkRow): boolean => actOn(row) !== null;

/** Closes one after another; a refusal does not stop the rest. */
export async function closeAll(
  rows: readonly WorkRow[],
  close: (row: WorkRow) => Promise<unknown>,
): Promise<{ closed: number; refused: number }> {
  let closed = 0;
  for (const row of rows) {
    try {
      await close(row);
      closed++;
    } catch {
      // Counted below; the row stays in the list with its own Close.
    }
  }
  return { closed, refused: rows.length - closed };
}

export const closeReport = ({ closed, refused }: { closed: number; refused: number }): string =>
  `${closed} closed${refused ? `, ${refused} could not be closed` : ""}`;

export interface StopRow {
  id: "probes" | "house";
  state: string;
  /** It runs: the button stops it, and asks first. */
  on: boolean;
  button: string;
  /** What stops, in one sentence, and the word that does it. */
  asks: string;
  confirm: string;
}

export function stopRows(s: {
  probesStopped: boolean;
  activeProbes: number;
  housePaused: string | null;
}): StopRow[] {
  return [
    {
      id: "probes",
      state: s.probesStopped ? "Probes are stopped" : `Probes · ${s.activeProbes} active`,
      on: !s.probesStopped,
      button: s.probesStopped ? "Start" : "Stop…",
      asks: "No probe reads or starts anything. Scheduled routines keep running.",
      confirm: "Stop",
    },
    {
      id: "house",
      state: s.housePaused ? "Emergency pause is on" : "Routines and work are running",
      on: !s.housePaused,
      button: s.housePaused ? "Resume" : "Pause all…",
      asks: "No routine, probe or new work starts. Your messages are still answered.",
      confirm: "Pause",
    },
  ];
}
