// AGT-519 (D-109): how an approval card's subject reaches the user whole.
//
// A provider's approval card (a command, a tool, a file change) is shown to the
// user as a one-line summary plus its full detail. The summary never cuts a
// word in half and never wraps a multi-line text in inline backticks; the
// detail carries the whole command (up to APPROVAL_INLINE_MAX code points;
// past that the rest is in a private handoff file the card loads on demand).
// Pure: no Node or server imports, the UI shares the type.

/** Longest command or details carried inline on a card (the handoff budget). */
export const APPROVAL_INLINE_MAX = 30_000;
/** Longest command shown in a one-line summary. */
export const APPROVAL_SUMMARY_MAX = 140;
/**
 * Longest command and longest whole card an agent may decide (D-134): 1.5 times the
 * longest command seen. The agent, the code check and the model check all get such a
 * card whole; every window that shows one is derived from these two numbers. A longer
 * card is the user's.
 */
export const CARD_COMMAND_MAX = 6000;
export const CARD_AGENT_MAX = 7000;
/** Longest reason carried on a card. */
const REASON_MAX = 2_000;

/** AGT-651 (D-273): why the plugin/provider escalated an approval card to the user. */
export type ApprovalEscalationCode =
  | "ban" // cardBans or itemBan flagged people / publish / destroy / unsure
  | "too_long" // cardTooLong (D-134: > 6,000 chars command or > 7,000 chars card)
  | "agent_passed" // asking agent or front desk called pass: true
  | "unreadable" // cardBans returned null (truncated or unparseable)
  | "decide_failed" // decideCard failed
  | "provider_gate"; // provider/sandbox paused directly (routine, route, computer, or direct)

export type ApprovalBanKind = "people" | "publish" | "destroy";

export interface ApprovalEscalation {
  code: ApprovalEscalationCode;
  /** Code-detected bans from cardBans (never suppressible by the model). */
  bans?: ApprovalBanKind[];
  /** Short factual note from the plugin (e.g. itemBan reason). */
  note?: string;
}

export interface ApprovalSummary {
  /** Plain-language: what the command/action wants to do (<= 400 chars). */
  what: string;
  /** Plain-language: why user approval is needed (<= 400 chars). */
  why: string;
  /** True when the command exceeded the explainer read cap (head + tail only). */
  partial?: true;
}

export interface ApprovalDetail {
  subjectKind: "command" | "file_change" | "plan" | "tool_use" | "permissions";
  /** The full command (or its first APPROVAL_INLINE_MAX code points when truncated). */
  command?: string;
  /** The tool's name (tool_use). */
  tool?: string;
  /** The working folder the provider gave. */
  cwd?: string;
  /** The subject's other fields, as JSON (up to APPROVAL_INLINE_MAX). */
  details?: string;
  /** The provider's reason. */
  reason?: string;
  /** Code points of the full command (or details). */
  totalChars?: number;
  /** Lines of the full command (or details). */
  totalLines?: number;
  /** The full text is longer than the inline budget: the card loads the rest. */
  truncated?: true;
  /** AGT-651: deterministic plugin-recorded reason this approval reached the user. */
  escalation?: ApprovalEscalation;
  /** AGT-651: plain-language summary generated asynchronously by the check model. */
  summary?: ApprovalSummary;
  /** AGT-651: lifecycle of the async summary generation. */
  summaryState?: "pending" | "ready" | "failed";
}

const BAN_RISK_TEXT: Record<ApprovalBanKind, string> = {
  people: "a message to a person or a payment",
  publish: "a publication",
  destroy: "deleting the user's data",
};

/**
 * AGT-651 (D-273): English plugin fallback text explaining the factual escalation
 * cause when the model summary is pending or failed. Pure: shared with the UI.
 */
export function deterministicEscalationLine(
  escalation?: ApprovalEscalation,
  providerReason?: string,
): string {
  const note = escalation?.note?.trim();
  const bans = escalation?.bans?.length
    ? escalation.bans.map((b) => BAN_RISK_TEXT[b]).join(", ")
    : "";
  switch (escalation?.code) {
    case "too_long":
      return "Command exceeds the automatic review limit (over 6,000 characters), so your approval is required.";
    case "ban":
      if (note) return `Requires your approval: ${clipWords(oneLine(note), 240)}.`;
      if (bans) return `Flagged by safety rules (${bans}) — only you can approve this.`;
      return "Flagged by safety rules — only you can approve this.";
    case "agent_passed":
      return "The agent passed this approval to you to decide.";
    case "unreadable":
      return "The plugin could not safely parse the full command, so your approval is required.";
    case "decide_failed":
      return "The agent could not resolve this approval automatically, so your approval is required.";
    case "provider_gate":
    case undefined: {
      const r = providerReason?.trim();
      if (r) return `Provider requires approval: ${clipWords(oneLine(r), 240)}`;
      return escalation?.code === "provider_gate"
        ? "The provider paused execution and requires your approval."
        : "";
    }
  }
}

