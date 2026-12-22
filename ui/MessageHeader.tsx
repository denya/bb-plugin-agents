// AGT-501 (D-098, Denis 10.12 second pass): one header line per message in an
// agent's chat, hung on the right: title › · suffix · extra · run time · time.
// The time is always last, so the times of all messages line up on the right
// edge. A click on the (blue) title opens the thread; the «›» right after the
// title says so. No separate arrow and no ⋯ menu. The worker's model and
// matter show on hover anywhere on the line.
import type { ReactNode } from "react";
import { Icon } from "@/components/ui/icon";
import { timeLabel } from "./format.ts";

/**
 * Title colours. `text-brand` compiles to nothing in the plugin's Tailwind
 * pass. `text-ring` is the theme's --primary: blue in some themes but grey in
 * BB's default one (82% in dark, next to the 78% grey of «Front desk»), so work
 * titles take BB's own timeline blue (--timeline-accent, light and dark).
 */
export const HEADER_TONE = {
  work: "text-(--timeline-accent)",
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
  /** Model, matter…: a tooltip on the whole line. */
  details?: readonly string[] | undefined;
  ranMs?: number | undefined;
  ts: string;
  /** AGT-600: the work the user replied to when this one began. */
  tie?: string | undefined;
  /** A click on the title opens this thread or chat. */
  open?: { label: string; onOpen: () => void } | undefined;
  /** «closed», Retry, Take back, Show… */
  extra?: ReactNode;
}

/** AGT-600: «In reply to «A»», a line of its own so a phone keeps the title above it whole. */
export function TieLine({ to, align = "right" }: { to: string; align?: "left" | "right" }) {
  return (
    <p
      data-agents-tie=""
      title={`In reply to «${to}»`}
      className={`min-w-0 truncate text-xs text-muted-foreground ${align === "right" ? "text-right" : ""}`}
    >
      In reply to «{to}»
    </p>
  );
}

export function MessageHeader({
  title,
  tone,
  suffix,
  failed,
  lead,
  details,
  ranMs,
  ts,
  tie,
  open,
  extra,
}: MessageHeaderProps) {
  const tip = (details ?? []).filter(Boolean).join(" · ");
  const name = <span className={`truncate font-medium ${HEADER_TONE[tone]}`}>{title}</span>;
  const line = (
    <div
      data-agents-header=""
      title={tip || undefined}
      className="flex min-h-6 min-w-0 items-center justify-end gap-1.5 text-xs text-muted-foreground"
    >
      {lead}
      {open ? (
        <button
          type="button"
          aria-label={open.label}
          onClick={open.onOpen}
          className={`flex min-w-0 items-center gap-0.5 rounded text-right hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)_and_(pointer:coarse)]:-my-2.5 [@media(hover:none)_and_(pointer:coarse)]:py-2.5 ${HEADER_TONE[tone]}`}
        >
          {name}
          <Icon name="ChevronRight" className="size-3.5 shrink-0" aria-hidden />
        </button>
      ) : (
        <span className="flex min-w-0 items-center text-right">{name}</span>
      )}
      {suffix ? (
        <span
          className={`shrink-0 whitespace-nowrap ${failed ? "text-destructive-text" : tone === "warning" ? "text-warning-text" : ""}`}
        >
          {suffix}
        </span>
      ) : null}
      {extra}
      {ranMs !== undefined ? <span className="shrink-0 tabular-nums">{runTime(ranMs)}</span> : null}
      <TimeStamp ts={ts} />
    </div>
  );
  if (!tie) return line;
  return (
    <div className="min-w-0">
      {line}
      <TieLine to={tie} />
    </div>
  );
}
