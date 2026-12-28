// AGT-496 (D-097): a question with answer buttons. A tap posts to the plugin's
// local HTTP route (never an RPC): one tap per card, on any device.
// AGT-504 (D-100): a worker's question also takes a typed answer in the card's
// own field (no options: the field alone); it goes to the work by id, like a tap.
// AGT-506: every open card has ✕ «Don't answer» and «Later»; a put-off card
// shows until when, and its buttons still work.
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { type ApprovalDetail, deterministicEscalationLine } from "../lib/approvalFormat.ts";
import type { CHAT_LABELS } from "../lib/chatLanguage.ts";
import type { ChoiceView } from "../lib/types.ts";
import { timeLabel } from "./format.ts";

type Labels = (typeof CHAT_LABELS)["choice"];

type Pick = number | { text: string } | "dismiss" | "later";

/** A tap on an option, a typed answer (AGT-504), or ✕ «dismiss» / «later» (AGT-506). */
export async function postTap(
  slug: string,
  choiceId: string,
  pick: Pick,
): Promise<{ ok: boolean; error?: string }> {
  const res = await fetch("/api/v1/plugins/agents/http/choice", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      typeof pick === "number"
        ? { slug, choiceId, option: pick }
        : typeof pick === "string"
          ? { slug, choiceId, act: pick }
          : { slug, choiceId, ...pick },
    ),
  });
  const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
  return { ok: res.ok && !!body?.ok, ...(body?.error ? { error: body.error } : {}) };
}

/** AGT-519: a short command is shown whole at once; a longer one folds. */
const SHORT_CHARS = 300;
const SHORT_LINES = 6;

/** Thousands apart with a no-break space: 2 614 → «2 614». */
function groupNumber(n: number): string {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, "\u00a0");
}

/** The first `lines` lines and at most `chars` code points, cut at a line or word. */
function previewOf(text: string, lines: number, chars: number): string {
  const head = text.split("\n").slice(0, lines).join("\n");
  const cps = [...head];
  if (cps.length <= chars) return head;
  const cut = cps.slice(0, chars).join("");
  const at = Math.max(cut.lastIndexOf("\n"), cut.lastIndexOf(" "));
  return at > chars / 2 ? cut.slice(0, at) : cut;
}

/** The whole command of a truncated card, loaded from the plugin (POST: Origin is checked). */
async function loadFull(
  slug: string,
  choiceId: string,
): Promise<{ ok: true; command: string } | { ok: false; expired: boolean }> {
  try {
    const res = await fetch("/api/v1/plugins/agents/http/choice-detail", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug, choiceId }),
    });
    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      command?: string;
      expired?: boolean;
    } | null;
    if (res.ok && body?.ok && typeof body.command === "string")
      return { ok: true, command: body.command };
    return { ok: false, expired: !!body?.expired };
  } catch {
    return { ok: false, expired: false };
  }
}

/**
 * AGT-651 (D-273): plain-language approval explanation block ("What it does" +
 * "Why your approval is needed") plus independent plugin-controlled risk and
 * partial-read warnings. Shared by ChoiceCard and CardAsk.
 */
