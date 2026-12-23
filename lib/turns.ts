// Turn tracker: reduces threads.events.list rows to finished
// root-turn outcomes. Pure; the SDK paging lives in the runtime.

import { authFailure, creditLimit } from "./credits.ts";
import { addUsage, type TokenMark, type TurnUsage, usageStep } from "./tokenUsage.ts";

export interface EventRowLike {
  seq: number;
  type: string;
  createdAt?: number | string;
  scope?: { kind: string; turnId?: string } | null;
  data?: unknown;
}

export type TurnStatus = "completed" | "empty" | "failed" | "interrupted";

export interface TurnOutcome {
  turnId: string;
  status: TurnStatus;
  text: string;
  error: string | null;
  /** seq of the turn/completed row: the cursor after handling this outcome. */
  seq: number;
  /** How long the turn ran (turn/completed minus turn/started), when known. */
  ranMs?: number;
  /** A failed turn: BB's errorInfo.category of its final provider/error (B-147). */
  errorCategory?: string | null;
  /** A failed turn: the thread's newest rate-limit report said `blocked` (B-147). */
  blocked?: { resetsAtMs: number | null } | null;
  /** B-034, AGT-631: the whole turn's tokens (lib/tokenUsage.ts); absent when BB has no report. */
  usage?: TurnUsage | null;
  /** AGT-631: the thread's running token counter after this turn, when known. */
  tokenMark?: TokenMark;
  /** A failed turn: the last agent message it wrote (a limit text may be only there). */
  lastText?: string | null;
  /** A failed turn: nothing ran after that message, so it can be the final report (AGT-576). */
  endedOnText?: boolean;
  /** A failed turn: that message's item, and whether the model wrote it (`markWritten`). */
  lastItem?: string;
  written?: boolean;
  /** B-192: an interrupted turn the host daemon's restart cut (BB: "retry to continue"). */
  hostRestart?: boolean;
  retrySource?: string;
}

const msOf = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
};

export const TURN_EVENT_TYPES = [
  "client/turn/requested",
  "client/turn/rejected",
  "turn/started",
  "turn/completed",
  "item/completed",
  "provider/error",
  // B-146/B-147: read for classifyFailure and the watchdog, ignored by the reducer.
  "provider/rateLimits/updated",
  "system/error",
  // B-034: per-turn token use for metrics (counts only).
  "thread/tokenUsage/updated",
] as const;

const rec = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" ? (v as Record<string, unknown>) : {};

function turnIdOf(row: EventRowLike): string | null {
  return row.scope?.kind === "turn" && typeof row.scope.turnId === "string"
    ? row.scope.turnId
    : null;
}

function errorText(data: Record<string, unknown>): string | null {
  const e = data.error ?? data.errorInfo ?? data.reason;
  if (typeof e === "string") return e;
  const er = rec(e);
  if (typeof er.message === "string") return er.message;
  if (typeof er.detail === "string") return er.detail;
  return null;
}

/**
 * Reduces rows (ascending, all after the saved cursor) to the outcomes of
 * root turns whose turn/completed is present. A turn still open at the end is
 * not reported; the caller keeps the cursor before it. `tokens`: the thread's
 * token counter before the rows (NO_TOKENS when they start with its first turn).
 */
