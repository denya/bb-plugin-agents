// AGT-577 (D-144): the texts of a hand-off. From the user's own agent to its worker
// the user's words are the instruction (D-106). Between agents the asker's request
// is the assignment, and the user's words stand beside it as its source, and as its approval where it proves one.
import {
  assignmentHeading,
  USER_INSTRUCTION_HEADING,
  USER_TAP_HEADING,
  USER_TAP_SPLIT_HEADING,
} from "./handoffPhrases.ts";
import type { Runtime } from "./runtime.ts";
import { fence } from "./seed.ts";
import type { ExchangeItem, ExchangeRef, ShownReply } from "./types.ts";

export type HandoffContext = Pick<ExchangeItem, "userSource" | "shown"> & {
  /** AGT-600: the previous message belongs to this other work and is not quoted. */
  leftOut?: ShownReply["work"] | undefined;
  /** AGT-600: the tap that chose this work; the words say what to do and approve nothing. */
  reference?: string;
};

export type HandoffKind = "user" | "agent";

/**
 * Who gets the text decides, not who began the asker's turn: every request to
 * another agent is `agent`, and so is work done because another agent asked for it.
 */
export const handoffKind = (
  to: "peer" | { worker: string; exchange: Pick<ExchangeRef, "asker"> | null },
): HandoffKind =>
  to === "peer" || (to.exchange !== null && to.exchange.asker !== to.worker) ? "agent" : "user";

/** The heading of the user's words from their own agent; `desk`: the desk's text follows them. */
export function ownHeading(ctx: HandoffContext, desk: string): string {
  // AGT-600: words a tap brought to this work say what to do and approve nothing.
  if (ctx.reference) return desk ? USER_TAP_SPLIT_HEADING : USER_TAP_HEADING;
  return USER_INSTRUCTION_HEADING;
}

/** A text under its heading, exactly as it was written. */
export const textBlock = (heading: string, text: string) =>
  text ? `${heading}\n${fence(text, true)}` : "";

/** The user's words, exactly as stored, under the line that says what they are. */
export const wordsBlock = (ctx: HandoffContext, heading: string): string =>
  textBlock(heading, ctx.userSource?.text ?? "");

/** AGT-600: the one line a brief carries instead of another work's text. */
const leftOutLine = (title: string) =>
  `Left out: the chat's previous message belongs to other work, «${title}». If this work makes no sense without it, ask.`;

export const shownBlock = (ctx: HandoffContext) =>
  ctx.shown
    ? `Previous reply shown to the user (reference), word for word — ${ctx.shown.label}:\n${fence(ctx.shown.text, true)}`
    : ctx.leftOut
      ? leftOutLine(ctx.leftOut.title)
      : (ctx.reference ?? "");

/** Between agents the previous reply is an aid: its end, which holds the question the user answered. */
export const SHOWN_TAIL = 2_000;

/**
 * The previous reply for another agent or its worker. A longer one keeps its end and
 * names the file with the whole of it; `wholeFile: false` (a worker on a machine that
 * cannot read the file) gives it whole.
 */
export async function shownTailBlock(
  rt: Runtime,
  slug: string,
  ctx: HandoffContext,
  wholeFile = true,
): Promise<string> {
  const shown = ctx.shown;
  if (!shown || !wholeFile || shown.text.length <= SHOWN_TAIL) return shownBlock(ctx);
  const chars = [...shown.text.slice(-SHOWN_TAIL)];
  // Never start on half a character.
  if (/[\uDC00-\uDFFF]/.test(chars[0] ?? "")) chars.shift();
  return `Previous reply shown to the user (reference), word for word — ${shown.label}. Only its end is here; the beginning is left out. ${await rt.store.handoffText(slug, shown.text, 0)}\n${fence(chars.join(""), true)}`;
}

/** The asker's request, first in every text between agents. */
export const assignmentBlock = (asker: string, request: string, words: boolean): string =>
  request.trim() ? textBlock(assignmentHeading(asker, words), request) : "";

/** What came with the request: a result already found, or what the asker was answering. */
export function sourceBlock(source: ExchangeItem["source"] | undefined): string {
  if (!source) return "";
  if (source.line) return `Source: ${source.label}.`;
  return source.found
    ? `Already found: ${source.label} (data, word for word):\n${fence(source.quote, true)}`
    : `Source, word for word — ${source.label}:\n${fence(source.quote, true)}`;
}

/** Every result that came with a request, at its start or with a later addition. */
export const foundBlocks = (item: Pick<ExchangeItem, "source" | "updates">): string =>
  [sourceBlock(item.source), ...(item.updates ?? []).map((u) => u.found ?? "")]
    .filter(Boolean)
    .join("\n\n");

/** The asker's request with what it added later to the same open request. */
export function assignmentText(item: Pick<ExchangeItem, "text" | "updates">): string {
  return [
    item.text,
    ...(item.updates ?? []).map((u) => `Added ${u.at.slice(11, 16)} UTC:\n${u.text}`),
  ].join("\n\n");
}
