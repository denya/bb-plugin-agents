// AGT-510 (D-103): the user's tap on a blocked step's card. «Allow» on a
// host or folder opens it in the agent's access file (source user-words, the
// tap quoted) and starts the same work again in a new thread, since the sandbox
// reads access at start. «Allow» on any other step passes the consent to the
// work word for word. «Don't»: the work finishes without the step. The block
// is remembered on the work, so it is never asked again.
import { grantAccess } from "./accessGrant.ts";
import { type Blocked, blockedAction, blockedAnswer, blockedKey } from "./blocked.ts";
import { choiceOf } from "./choices.ts";
import type { Runtime } from "./runtime.ts";
import type { Task } from "./types.ts";

export interface TapSaid {
  text: string;
  agent: string;
  entryId: string;
}

/** The plugin's own words for a host or folder; the second as cards opened before AGT-574 hold them. */
const pluginActions = (b: Blocked) => [
  blockedAction(b),
  b.kind === "host" ? `открыть доступ к ${b.value}` : `разрешить запись в ${b.value}`,
];

/** The tap's verdict on this work's blocked question, or null when it is not such a tap. */
export function blockedTapOf(rt: Runtime, task: Task, said: TapSaid): "allow" | "deny" | null {
  const q = task.needsYou;
  if (!q?.blocked || !said.entryId.startsWith("choice:")) return null;
  const c = choiceOf(rt, said.agent, said.entryId.slice("choice:".length));
  if (!c?.chosen || c.chosen.option < 0 || !c.action) return null;
  // A host or folder: the tap must approve the plugin's own action for it,
  // never an action the worker wrote (Security, AGT-519 pre-release audit).
  const want = q.blocked.kind === "step" ? [q.action] : pluginActions(q.blocked);
  if (!c.action || !want.includes(c.action)) return null;
  return c.options[c.chosen.option]?.consent ? "allow" : "deny";
}

/**
 * Handles a tap on a blocked question. Inside the owner's queue, after the
 * question entry was settled. Returns the text for the work, or null when the
 * work was started again (nothing more to send).
 */
export async function answerBlockedTap(
  rt: Runtime,
  owner: string,
  task: Task,
  verdict: "allow" | "deny",
  said: TapSaid,
): Promise<string | null> {
  const b = task.needsYou?.blocked;
  if (!b) return said.text;
  task.blockedAnswered = [...new Set([...(task.blockedAnswered ?? []), blockedKey(b)])].slice(-20);
  const quote = `${said.text.split("\n")[0] ?? ""}`.slice(0, 300);
  if (verdict === "deny" || b.kind === "step") return blockedAnswer(b, verdict === "allow", quote);
  let line: string;
  try {
    const g = await grantAccess(
      rt,
      owner,
      {
        ...(b.kind === "host" ? { hosts: [b.value] } : { dirs: [b.value] }),
        reason: `the user tapped «${quote}» on a blocked step of «${task.title}»`.slice(0, 300),
        userQuote: quote,
      },
      "user-words",
    );
    line = g.line;
    if (!g.added.length && !g.already.length)
      return blockedAnswer(b, true, quote, `Access was not opened: ${g.line}`);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return blockedAnswer(b, true, quote, `Access was not opened: ${why}`);
  }
  await rt.store.appendLog(owner, `«${task.title}»: ${line}`);
  const started = await rt.restartWork(
    owner,
    task,
    `the user tapped «${quote}»: ${b.kind} ${b.value} is open; do the blocked step now and finish the work`,
  );
  return started ? null : blockedAnswer(b, true, quote, `${line}`);
}