export function reduceTurns(rows: readonly EventRowLike[], tokens?: TokenMark): TurnOutcome[] {
  let counter = tokens;
  const open = new Map<
    string,
    {
      text: string | null;
      error: string | null;
      category: string | null;
      genericProviderError?: boolean;
      endedOnText?: boolean;
      lastItem?: string | undefined;
      start: number | null;
      usage?: TurnUsage | null;
    }
  >();
  const outcomes: TurnOutcome[] = [];
  for (const row of rows) {
    const turnId = turnIdOf(row);
    if (!turnId) continue;
    const data = rec(row.data);
    if (row.type === "turn/started") {
      if (data.parentToolCallId !== undefined && data.parentToolCallId !== null) continue;
      open.set(turnId, { text: null, error: null, category: null, start: msOf(row.createdAt) });
      continue;
    }
    const turn = open.get(turnId);
    if (!turn) continue;
    if (row.type === "provider/error") {
      // A provider error the provider retries itself is not final (B-147).
      if (data.willRetry === true || turn.category === "authentication") continue;
      const info = rec(data.errorInfo);
      if (typeof info.category === "string") turn.category = info.category;
      const detail = typeof data.detail === "string" ? data.detail : null;
      const message = typeof data.message === "string" ? data.message : null;
      turn.error = detail ?? message ?? errorText(data) ?? turn.error;
      if (/^provider error[.]?$/i.test(turn.error?.trim() ?? "")) turn.genericProviderError = true;
      if (
        authFailure(info.category, turn.error) ||
        authFailure(info.code, message) ||
        authFailure(data.code, detail) ||
        info.httpStatusCode === 401
      )
        turn.category = "authentication";
      else if (creditLimit(info.code, detail, message, errorText(data)) || creditLimit(data.code))
        turn.category = "insufficient-credits";
      continue;
    }
    if (row.type === "thread/tokenUsage/updated") {
      const step = usageStep(data, row.seq, counter);
      if (!step) continue;
      turn.usage = step.mark && turn.usage ? addUsage(turn.usage, step.used) : step.used;
      counter = step.mark ?? counter;
      continue;
    }
    if (row.type === "item/completed") {
      const item = rec(data.item);
      if (item.parentToolCallId !== undefined && item.parentToolCallId !== null) continue;
      if (item.type !== "agentMessage") {
        if (item.type !== "reasoning") turn.endedOnText = false;
        continue;
      }
      if (typeof item.text === "string") {
        turn.text = item.text;
        turn.endedOnText = true;
        turn.lastItem = typeof item.id === "string" ? item.id : undefined;
      }
      continue;
    }
    if (row.type === "turn/completed") {
      open.delete(turnId);
      const end = msOf(row.createdAt);
      const usage = {
        ...(turn.usage ? { usage: turn.usage } : {}),
        ...(counter ? { tokenMark: counter } : {}),
      };
      const ran =
        turn.start !== null && end !== null && end >= turn.start ? { ranMs: end - turn.start } : {};
      const status = typeof data.status === "string" ? data.status : "completed";
      const info = rec(data.errorInfo ?? rec(data.error).errorInfo ?? data.error);
      const category = typeof info.category === "string" ? info.category : turn.category;
      const auth =
        (status === "failed" &&
          turn.genericProviderError &&
          /^failed to authenticate: (?:this|your) login (?:has )?reached its time limit and (?:cannot|can['’]t) be renewed[.]?(?:\s+please (?:(?:log|sign) in again|run \/login)[.]?)?$/i.test(
            turn.text?.trim() ?? "",
          )) ||
        authFailure(category, errorText(data)) ||
        authFailure(turn.category, turn.error) ||
        authFailure(info.code, null) ||
        authFailure(data.code, null) ||
        info.httpStatusCode === 401;
      const credits =
        creditLimit(category, errorText(data), turn.error, turn.text) ||
        creditLimit(info.code) ||
        creditLimit(data.code);
      if (
        (status === "completed" || status === "failed") &&
        (auth || credits || category === "rate-limit")
      ) {
        const request = rec(turnRequests(rows, turnId)[0]?.data);
        const source = request.turnRequestId ?? request.requestId;
        outcomes.push({
          turnId,
          status: "failed",
          text: "",
          error: auth
            ? "Provider sign-in expired."
            : credits
              ? "AI credit balance exhausted."
              : (errorText(data) ?? turn.error),
          errorCategory: auth ? "authentication" : credits ? "insufficient-credits" : category,
          lastText: turn.text,
          ...(turn.endedOnText ? { endedOnText: true } : {}),
          ...(turn.lastItem ? { lastItem: turn.lastItem } : {}),
          seq: row.seq,
          ...ran,
          ...usage,
          ...(typeof source === "string" ? { retrySource: source } : {}),
        });
      } else if (status === "completed") {
        const text = (turn.text ?? "").trim();
        outcomes.push({
          turnId,
          status: text ? "completed" : "empty",
          text,
          error: null,
          seq: row.seq,
          ...ran,
          ...usage,
        });
      } else if (status === "interrupted" || status === "cancelled" || status === "stopped") {
        outcomes.push({
          turnId,
          status: "interrupted",
          text: "",
          error: null,
          seq: row.seq,
          ...ran,
          ...usage,
        });
      } else {
        outcomes.push({
          turnId,
          status: "failed",
          text: "",
          error: errorText(data) ?? turn.error,
          seq: row.seq,
          ...ran,
          ...usage,
          errorCategory: category,
          lastText: turn.text,
          ...(turn.endedOnText ? { endedOnText: true } : {}),
          ...(turn.lastItem ? { lastItem: turn.lastItem } : {}),
        });
      }
    }
  }
  // B-192: a turn cut by the host daemon's restart is followed by BB's
  // system/error "host daemon disconnected" at once.
  for (const o of outcomes) {
    if (o.status !== "interrupted") continue;
    o.hostRestart = rows.some((r) => {
      if (r.type !== "system/error" || r.seq < o.seq || r.seq > o.seq + 3) return false;
      const d = rec(r.data);
      return /host daemon/i.test(`${d.message ?? ""} ${d.detail ?? ""}`);
    });
  }
  // The rate-limit report may come just after the failed turn: the newest one counts.
  const limits = newestRateLimits(rows);
  if (limits?.status === "blocked")
    for (const o of outcomes)
      if (o.status === "failed") o.blocked = { resetsAtMs: limits.resetsAtMs };
  return outcomes;
}

/** The newest provider/rateLimits/updated report in the rows, with its earliest reset. */
export function newestRateLimits(
  rows: readonly EventRowLike[],
): { status: string; resetsAtMs: number | null } | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i] as EventRowLike;
    if (r.type !== "provider/rateLimits/updated") continue;
    const rl = rec(rec(r.data).rateLimits);
    const status = typeof rl.status === "string" ? rl.status : "";
    const resets = (Array.isArray(rl.windows) ? rl.windows : [])
      .map((w) => rec(w))
      .filter((w) => w.status === "blocked" && typeof w.resetsAtMs === "number")
      .map((w) => w.resetsAtMs as number);
    return { status, resetsAtMs: resets.length ? Math.max(...resets) : null };
  }
  return null;
}

