// When the front desk's context resets: by the model's window and by what the
// chat itself starts with (AGT-574). Pure; the runtime does the I/O (idle check,
// queue/interaction check, clearContext, recovery).

export interface Usage {
  usedTokens: number;
  modelContextWindow: number;
}

export interface ResetInput {
  usage: Usage | null;
  baselineTokens: number | null;
  turnsSinceReset: number;
  /** The setting; 0: automatic, from the model's window. */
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
/** The automatic threshold, as a share of the model's window. */
const WINDOW_SHARE = 0.35;
/** Above this share of the window the model compacts its own context first. */
const WINDOW_TOP = 0.8;
/** The automatic threshold when BB does not tell the window. */
const UNKNOWN_WINDOW_LIMIT = 128_000;

/** The setting, or 128,000 when it is automatic and no window is known. */
export const fixedLimit = (setting: number): number =>
  setting > 0 ? setting : UNKNOWN_WINDOW_LIMIT;

/**
 * Where a chat resets: the setting or 35% of the window, and never before it
 * has doubled its starting size (a chat that starts at 123k and resets at 128k
 * frees nothing). null: no room above the start, so automatic resets are off.
 */
export function resetLimit(setting: number, window: number, baselineTokens: number): number | null {
  const known = window > 0;
  const base = setting <= 0 && known ? WINDOW_SHARE * window : fixedLimit(setting);
  const limit = Math.round(Math.max(base, 2 * baselineTokens));
  return known && limit > WINDOW_TOP * window ? null : limit;
}

export function resetDecision(input: ResetInput): ResetDecision {
  if (input.manual) return { action: "clear", reason: "manual" };
  if (!input.usage) return { action: "none", reason: "usage unknown" };
  const { usedTokens, modelContextWindow } = input.usage;
  if (input.baselineTokens === null) return { action: "set-baseline", baselineTokens: usedTokens };
  if (input.turnsSinceReset < MIN_TURNS) return { action: "none", reason: "too few turns" };
  const limit = resetLimit(input.resetAtTokens, modelContextWindow, input.baselineTokens);
  if (limit === null)
    return {
      action: "none",
      reason: "no room above the start; the model compacts its own context",
    };
  if (usedTokens >= limit) return { action: "clear", reason: `context ${usedTokens} ≥ ${limit}` };
  return { action: "none", reason: "below threshold" };
}
