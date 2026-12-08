import { lastWhen } from "../lib/agentOrder.ts";
import type { AgentSummary } from "../lib/ops.ts";

export function LastReplyDate({ agent }: { agent: AgentSummary }) {
  const when = lastWhen(agent.lastAt);
  if (!when || !agent.lastAt) return null;
  return (
    <time
      dateTime={agent.lastAt}
      title={`Last reply to you: ${when.full}`}
      className={`shrink-0 whitespace-nowrap text-[11px] tabular-nums ${agent.unread ? "text-ring" : "text-muted-foreground"}`}
    >
      <span aria-hidden="true">Reply · {when.short}</span>
      <span className="sr-only">Last reply to you: {when.full}</span>
    </time>
  );
}

export function WorkCompletedDate({ agent }: { agent: AgentSummary }) {
  const at = agent.lastWorkCompletedAt;
  if (!at || (agent.lastAt && Date.parse(at) <= Date.parse(agent.lastAt))) return null;
  const when = lastWhen(at);
  if (!when) return null;
  return (
    <time
      dateTime={at}
      title={`Work completed: ${when.full}`}
      className="block text-[11px] tabular-nums leading-4 text-muted-foreground"
    >
      <span aria-hidden="true">Work completed · {when.short}</span>
      <span className="sr-only">Work completed: {when.full}</span>
    </time>
  );
}