/** The newest system/error of a thread (process died, provisioning failed). */
export function newestSystemError(
  rows: readonly EventRowLike[],
): { code: string; message: string; detail: string } | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i] as EventRowLike;
    if (r.type !== "system/error") continue;
    const d = rec(r.data);
    const s = (v: unknown) => (typeof v === "string" ? v : "");
    return { code: s(d.code), message: s(d.message), detail: s(d.detail) };
  }
  return null;
}

/** True when the rows contain a root turn that started but did not finish. */
export interface WorkerEnvelope {
  /** `nothing`: a routine run found nothing to report. */
  status: "done" | "question" | "failed" | "nothing" | "step" | null;
  /** B-152 (AGT-140): what kind of step only the user can do. */
  stepKind?: StepKind;
  text: string;
  files: string[];
  details?: string;
  /** B-191: ids of incoming messages the result reports (`chat|id`, `gmail|id`), at most 50. */
  sources?: string[];
  /** AGT-496: a question's answer options (`OPTIONS: A | B`), 2–4. */
  options?: string[];
  /** AGT-496: the exact outside action a «yes» approves (`ACTION: …`). */
  action?: string;
}

const OPTIONS_LINE = /^[ \t]*\**OPTIONS:\**[ \t]*(.+)$/im;
const ACTION_LINE = /^[ \t]*\**ACTION:\**[ \t]*(.+)$/im;