export function ApprovalSummaryBlock({
  detail,
  labels,
}: {
  detail: ApprovalDetail;
  labels: Labels;
}) {
  const body = detail.command ?? detail.details ?? "";
  const lines = detail.totalLines ?? (body ? body.split("\n").length : 0);
  const hasSummary = !!detail.summary;
  const banRisks = detail.escalation?.bans?.length
    ? detail.escalation.bans.map((b) => labels.bans[b]).join(", ")
    : "";
  const escalationLine = deterministicEscalationLine(detail.escalation, detail.reason);

  if (hasSummary) {
    return (
      <div
        className="flex min-w-0 max-w-full flex-col gap-1.5 rounded-md border border-border/70 bg-muted/30 p-2.5 text-sm"
        data-approval-summary="ready"
      >
        <div className="min-w-0 break-words">
          <span className="font-medium text-muted-foreground">{labels.whatLabel}</span>{" "}
          <span className="whitespace-pre-wrap text-foreground">{detail.summary?.what}</span>
        </div>
        <div className="min-w-0 break-words">
          <span className="font-medium text-muted-foreground">{labels.whyLabel}</span>{" "}
          <span className="whitespace-pre-wrap text-foreground">{detail.summary?.why}</span>
        </div>
        {banRisks ? (
          <div
            className="min-w-0 break-words text-xs font-medium text-warning-text"
            data-approval-risk=""
          >
            {labels.detectedRisk(banRisks)}
          </div>
        ) : null}
        {detail.summary?.partial ? (
          <div
            className="min-w-0 break-words text-xs font-medium text-warning-text"
            data-approval-partial=""
          >
            {labels.summaryPartial(groupNumber(lines))}
          </div>
        ) : null}
      </div>
    );
  }
  if (detail.summaryState === "pending" || detail.summaryState === "failed" || banRisks) {
    return (
      <div
        className="flex min-w-0 max-w-full flex-col gap-1"
        data-approval-summary={detail.summaryState ?? "none"}
      >
        {detail.summaryState === "pending" ? (
          <div className="min-w-0 break-words text-xs text-muted-foreground">
            {labels.summarizing}
          </div>
        ) : detail.summaryState === "failed" ? (
          <div className="min-w-0 break-words text-xs font-medium text-warning-text">
            {labels.summaryFailed}
          </div>
        ) : null}
        {escalationLine &&
        (detail.summaryState === "pending" || detail.summaryState === "failed") ? (
          <div className="min-w-0 break-words text-xs text-muted-foreground">{escalationLine}</div>
        ) : null}
        {banRisks ? (
          <div
            className="min-w-0 break-words text-xs font-medium text-warning-text"
            data-approval-risk=""
          >
            {labels.detectedRisk(banRisks)}
          </div>
        ) : null}
      </div>
    );
  }
  return null;
}

/**
 * AGT-519 (D-109): what an approval card approves, before and after the tap.
 * The command is a plain text node in <pre><code>, never Markdown: backticks,
 * fences and blank lines show as they are. Wraps at phone width.
 */
