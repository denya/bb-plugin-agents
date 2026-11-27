// Context-reset decision (spec 7.7, guards 2–6). Pure; the runtime does the
// I/O (idle check, queue/interaction check, clearContext, recovery).

export interface Usage {
  usedTokens: number;
  modelContextWindow: number;
}

export interface ResetInput {
  usage: Usage | null;
  baselineTokens: number | null;
  turnsSinceReset: number;
  resetGrowthTokens: number;
  /** Manual reset skips guards 4–6. */
  manual: boolean;
}

export type ResetDecision =
  | { action: "none"; reason: string }
  | { action: "set-baseline"; baselineTokens: number }
  | { action: "clear"; reason: string };

export const MIN_TURNS = 4;
export const FLOOR_RATIO = 0.6;

export function resetDecision(input: ResetInput): ResetDecision {
  if (input.manual) return { action: "clear", reason: "manual" };
  if (!input.usage) return { action: "none", reason: "usage unknown" };
  const { usedTokens, modelContextWindow } = input.usage;
  if (input.baselineTokens === null) return { action: "set-baseline", baselineTokens: usedTokens };
  if (input.turnsSinceReset < MIN_TURNS) return { action: "none", reason: "too few turns" };
  const growth = usedTokens - input.baselineTokens;
  if (growth >= input.resetGrowthTokens) return { action: "clear", reason: `growth ${growth}` };
  const floor = FLOOR_RATIO * modelContextWindow;
  const floorTooHigh = input.baselineTokens >= floor;
  if (!floorTooHigh && modelContextWindow > 0 && usedTokens >= floor)
    return { action: "clear", reason: `used ${usedTokens} of ${modelContextWindow}` };
  return { action: "none", reason: floorTooHigh ? "baseline above floor" : "below threshold" };
}