/** AGT-496: the OPTIONS: and ACTION: lines of a question, taken out of its text. */
export function questionChoices(text: string): {
  text: string;
  options?: string[];
  action?: string;
} {
  let out = text;
  let options: string[] | undefined;
  let action: string | undefined;
  const o = OPTIONS_LINE.exec(out);
  if (o) {
    const list = [
      ...new Set(
        (o[1] ?? "")
          .split("|")
          .map((x) =>
            x
              .trim()
              .replace(/^\*+|\*+$/g, "")
              .trim()
              .slice(0, 60),
          )
          .filter(Boolean),
      ),
    ];
    if (list.length >= 2 && list.length <= 4) options = list;
    out = out.replace(o[0], "");
  }
  const a = ACTION_LINE.exec(out);
  if (a) {
    const t = (a[1] ?? "").trim();
    if (t) action = t;
    out = out.replace(a[0], "");
  }
  out = out.replace(/\n{3,}/g, "\n\n").trim();
  return { text: out, ...(options ? { options } : {}), ...(options && action ? { action } : {}) };
}

const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const STATUS_HEADING = /^\s*\**STATUS:/i;
const FILES_HEADING = /^\s*\**FILES:\**\s*$/i;
const SOURCES_HEADING = /^\s*\**SOURCES:\**\s*$/i;
/**
 * The heading on a line of its own, or (AGT-556) with the first words of the
 * section after it: «DETAILS: not checked». That form only in capitals and at
 * the start of a line: «Details: {…}» of an approval and a sentence that names
 * DETAILS: are the answer's own text.
 */
const DETAILS_HEADING = /^[ \t]*\**DETAILS:\**[ \t]*$/i;
const DETAILS_INLINE = /^[ \t]*\**DETAILS:\**[ \t]+(?=\S)/;
const detailsHeading = (line: string): boolean =>
  DETAILS_HEADING.test(line) || DETAILS_INLINE.test(line);

/** The section from its heading up to `end`, with what the heading's own line says. */
function detailsFrom(lines: readonly string[], at: number, end?: number): string {
  const head = lines[at] ?? "";
  const own = DETAILS_HEADING.test(head) ? "" : head.replace(DETAILS_INLINE, "");
  return [own, ...lines.slice(at + 1, end)].join("\n").trim();
}

/** Find the first line index outside Markdown code fences (` ``` ` or `~~~`) matching `test`. */
function findUnfencedLine(
  lines: readonly string[],
  test: (line: string) => boolean,
  from = 0,
): number {
  let open = "";
  for (let i = from; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const marker = FENCE_LINE.exec(line);
    if (marker?.[1]) {
      const [run, trailing] = [marker[1], marker[2] ?? ""];
      if (!open) {
        if (run[0] === "~" || !trailing.includes("`")) open = run;
      } else if (run[0] === open[0] && run.length >= open.length && !trailing.trim()) {
        open = "";
      }
      continue;
    }
    if (!open && test(line)) return i;
  }
  return -1;
}

/** Lines of a block after its heading, up to the next unfenced block heading. */
function blockLines(rest: readonly string[], at: number, end?: number): string[] {
  if (at < 0) return [];
  const out: string[] = [];
  for (const l of rest.slice(at + 1, end)) {
    const t = l
      .trim()
      .replace(/^[-*]\s+/, "")
      .replace(/^`|`$/g, "");
    if (t) out.push(t);
  }
  return out;
}

/** Keep the marked technical section available without adding it to the answer. */
export function splitResultDetails(text: string): { text: string; details?: string } {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const at = findUnfencedLine(lines, detailsHeading);
  if (at < 0) return { text };
  const head = lines.slice(0, at).join("\n").trim();
  const details = detailsFrom(lines, at);
  return { text: head, ...(details ? { details } : {}) };
}