/** Code points, never half a surrogate pair. */
function points(text: string): string[] {
  return [...text];
}

/**
 * Cuts to `max` code points at a word boundary, with «…». A token longer than
 * half the window (a URL, a path) is cut inside, still never inside a code point.
 */
export function clipWords(text: string, max: number): string {
  const cps = points(text);
  if (cps.length <= max) return text;
  if (max <= 1) return "…";
  const window = cps.slice(0, max - 1);
  let cut = -1;
  for (let i = window.length - 1; i >= Math.floor(max * 0.5); i--) {
    if (/\s/.test(window[i] as string)) {
      cut = i;
      break;
    }
  }
  const kept = (cut > 0 ? window.slice(0, cut) : window).join("").replace(/\s+$/, "");
  return `${kept}…`;
}

/** One line: every run of whitespace and line breaks becomes one space. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * A CommonMark code span that holds `text` as is: one line, fenced with one
 * backtick more than the longest run inside, padded when it starts or ends
 * with a backtick. Only for one-line summaries.
 */
export function inlineCode(text: string): string {
  const line = oneLine(text);
  const runs = line.match(/`+/g) ?? [];
  const n = runs.reduce((m, r) => Math.max(m, r.length), 0);
  const fence = "`".repeat(n + 1);
  const pad = line.startsWith("`") || line.endsWith("`") ? " " : "";
  return `${fence}${pad}${line}${pad}${fence}`;
}

type Subject = Record<string, unknown> & { kind?: unknown };
interface ApprovalLike {
  payload: { kind: string; subject?: Subject; reason?: unknown };
}

const SUBJECT_KINDS = new Set(["command", "file_change", "plan", "tool_use", "permissions"]);
const OWN_KEYS = ["kind", "command", "cwd", "tool", "itemId", "actions"];

function lineCount(text: string): number {
  return text.split("\n").length;
}

/** The first `max` code points. */
function head(text: string, max: number): string {
  const cps = points(text);
  return cps.length <= max ? text : cps.slice(0, max).join("");
}

/**
 * The card's detail: every field of the subject and the reason. A command (or
 * details) longer than APPROVAL_INLINE_MAX keeps its head inline and returns
 * the whole text as `overflowText`, for a private handoff file.
 */
export function extractApprovalDetail(
  i: ApprovalLike,
): { detail: ApprovalDetail; overflowText?: string } | null {
  const p = i.payload;
  if (p.kind !== "approval" || !p.subject) return null;
  const s = p.subject;
  const kind = typeof s.kind === "string" && SUBJECT_KINDS.has(s.kind) ? s.kind : "permissions";
  const detail: ApprovalDetail = { subjectKind: kind as ApprovalDetail["subjectKind"] };
  let overflowText: string | undefined;
  const rest = Object.fromEntries(Object.entries(s).filter(([k]) => !OWN_KEYS.includes(k)));
  const full =
    typeof s.command === "string" && s.command
      ? { key: "command" as const, text: s.command }
      : Object.keys(rest).length
        ? { key: "details" as const, text: JSON.stringify(rest, null, 2) }
        : null;
  if (typeof s.tool === "string" && s.tool) detail.tool = s.tool;
  if (typeof s.cwd === "string" && s.cwd) detail.cwd = s.cwd;
  if (full) {
    const total = points(full.text).length;
    detail[full.key] = head(full.text, APPROVAL_INLINE_MAX);
    detail.totalChars = total;
    detail.totalLines = lineCount(full.text);
    if (total > APPROVAL_INLINE_MAX) {
      detail.truncated = true;
      overflowText = full.text;
    }
  }
  if (full?.key === "command" && Object.keys(rest).length)
    detail.details = head(JSON.stringify(rest, null, 2), APPROVAL_INLINE_MAX);
  if (typeof p.reason === "string" && p.reason.trim())
    detail.reason = clipWords(p.reason.trim(), REASON_MAX);
  return overflowText ? { detail, overflowText } : { detail };
}

/**
 * The one-line summary of an approval card: what the plugin, the chat line and
 * a push show. Starts with «approval: run » / «approval: use …»; a command is a valid code span cut at a word.
 */
export function approvalSummary(i: ApprovalLike): string {
  const p = i.payload;
  const s = p.subject ?? {};
  if (s.kind === "command" && typeof s.command === "string") {
    const cmd = s.command;
    const lines = lineCount(cmd.trim());
    const chars = points(cmd).length;
    const shown = clipWords(oneLine(cmd), APPROVAL_SUMMARY_MAX);
    const size =
      lines > 1
        ? ` (${lines} lines, ${chars} chars)`
        : chars > APPROVAL_SUMMARY_MAX
          ? ` (${chars} chars)`
          : "";
    return `approval: run ${inlineCode(shown)}${size}`;
  }
  if (s.kind === "file_change") return "approval: change files";
  if (s.kind === "plan") return "approval: a plan";
  if (s.kind === "tool_use") return `approval: use ${oneLine(String(s.tool ?? ""))}`;
  return "approval: permissions";
}
