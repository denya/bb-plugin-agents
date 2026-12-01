/**
 * Red alerts: a worker's handoff never ends in a refusal.
 * What happens to a result the worker named another agent for:
 * - send: the plugin asks that agent with the result (the worker's own work);
 * - redirect: the work was done for another agent's request; the result goes
 *   back to that asker anyway (one agent far, PRINCIPLES 10), with a line
 *   naming the agent the worker meant, so the asker can ask it;
 * - stay: nothing more to do, quietly: the named agent already gets the
 *   result (it asked), or a routine run's result stays with its agent.
 */
import type { Task } from "./types.ts";

export type HandoffPlan =
  | { kind: "send" }
  | { kind: "redirect"; asker: string }
  | { kind: "stay"; why: "routine" | "cycle" };

export function planHandoff(slug: string, task: Task, to: string | null): HandoffPlan {
  if (task.routine || task.fromRoutine) return { kind: "stay", why: "routine" };
  const x = task.exchange;
  if (x && x.asker !== slug) {
    if (to !== null && (to === x.asker || x.chain.includes(to)))
      return { kind: "stay", why: "cycle" };
    return { kind: "redirect", asker: x.asker };
  }
  return { kind: "send" };
}

/**
 * Notices written before this change said a handoff "was not passed to" an
 * agent at the error level. They were disagreements, not faults: shown grey.
 */
export function shownLevel(e: { level: "info" | "error"; text: string }): "info" | "error" {
  if (e.level === "error" && /^«[^»]*» was not passed to «[^»]*»: /.test(e.text)) return "info";
  return e.level;
}