export function withResultDetails(text: string, details?: string): string {
  return details ? `${text}\n\nDETAILS:\n${details}`.trim() : text;
}

/** Parses the worker result envelope (STATUS, then FILES, SOURCES and DETAILS in any order). */
export function parseEnvelope(raw: string): WorkerEnvelope {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const at = findUnfencedLine(lines, (l) => STATUS_HEADING.test(l));
  if (at < 0) return { status: null, text: raw.trim(), files: [] };
  const header = (lines[at] ?? "").replace(/\*/g, "");
  const m = /STATUS:\s*(done|question|failed|nothing|step)\b/i.exec(header);
  const status = m ? ((m[1] ?? "").toLowerCase() as WorkerEnvelope["status"]) : null;
  if (!status) return { status: null, text: raw.trim(), files: [] };
  const rest = lines.slice(at + 1);
  const filesAt = findUnfencedLine(rest, (l) => FILES_HEADING.test(l));
  const sourcesAt = findUnfencedLine(rest, (l) => SOURCES_HEADING.test(l));
  const detailsAt = findUnfencedLine(rest, detailsHeading);
  const blocks = [filesAt, sourcesAt, detailsAt].filter((i) => i >= 0).sort((a, b) => a - b);
  const firstBlock = blocks[0];
  const detailsEnd = blocks.find((i) => i > detailsAt);
  const filesEnd = blocks.find((i) => i > filesAt);
  const sourcesEnd = blocks.find((i) => i > sourcesAt);
  const details = detailsAt < 0 ? "" : cutResult(detailsFrom(rest, detailsAt, detailsEnd));
  const after = (firstBlock === undefined ? rest : rest.slice(0, firstBlock)).join("\n").trim();
  // AGT-208: a worker that wrote its text first and the STATUS line last
  // (Security's review, 02.12) meant that text, not an empty result.
  const body = after || lines.slice(0, at).join("\n").trim();
  const files = blockLines(rest, filesAt, filesEnd);
  const sources = [
    ...new Set(
      blockLines(rest, sourcesAt, sourcesEnd).filter((k) =>
        /^[^\s|]{1,200}\|[^\s|]{1,200}$/.test(k),
      ),
    ),
  ].slice(0, 50);
  // B-152: a step's first line may name its kind («KIND: payment»).
  let text = body;
  let stepKind: StepKind | undefined;
  if (status === "step") {
    const k = /^\s*\**KIND:\**\s*(payment|communicate|physical|other)\b[^\n]*\n?/i.exec(text);
    stepKind = ((k?.[1] ?? "other").toLowerCase() as StepKind) || "other";
    if (k) text = text.slice(k[0].length).trim();
  }
  let choice: { options?: string[]; action?: string } = {};
  if (status === "question") {
    const q = questionChoices(text);
    text = q.text;
    choice = {
      ...(q.options ? { options: q.options } : {}),
      ...(q.action ? { action: q.action } : {}),
    };
  }
  return {
    status,
    text,
    ...choice,
    files,
    ...(details ? { details } : {}),
    ...(stepKind ? { stepKind } : {}),
    ...(sources.length ? { sources } : {}),
  };
}

/** B-152 (AGT-140): pay, call or write, go somewhere or sign; anything else. */
export type StepKind = "payment" | "communicate" | "physical" | "other";

export const RESULT_MAX_CHARS = 18_000;

/** A visualization marker as the extractor writes it; anything else counts as text. */
const VIS_MARKER = /^\s*::agents-vis\{id="v_[0-9a-z_]{1,40}"\}\s*$/;

/**
 * Cuts a result's text (visualization markers do not count) at the last
 * paragraph end before the limit. The marker lines survive.
 */
