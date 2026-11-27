// Context-reset decision (spec 7.7, guards 2–6, with the user's absolute
// threshold): reset when the front desk's context reaches resetAtTokens.
// Pure; the runtime does the I/O (idle check, queue/interaction check,
// clearContext, recovery).

export interface Usage {
  usedTokens: number;
  modelContextWindow: number;
}

export interface ResetInput {
  usage: Usage | null;
  baselineTokens: number | null;
  turnsSinceReset: number;
  resetAtTokens: number;
  /** Manual reset skips the turn minimum and the threshold. */
  manual: boolean;
}

export type ResetDecision =
  | { action: "none"; reason: string }
  | { action: "set-baseline"; baselineTokens: number }
  | { action: "clear"; reason: string };

/** No reset sooner than this many turns after the previous one (no thrash). */
export const MIN_TURNS = 4;

export function resetDecision(input: ResetInput): ResetDecision {
  if (input.manual) return { action: "clear", reason: "manual" };
  if (!input.usage) return { action: "none", reason: "usage unknown" };
  const { usedTokens } = input.usage;
  if (input.baselineTokens === null) return { action: "set-baseline", baselineTokens: usedTokens };
  if (input.turnsSinceReset < MIN_TURNS) return { action: "none", reason: "too few turns" };
  // A fresh session that already starts above the threshold would reset on
  // every fourth turn without freeing anything: report it instead.
  if (input.baselineTokens >= input.resetAtTokens)
    return { action: "none", reason: "starting context is above the threshold" };
  if (usedTokens >= input.resetAtTokens)
    return { action: "clear", reason: `context ${usedTokens} ≥ ${input.resetAtTokens}` };
  return { action: "none", reason: "below threshold" };
}
