import { lastSaidLabel, lastWhen } from "../lib/agentOrder.ts";
import type { AgentSummary } from "../lib/ops.ts";

export function LastReplyDate({
  agent,
  compact = false,
}: {
  agent: AgentSummary;
  compact?: boolean;
}) {
  const when = lastWhen(agent.lastAt);
  if (!when || !agent.lastAt) return null;
  const said = lastSaidLabel(agent.previewFrom);
  return (
    <time
      dateTime={agent.lastAt}
      title={`${said.full}: ${when.full}`}
      className={`shrink-0 whitespace-nowrap text-[11px] tabular-nums ${agent.unread ? "text-ring" : "text-muted-foreground"}`}
    >
      <span aria-hidden="true">{compact ? when.compact : `${said.short}${when.short}`}</span>
      <span className="sr-only">
        {said.full}: {when.full}
      </span>
    </time>
  );
}

export function WorkCompletedDate({
  agent,
  compact = false,
}: {
  agent: AgentSummary;
  compact?: boolean;
}) {
  const at = agent.lastWorkCompletedAt;
  if (!at || (agent.lastAt && Date.parse(at) <= Date.parse(agent.lastAt))) return null;
  const when = lastWhen(at);
  if (!when) return null;
  return (
    <time
      dateTime={at}
      title={`Work completed: ${when.full}`}
      className={
        compact
          ? "mt-[1px] block text-[10.5px] leading-[14px] tabular-nums text-muted-foreground"
          : "block text-[11px] tabular-nums leading-4 text-muted-foreground"
      }
    >
      <span aria-hidden="true">
        {compact ? `✓ Work · ${when.compact}` : `Work completed · ${when.short}`}
      </span>
      <span className="sr-only">Work completed: {when.full}</span>
    </time>
  );
}