export function cutResult(
  text: string,
  limit = RESULT_MAX_CHARS,
  marker = "The rest is in the work — Open",
): string {
  const visible = text
    .split("\n")
    .filter((l) => !VIS_MARKER.test(l))
    .join("\n");
  if ([...visible].length <= limit) return text;
  const lines = text.split("\n");
  const out: string[] = [];
  let count = 0;
  let lastParagraphEnd = 0;
  for (const line of lines) {
    const isVis = VIS_MARKER.test(line);
    const add = isVis ? 0 : [...line].length + 1;
    if (count + add > limit) break;
    out.push(line);
    count += add;
    if (line.trim() === "") lastParagraphEnd = out.length;
  }
  const kept = lastParagraphEnd > 0 ? out.slice(0, lastParagraphEnd) : out;
  // One line longer than the limit: its start, never nothing.
  const head = kept.length ? kept.join("\n") : [...text].slice(0, limit).join("");
  return `${head.trimEnd()}\n\n${marker}`;
}

// ----- whose turn is it ------------------------------------------

const isRootStart = (r: EventRowLike) =>
  r.type === "turn/started" &&
  (rec(r.data).parentToolCallId === undefined || rec(r.data).parentToolCallId === null);

export const isRequest = (r: EventRowLike) => r.type === "client/turn/requested";
export const requestOrigin = (r: EventRowLike): string | null => {
  const o = rec(r.data).originPluginId;
  return typeof o === "string" ? o : null;
};

/**
 * The input requests of one turn: those dispatched since the previous turn
 * ended (they started it) and those steered into it while it ran. Rows are
 * ascending; a request appears when BB dispatches it, not when it queues.
 */
export function turnRequests(rows: readonly EventRowLike[], turnId: string): EventRowLike[] {
  const start = rows.findIndex((r) => isRootStart(r) && turnIdOf(r) === turnId);
  if (start < 0) return [];
  const out: EventRowLike[] = [];
  for (let i = start - 1; i >= 0; i--) {
    const r = rows[i] as EventRowLike;
    if (r.type === "turn/completed" || isRootStart(r)) break;
    if (isRequest(r)) out.unshift(r);
  }
  for (let i = start + 1; i < rows.length; i++) {
    const r = rows[i] as EventRowLike;
    if (r.type === "turn/completed" && turnIdOf(r) === turnId) break;
    if (isRootStart(r)) break;
    if (isRequest(r)) out.push(r);
  }
  return out;
}

/** AGT-631: the model BB was asked to run this turn on, when a request says so. */
export function turnModel(rows: readonly EventRowLike[], turnId: string): string | null {
  for (const r of turnRequests(rows, turnId)) {
    const model = rec(rec(r.data).execution).model;
    if (typeof model === "string" && model) return model;
  }
  return null;
}

/**
 * Input that comes from elsewhere: another plugin's request, or one that
 * carries a sender thread or BB's "[bb message from thread:" prefix. BB's
 * own requests (a "Please continue." after a failed turn) have no origin and
 * no sender, and are not foreign.
 */
export function foreignRequest(r: EventRowLike, pluginId = "agents"): boolean {
  const origin = requestOrigin(r);
  if (origin === pluginId) return false;
  // Another plugin's message is never the user's request.
  if (origin !== null) return true;
  const d = rec(r.data);
  if (typeof d.senderThreadId === "string" && d.senderThreadId) return true;
  const input = Array.isArray(d.input) ? d.input : [];
  return input.some((i) => {
    const t = rec(i).text;
    return typeof t === "string" && t.trimStart().startsWith("[bb message from thread:");
  });
}

/**
 * Whether a front-desk turn answers only the user's side: it has at least one
 * request and none of them came from another thread. A turn started or
 * steered by a `bb thread tell` is unsolicited.
 */
export function solicitedTurn(
  rows: readonly EventRowLike[],
  turnId: string,
  pluginId = "agents",
): boolean {
  const reqs = turnRequests(rows, turnId);
  return reqs.length > 0 && !reqs.some((r) => foreignRequest(r, pluginId));
}

