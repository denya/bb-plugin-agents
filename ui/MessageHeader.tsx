// AGT-501 (D-098): one header line per message in an agent's chat, hung on the
// right: title · suffix · extra · ⋯ · run time · › · time. The time is always
// last, so the times of all messages line up on the right edge; the arrow sits
// just left of it (an empty slot of the same width when there is no thread).
// The worker's model and matter show on hover (title attribute) and, where
// there is no hover (iPhone), on a tap of the title as one line under it.
import { type ReactNode, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { timeLabel } from "./format.ts";

/**
 * Title colours. `text-brand` compiles to nothing in the plugin's Tailwind
 * pass, so work titles take `text-ring` (BB's accent; readable in both themes).
 */
export const HEADER_TONE = {
  work: "text-ring",
  desk: "text-muted-foreground",
  peer: "text-foreground/80",
  warning: "text-warning-text",
} as const;

export type HeaderTone = keyof typeof HEADER_TONE;

/** «2s», «4 min», «1.2 h». */
export function runTime(ms: number | undefined): string {
  if (ms === undefined) return "";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.round(m / 6) / 10} h`;
}

const ARROW =
  "-my-1 flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)_and_(pointer:coarse)]:-my-2.5 [@media(hover:none)_and_(pointer:coarse)]:size-11";

/** The arrow that opens a thread or chat; without `open`, an empty slot of its width. */
export function OpenArrow({ open }: { open?: { label: string; onOpen: () => void } | undefined }) {
  if (!open) return <span aria-hidden className="size-6 shrink-0" />;
  return (
    <button
      type="button"
      aria-label={open.label}
      title={open.label}
      onClick={open.onOpen}
      className={ARROW}
    >
      <Icon name="ChevronRight" className="size-3.5" aria-hidden />
    </button>
  );
}

/** The time at the right edge; the full date and time on hover. */
export function TimeStamp({ ts }: { ts: string }) {
  return (
    <span className="shrink-0 tabular-nums" title={new Date(ts).toLocaleString()}>
      {timeLabel(ts)}
    </span>
  );
}

export interface MessageHeaderProps {
  title: string;
  tone: HeaderTone;
  /** «· failed», «· reply to check», «— needs you: …» */
  suffix?: string | undefined;
  /** The suffix in red: a failed work. */
  failed?: boolean | undefined;
  /** Star mark, avatar or a status icon before the title. */
  lead?: ReactNode;
  /** Model, matter…: a tooltip on the title, and one line on a tap of it. */
  details?: readonly string[] | undefined;
  ranMs?: number | undefined;
  ts: string;
  open?: { label: string; onOpen: () => void } | undefined;
  /** The ⋯ menu, where the work can be managed. */
  menu?: ReactNode;
  /** «closed», Stop, Retry, Take back, Show… */
  extra?: ReactNode;
  /** Shows the detail line from the start (tests). */
  expanded?: boolean | undefined;
}

export function MessageHeader(props: MessageHeaderProps) {
  const [shown, setShown] = useState(props.expanded ?? false);
  return <MessageHeaderView {...props} shown={shown} onToggle={() => setShown((v) => !v)} />;
}

/** Stateless body of MessageHeader (rendered directly in tests). */
export function MessageHeaderView({
  title,
  tone,
  suffix,
  failed,
  lead,
  details,
  ranMs,
  ts,
  open,
  menu,
  extra,
  shown,
  onToggle,
}: MessageHeaderProps & { shown: boolean; onToggle: () => void }) {
  const info = (details ?? []).filter(Boolean);
  const tip = info.join(" · ");
  const titleText = (
    <>
      <span className={`truncate font-medium ${HEADER_TONE[tone]}`}>{title}</span>
      {suffix ? (
        <span
          className={`shrink-0 whitespace-nowrap ${failed ? "text-destructive-text" : tone === "warning" ? "text-warning-text" : ""}`}
        >
          {suffix}
        </span>
      ) : null}
    </>
  );
  return (
    <div data-agents-header="">
      <div className="flex min-h-6 min-w-0 items-center justify-end gap-1.5 text-xs text-muted-foreground">
        {lead}
        {info.length ? (
          <button
            type="button"
            aria-expanded={shown}
            title={tip}
            onClick={onToggle}
            className="flex min-w-0 items-center gap-1 rounded text-right hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {titleText}
          </button>
        ) : (
          <span className="flex min-w-0 items-center gap-1 text-right">{titleText}</span>
        )}
        {extra}
        {menu}
        {ranMs !== undefined ? (
          <span className="shrink-0 tabular-nums">{runTime(ranMs)}</span>
        ) : null}
        <OpenArrow open={open} />
        <TimeStamp ts={ts} />
      </div>
      {shown && info.length ? (
        <div
          className="text-right text-xs break-words text-muted-foreground"
          data-agents-header-details=""
        >
          <div>{title}</div>
          <div>{tip}</div>
        </div>
      ) : null}
    </div>
  );
}
