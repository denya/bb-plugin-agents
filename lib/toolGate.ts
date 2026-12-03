/**
 * B-219 (AGT-198): how a front-desk tool answers. A refusal by one of the
 * plugin's pre-checks is a disagreement, not a fault: it goes back as a
 * normal result (`isError: false`) with the reason and what to do next, and
 * is counted in metrics. `failed` is kept for thrown exceptions only.
 */

/** Which pre-check refused a tool call; counted as `refusal` `tool:<code>`. */
export type RefusalCode =
  | "unsolicited"
  | "exchange"
  | "probe-wake"
  | "routine"
  | "thread-text"
  | "tell-authorised";

export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError: boolean;
}

/** A refusal: the agent reads it as an answer, BB does not paint it red. */
export function declined(text: string): ToolResult {
  return { content: [{ type: "text", text: text.slice(0, 4000) }], isError: false };
}

/** A real fault: an exception, invalid arguments, a broken invariant. */
export function failed(message: string): ToolResult {
  return { content: [{ type: "text", text: message.slice(0, 4000) }], isError: true };
}

/** The first check that refuses, in order; each runs only if those before it passed. */
export function firstRefusal(
  checks: ReadonlyArray<readonly [RefusalCode, () => string | null]>,
): { code: RefusalCode; text: string } | null {
  for (const [code, check] of checks) {
    const text = check();
    if (text) return { code, text };
  }
  return null;
}
