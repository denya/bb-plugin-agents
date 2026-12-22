// AGT-133 (B-145): emergency pause. One switch per agent and one for the whole
// house: while it is on, no routine run, probe run or new work starts; the
// user's own messages in the agent chat are still answered. Resuming moves
// the schedule on from now: runs that fell inside the pause are skipped with a
// row, never fired in a burst afterwards. A probe resumed from this pause moves
// its cursor to now and counts the gap (AGT-360, lib/probes.ts resumeFromStop).

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Runtime } from "./runtime.ts";

type PauseFile = { since: string | null };
const FILE = "pause.json";

/** Since when the whole house is paused (ISO), or null. */
export function housePause(rt: Pick<Runtime, "store">): string | null {
  const p = join(rt.store.root, FILE);
  if (!existsSync(p)) return null;
  try {
    const v = JSON.parse(readFileSync(p, "utf8")) as PauseFile;
    return typeof v.since === "string" ? v.since : null;
  } catch {
    // An unreadable switch fails closed: paused.
    return new Date(0).toISOString();
  }
}

/** Why `slug` may not start runs or work now, or null when it may. */
export function pauseReason(rt: Pick<Runtime, "store">, slug: string): string | null {
  const house = housePause(rt);
  if (house)
    return "the emergency pause is on for all agents: no routine, probe or new work starts until the user resumes it (the house menu, or bb agents resume --all)";
  const a = rt.store.get(slug)?.agent;
  if (a?.pausedAt)
    return `the emergency pause is on for «${a.name}»: no routine, probe or new work starts until the user resumes it (the agent's menu, or bb agents resume ${a.slug})`;
  return null;
}

/** Turns the house switch on or off. */
export function setHousePause(rt: Pick<Runtime, "store">, on: boolean, now = new Date()): void {
  // AGT-604: a copy that was replaced must not end a pause.
  rt.store.assertWriter();
  const p = join(rt.store.root, FILE);
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ since: on ? now.toISOString() : null })}\n`);
  renameSync(tmp, p);
}

/** Turns one agent's switch on or off. */
export async function setAgentPause(
  rt: Pick<Runtime, "store">,
  slug: string,
  on: boolean,
  now = new Date(),
): Promise<void> {
  const rec = rt.store.require(slug);
  const before = rec.agent.pausedAt;
  rec.agent.pausedAt = on ? now.toISOString() : null;
  try {
    await rt.store.saveAgent(slug);
  } catch (err) {
    // Refused is refused: left in memory, a later save would carry it out (AGT-604).
    rec.agent.pausedAt = before;
    throw err;
  }
}