/** Mixed: the plugin's request and foreign input in one turn. */
export function mixedTurn(
  rows: readonly EventRowLike[],
  turnId: string,
  pluginId = "agents",
): boolean {
  const reqs = turnRequests(rows, turnId);
  return (
    reqs.some((r) => requestOrigin(r) === pluginId) && reqs.some((r) => foreignRequest(r, pluginId))
  );
}

/** The turn running now (root, started and not completed), if any. */
export function runningTurn(rows: readonly EventRowLike[]): string | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i] as EventRowLike;
    if (isRootStart(r)) {
      const id = turnIdOf(r);
      if (!id) return null;
      const done = rows.slice(i + 1).some((x) => x.type === "turn/completed" && turnIdOf(x) === id);
      return done ? null : id;
    }
  }
  return null;
}

/** Whether a turn began after `at` (ISO): the thread went on after its failure. */
export function startedAfter(rows: readonly EventRowLike[], at: string): boolean {
  return rows.some(
    (r) => isRootStart(r) && r.createdAt != null && +new Date(r.createdAt) > Date.parse(at),
  );
}

// ----- background tasks (AGT-501) ------------------------------------

/** Rows that start or end a provider background task (a backgrounded command, a monitor). */
export const BACKGROUND_EVENT_TYPES = ["item/started", "item/backgroundTask/completed"] as const;

/** A held turn is published anyway once it has waited this long (a server that never ends). */
export const BACKGROUND_HOLD_MAX_MS = 30 * 60_000;
/** After the last background task ended, the provider's own wake is awaited this long. */
export const BACKGROUND_WAKE_GRACE_MS = 60_000;

const bgItem = (r: EventRowLike): string | null => {
  const item = rec(rec(r.data).item);
  return item.type === "backgroundTask" && typeof item.id === "string" ? item.id : null;
};

/**
 * AGT-501: what to do with a worker turn that ended without a STATUS line.
 * A provider (Claude Code) wakes its thread by itself when a background task
 * ends: a turn that ended while one of its background tasks still ran is
 * interim text («checking again in a minute»), not the work's result.
 * - go: publish it as today;
 * - skip: a later turn of the same work already ended: that one speaks;
 * - hold: keep the work running and the cursor before this turn.
 * `rows` are the turn rows after the cursor, `bg` the background rows after it.
 */
export function backgroundHold(
  rows: readonly EventRowLike[],
  bg: readonly EventRowLike[],
  turn: { turnId: string; seq: number },
  laterOutcome: boolean,
  now: number,
): "go" | "skip" | "hold" {
  const started = new Map<string, number>();
  const ended = new Map<string, EventRowLike>();
  for (const r of bg) {
    const id = bgItem(r);
    if (!id) continue;
    if (r.type === "item/started" && r.seq < turn.seq) started.set(id, r.seq);
    else if (r.type === "item/backgroundTask/completed") ended.set(id, r);
  }
  const openAtEnd = [...started.keys()].filter((id) => {
    const end = ended.get(id);
    return !end || end.seq > turn.seq;
  });
  if (openAtEnd.length === 0) return "go";
  if (laterOutcome) return "skip";
  // A later turn (the provider's wake) is running: it will speak when it ends.
  if (rows.some((r) => isRootStart(r) && r.seq > turn.seq)) return "hold";
  const endRow = rows.find((r) => r.type === "turn/completed" && r.seq === turn.seq);
  const endedAt = msOf(endRow?.createdAt) ?? now;
  if (now - endedAt >= BACKGROUND_HOLD_MAX_MS) return "go";
  const ends = openAtEnd.map((id) => ended.get(id));
  if (ends.some((e) => !e)) return "hold";
  const lastEnd = Math.max(...ends.map((e) => msOf(e?.createdAt) ?? now));
  return now - lastEnd < BACKGROUND_WAKE_GRACE_MS ? "hold" : "go";
}

/** An item/started row of a background task (the other item/started rows are dropped). */
export const isBackgroundStart = (r: EventRowLike): boolean =>
  r.type === "item/started" && bgItem(r) !== null;
