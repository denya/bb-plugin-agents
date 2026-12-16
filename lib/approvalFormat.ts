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
