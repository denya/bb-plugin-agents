// What the state block shows of a work: its own brief, and which work is the front
// desk's own. AGT-644: nothing here compares the words of two works; a start says
// itself what it continues (matter, card, the reply, agents_task_tell).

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

/** A worker of the front desk's own, not a routed message, routine run or agent exchange. */
export function plainWork(t: Task): boolean {
  return !t.route && !t.routine && !t.exchange;
}
