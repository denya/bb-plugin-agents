import { threadTextRefusal } from "./ask.ts";
import { exchangeRefusal } from "./exchange.ts";
import { probeWakeRefusal, routineRefusal } from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import type { RefusalCode } from "./toolGate.ts";

type Check = (
  rt: Runtime,
  slug: string,
  tool: string,
  args: Record<string, unknown>,
) => string | null;

const checks: ReadonlyArray<readonly [RefusalCode, Check]> = [
  ["exchange", exchangeRefusal],
  ["probe-wake", probeWakeRefusal],
  ["routine", routineRefusal],
  ["thread-text", threadTextRefusal],
  ["tell-authorised", authorisedFollowupRefusal],
];

/** A follow-up carrying approvals also has to pass the start-work rules. */
function authorisedFollowupRefusal(
  rt: Runtime,
  slug: string,
  tool: string,
  args: Record<string, unknown>,
): string | null {
  if (tool !== "agents_task_tell" || !Array.isArray(args.authorised) || !args.authorised.length)
    return null;
  const start = "agents_task_start";
  const approvals = { authorised: args.authorised };
  return (
    exchangeRefusal(rt, slug, start, approvals) ??
    probeWakeRefusal(rt, slug, tool, args) ??
    routineRefusal(rt, slug, start, approvals) ??
    threadTextRefusal(rt, slug, start, approvals)
  );
}

export function turnAuthority(
  rt: Runtime,
  slug: string,
  tool: string,
  args: Record<string, unknown>,
): { code: RefusalCode; text: string } | null {
  for (const [code, check] of checks) {
    const text = check(rt, slug, tool, args);
    if (text) return { code, text };
  }
  return null;
}