export function ApprovalDetailBlock({
  slug,
  choiceId,
  detail,
  open,
  labels,
}: {
  slug: string;
  choiceId: string;
  detail: ApprovalDetail;
  /** The card is still open (a longer preview). */
  open: boolean;
  labels: Labels;
}) {
  const [expanded, setExpanded] = useState(false);
  const [full, setFull] = useState<string | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "expired">("idle");
  const [copied, setCopied] = useState(false);
  const body = detail.command ?? detail.details ?? "";
  const chars = detail.totalChars ?? [...body].length;
  const lines = detail.totalLines ?? body.split("\n").length;
  const short = !detail.truncated && chars <= SHORT_CHARS && lines <= SHORT_LINES;
  const preview = open ? previewOf(body, SHORT_LINES, SHORT_CHARS) : previewOf(body, 3, 180);
  const whole = full ?? body;
  const shown = short || expanded ? whole : preview;
  const cut = !short && !expanded;
  const size = labels.size(groupNumber(chars), lines);
  const fetchFull = async (): Promise<string> => {
    if (!detail.truncated || full !== null) return whole;
    setState("loading");
    const out = await loadFull(slug, choiceId);
    if (out.ok) {
      setFull(out.command);
      setState("idle");
      return out.command;
    }
    setState(out.expired ? "expired" : "idle");
    return body;
  };
  const copy = async () => {
    const text = await fetchFull();
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // No clipboard access (an insecure origin): the text is selectable.
    }
  };
  const hasSummary = !!detail.summary;
  const showRawBlock = !hasSummary || expanded;
  const showToggle = hasSummary ? !!body : !short;
  const tapTarget = "[@media(pointer:coarse)]:min-h-11";
  return (
    <div className="flex min-w-0 max-w-full flex-col gap-1.5" data-approval-detail="">
      <ApprovalSummaryBlock detail={detail} labels={labels} />
      {showRawBlock || !body ? (
        <>
          {detail.tool ? (
            <div className="break-all font-mono text-[11px] text-muted-foreground">
              {detail.tool}
            </div>
          ) : null}
          {body ? (
            <pre
              className={`m-0 min-w-0 max-w-full whitespace-pre-wrap rounded-md border border-border bg-muted/50 p-2.5 font-mono text-xs leading-5 [overflow-wrap:anywhere] ${expanded ? "max-h-[360px] overflow-y-auto" : ""}`}
            >
              <code>
                {shown}
                {cut && shown.length < body.length ? "…" : ""}
              </code>
            </pre>
          ) : null}
          {detail.cwd ? (
            <div className="break-all font-mono text-[11px] text-muted-foreground">
              {labels.cwd} {detail.cwd}
            </div>
          ) : null}
          {detail.reason ? (
            <div className="whitespace-pre-wrap break-words text-xs text-muted-foreground">
              {labels.reason} {detail.reason}
            </div>
          ) : null}
        </>
      ) : null}
      {state === "loading" ? (
        <div className="text-xs text-muted-foreground">{labels.loading}</div>
      ) : state === "expired" ? (
        <div className="text-xs text-muted-foreground">{labels.expired}</div>
      ) : null}
      {body ? (
        <div className="flex min-w-0 flex-wrap gap-2">
          {showToggle ? (
            <Button
              size="sm"
              variant="outline"
              className={`h-auto min-h-9 max-w-full whitespace-normal break-words py-1.5 text-left ${tapTarget}`}
              aria-expanded={expanded}
              onClick={() => {
                if (expanded) setExpanded(false);
                else {
                  setExpanded(true);
                  void fetchFull();
                }
              }}
            >
              {expanded
                ? labels.hideFull
                : hasSummary
                  ? labels.showCommand(size)
                  : labels.showFull(size)}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            className={`min-h-9 text-muted-foreground ${tapTarget}`}
            onClick={() => void copy()}
          >
            {copied ? labels.copied : labels.copy}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function ChoiceCard({
  slug,
  choice,
  labels,
  showQuestion,
  inThread = false,
  onOther,
  onError,
}: {
  slug: string;
  choice: ChoiceView;
  labels: Labels;
  /** The entry above does not show the question text itself. */
  showQuestion: boolean;
  /** AGT-557: over the thread itself, whose message box takes any other answer. */
  inThread?: boolean;
  /** «Other…»: a typed reply to this card (a desk's own card). */
  onOther: () => void;
  onError: (text: string) => void;
}) {
  const [busy, setBusy] = useState<number | "dismiss" | "later" | null>(null);
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState("");
  const open = choice.state === "open" && busy === null;
  const picked =
    choice.chosen && choice.chosen.option >= 0 ? choice.options[choice.chosen.option] : undefined;
  // AGT-504 4.5: a card shown here for another agent's question answers to that agent.
  const owner = choice.owner ?? slug;
  // AGT-506: put off until then; the buttons still work.
  const later =
    choice.state === "open" && !!choice.laterUntil && Date.parse(choice.laterUntil) > Date.now();
  const send = async (pick: Pick) => {
    setBusy(typeof pick === "number" || typeof pick === "string" ? pick : -1);
    try {
      const out = await postTap(owner, choice.id, pick);
      if (!out.ok) onError(out.error ?? labels.taken);
      else if (typeof pick === "object") setText("");
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };
  // AGT-564: the plugin's own two buttons of an approval.
  const approvalLabel = (label: string) =>
    !choice.detail
      ? label
      : label === "Allow"
        ? labels.approval.allow
        : label === "Deny"
          ? labels.approval.deny
          : label;
  const field = choice.typed && (writing || choice.options.length === 0);
  const tapTarget = "[@media(pointer:coarse)]:min-h-11";
  const isOpen = choice.state === "open";
  // AGT-506: with nothing to show above the buttons, ✕ sits at the end of their
  // row instead of a row of its own (an empty band at the card's top).
  const headRow = !!choice.head || (isOpen && (showQuestion || later));
  const dismissButton = (
    <Button
      size="icon"
      variant="ghost"
      // Negative margins: the 32/44 px tap target does not make the head row taller.
      className={`${headRow ? "-my-1.5 [@media(pointer:coarse)]:-my-3" : "-mr-2"} size-8 shrink-0 text-muted-foreground [@media(pointer:coarse)]:size-11`}
      aria-label={labels.dismiss}
      disabled={!open}
      onClick={() => void send("dismiss")}
    >
      ✕
    </Button>
  );
  return (
    <div
      className="mt-1 flex max-w-full flex-col gap-2 rounded-lg border border-border px-3 py-2 text-sm"
      data-choice={choice.id}
    >
      {headRow ? (
        <div className="-mr-2 -mt-1 flex min-w-0 items-start gap-2">
          <div className="min-w-0 flex-1 pt-1">
            {choice.head ? (
              <div
                className={`truncate text-xs font-medium ${isOpen ? "text-warning-text" : "text-muted-foreground"}`}
              >
                {choice.head}
              </div>
            ) : null}
            {isOpen && showQuestion ? (
              <div className="whitespace-pre-wrap break-words">{choice.question}</div>
            ) : null}
            {later ? (
              <div className="text-xs text-muted-foreground">
                {labels.laterUntil(timeLabel(choice.laterUntil ?? ""))}
              </div>
            ) : null}
          </div>
          {isOpen ? dismissButton : null}
        </div>
      ) : null}
      {!isOpen && showQuestion ? (
        <div className="whitespace-pre-wrap break-words">{choice.question}</div>
      ) : null}
      {choice.detail ? (
        <ApprovalDetailBlock
          slug={owner}
          choiceId={choice.id}
          detail={choice.detail}
          open={isOpen}
          labels={labels}
        />
      ) : null}
      {choice.action ? (
        <div className="break-words text-sm text-foreground">
          <span className="text-xs text-muted-foreground">{labels.action}</span> {choice.action}
        </div>
      ) : null}
      {isOpen ? (
        <>
          <div className="flex min-w-0 items-start gap-2">
            {/* Without a head row the ✕ sits to the right of the buttons, so on a
              phone it never wraps onto a row of its own (AGT-506). */}
            <div className="flex min-w-0 flex-1 flex-wrap gap-2">
              {choice.options.map((o, i) => (
                <Button
                  key={i}
                  size="sm"
                  variant={o.consent || i === 0 ? "default" : "outline"}
                  // A long label wraps: the button grows with it (size sm is a fixed h-8).
                  className={`h-auto min-h-9 max-w-full whitespace-normal break-words py-2 text-left ${tapTarget}`}
                  disabled={!open}
                  onClick={() => void send(i)}
                >
                  {approvalLabel(o.label)}
                </Button>
              ))}
              {field || inThread ? null : (
                <Button
                  size="sm"
                  variant="ghost"
                  className={`min-h-9 ${tapTarget}`}
                  disabled={!open}
                  onClick={() => (choice.typed ? setWriting(true) : onOther())}
                >
                  {choice.options.length ? labels.other : labels.reply}
                </Button>
              )}
              {later || inThread ? null : (
                <Button
                  size="sm"
                  variant="ghost"
                  className={`min-h-9 text-muted-foreground ${tapTarget}`}
                  disabled={!open}
                  onClick={() => void send("later")}
                >
                  {labels.later}
                </Button>
              )}
            </div>
            {headRow ? null : dismissButton}
          </div>
          {field ? (
            <form
              className="flex min-w-0 items-end gap-2"
              onSubmit={(ev) => {
                ev.preventDefault();
                if (text.trim()) void send({ text: text.trim() });
              }}
            >
              <textarea
                // biome-ignore lint/a11y/noAutofocus: opened by the user's own tap on «Other…»
                autoFocus={writing}
                rows={1}
                value={text}
                maxLength={4000}
                disabled={!open}
                placeholder={labels.placeholder}
                aria-label={labels.placeholder}
                onChange={(ev) => setText(ev.target.value)}
                onKeyDown={(ev) => {
                  if (ev.key === "Enter" && !ev.shiftKey && !ev.nativeEvent.isComposing) {
                    ev.preventDefault();
                    if (text.trim()) void send({ text: text.trim() });
                  }
                }}
                className={`min-h-9 min-w-0 flex-1 resize-none rounded-md border border-input bg-transparent px-2 py-1.5 text-base outline-none focus-visible:ring-2 focus-visible:ring-ring sm:text-sm ${tapTarget}`}
              />
              <Button
                type="submit"
                size="sm"
                className={`min-h-9 shrink-0 ${tapTarget}`}
                disabled={!open || !text.trim()}
              >
                {labels.send}
              </Button>
            </form>
          ) : null}
        </>
      ) : (
        <div className="break-words text-xs text-muted-foreground">
          {choice.state === "chosen" && picked
            ? `${labels.chosen(approvalLabel(picked.label))} · ${timeLabel(choice.chosen?.at ?? "")}`
            : choice.state === "dismissed"
              ? labels.dismissed
              : choice.state === "answered-in-text"
                ? choice.text
                  ? `${labels.answered(choice.text.length > 200 ? `${choice.text.slice(0, 200)}…` : choice.text)} · ${timeLabel(choice.chosen?.at ?? "")}`
                  : labels.text
                : choice.closedBy?.how === "work"
                  ? labels.work
                  : labels.closed}
        </div>
      )}
    </div>
  );
}
