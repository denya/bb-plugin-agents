// Turn tracker (spec 7.4): reduces threads.events.list rows to finished
// root-turn outcomes. Pure; the SDK paging lives in the runtime.

export interface EventRowLike {
  seq: number;
  type: string;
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
}

export const TURN_EVENT_TYPES = [
  "turn/started",
  "turn/completed",
  "item/completed",
  "provider/error",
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
 * not reported; the caller keeps the cursor before it.
 */
export function reduceTurns(rows: readonly EventRowLike[]): TurnOutcome[] {
  const open = new Map<string, { text: string | null; error: string | null }>();
  const outcomes: TurnOutcome[] = [];
  for (const row of rows) {
    const turnId = turnIdOf(row);
    if (!turnId) continue;
    const data = rec(row.data);
    if (row.type === "turn/started") {
      if (data.parentToolCallId !== undefined && data.parentToolCallId !== null) continue;
      open.set(turnId, { text: null, error: null });
      continue;
    }
    const turn = open.get(turnId);
    if (!turn) continue;
    if (row.type === "provider/error") {
      const detail = typeof data.detail === "string" ? data.detail : null;
      const message = typeof data.message === "string" ? data.message : null;
      turn.error = detail ?? message ?? turn.error;
      continue;
    }
    if (row.type === "item/completed") {
      const item = rec(data.item);
      if (item.type !== "agentMessage") continue;
      if (item.parentToolCallId !== undefined && item.parentToolCallId !== null) continue;
      if (typeof item.text === "string") turn.text = item.text;
      continue;
    }
    if (row.type === "turn/completed") {
      open.delete(turnId);
      const status = typeof data.status === "string" ? data.status : "completed";
      if (status === "completed") {
        const text = (turn.text ?? "").trim();
        outcomes.push({
          turnId,
          status: text ? "completed" : "empty",
          text,
          error: null,
          seq: row.seq,
        });
      } else if (status === "interrupted" || status === "cancelled" || status === "stopped") {
        outcomes.push({ turnId, status: "interrupted", text: "", error: null, seq: row.seq });
      } else {
        outcomes.push({
          turnId,
          status: "failed",
          text: "",
          error: errorText(data) ?? turn.error,
          seq: row.seq,
        });
      }
    }
  }
  return outcomes;
}

/** True when the rows contain a root turn that started but did not finish. */
export function hasOpenTurn(rows: readonly EventRowLike[]): boolean {
  const open = new Set<string>();
  for (const row of rows) {
    const id = turnIdOf(row);
    if (!id) continue;
    if (row.type === "turn/started" && rec(row.data).parentToolCallId == null) open.add(id);
    if (row.type === "turn/completed") open.delete(id);
  }
  return open.size > 0;
}

export function hasTurnStarted(rows: readonly EventRowLike[]): boolean {
  return rows.some((r) => r.type === "turn/started");
}

export interface WorkerEnvelope {
  status: "done" | "question" | "failed" | null;
  text: string;
  files: string[];
}

/** Parses the worker result envelope of spec 10.2. */
export function parseEnvelope(raw: string): WorkerEnvelope {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const at = lines.findIndex((l) => /^\s*\**STATUS:/i.test(l));
  if (at < 0) return { status: null, text: raw.trim().slice(0, 2000), files: [] };
  const header = (lines[at] ?? "").replace(/\*/g, "");
  const m = /STATUS:\s*(done|question|failed)\b/i.exec(header);
  const status = m ? ((m[1] ?? "").toLowerCase() as WorkerEnvelope["status"]) : null;
  if (!status) return { status: null, text: raw.trim().slice(0, 2000), files: [] };
  const rest = lines.slice(at + 1);
  const filesAt = rest.findIndex((l) => /^\s*\**FILES:\**\s*$/i.test(l));
  const body = (filesAt < 0 ? rest : rest.slice(0, filesAt)).join("\n").trim();
  const files =
    filesAt < 0
      ? []
      : rest
          .slice(filesAt + 1)
          .map((l) =>
            l
              .trim()
              .replace(/^[-*]\s+/, "")
              .replace(/^`|`$/g, ""),
          )
          .filter((l) => l.length > 0);
  return { status, text: body.slice(0, 2000), files };
}
