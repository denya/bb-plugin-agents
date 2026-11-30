// The overview: the Agents tab's root (the house) on every width. One row per live
// agent, in the user's sections, ordered as the sidebar (setting
// agentListOrder, lib/agentOrder.ts): who waits on the user, what is running,
// unread, the last line and its time. A tap opens the agent; the tab opens
// this list again.

import { useState } from "react";
import { type ListOrder, lastWhen, sortAgents } from "../lib/agentOrder.ts";
import type { AgentSummary } from "../lib/ops.ts";
import { waitingLabel } from "../lib/waiting.ts";
import { Avatar } from "./Avatar.tsx";
import { HiddenThreadRows, ShowHiddenToggle } from "./HiddenThreads.tsx";
import { useHiddenThreads, useShowHidden } from "./shared.ts";
import { UnreadMark } from "./UnreadMark.tsx";

interface SectionView {
  id: string;
  name: string;
}

function OverviewRow({ agent, onOpen }: { agent: AgentSummary; onOpen: () => void }) {
  const when = lastWhen(agent.lastAt);
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full min-w-0 items-center gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-state-hover active:bg-state-active"
    >
      <Avatar
        slug={agent.slug}
        name={agent.name}
        avatar={agent.avatar}
        size={40}
        activity={agent.activity}
      />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-baseline gap-2">
          <span
            className={`min-w-0 flex-1 truncate text-[15px] leading-5 ${agent.unread ? "font-semibold" : "font-medium"}`}
          >
            {agent.name}
          </span>
          {when ? (
            <span
              title={when.full}
              className={`shrink-0 text-xs tabular-nums ${agent.unread ? "text-ring" : "text-muted-foreground"}`}
            >
              {when.short}
            </span>
          ) : null}
        </span>
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5">
          {agent.needsYou > 0 ? (
            <span
              title={waitingLabel(agent.waiting)}
              className="shrink-0 rounded-full bg-warning/20 px-1.5 text-[11px] font-medium leading-5 text-warning-text"
            >
              {agent.needsYou} wait{agent.needsYou === 1 ? "s" : ""} on you
            </span>
          ) : null}
          {agent.running > 0 ? (
            <span className="shrink-0 rounded-full bg-muted px-1.5 text-[11px] leading-5 text-muted-foreground">
              {agent.running} working
            </span>
          ) : null}
          <span
            className={`min-w-0 flex-1 truncate text-[13px] leading-5 ${agent.unread ? "text-foreground" : "text-muted-foreground"}`}
          >
            {agent.lastLine || agent.role || " "}
          </span>
          <UnreadMark unreadCount={agent.unreadCount} />
        </span>
      </span>
    </button>
  );
}

export function AgentsOverview({
  agents,
  sections,
  order,
  onOpen,
}: {
  agents: readonly AgentSummary[];
  sections: readonly SectionView[];
  order: ListOrder;
  onOpen: (slug: string) => void;
}) {
  const [showArchived, setShowArchived] = useState(false);
  const showHidden = useShowHidden();
  const hidden = useHiddenThreads(showHidden).data;
  const live = sortAgents(
    agents.filter((a) => !a.archived),
    order,
  );
  const archived = agents.filter((a) => a.archived);
  const known = new Set(sections.map((s) => s.id));
  const groups = [
    ...sections.map((s) => ({
      id: s.id,
      name: s.name,
      agents: live.filter((a) => a.sectionId === s.id),
    })),
    {
      id: "",
      name: sections.length ? "Unassigned" : "",
      agents: live.filter((a) => !a.sectionId || !known.has(a.sectionId)),
    },
  ].filter((g) => g.agents.length > 0);
  const needs = live.reduce((n, a) => n + a.needsYou, 0);
  const running = live.reduce((n, a) => n + a.running, 0);
  const summary = [
    needs ? `${needs} wait${needs === 1 ? "s" : ""} on you` : "",
    running ? `${running} working` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="h-full min-h-0 overflow-y-auto overflow-x-hidden">
      <div className="mx-auto w-full max-w-xl px-1 pb-[calc(1rem+var(--bb-content-bottom-inset,env(safe-area-inset-bottom)))] pt-2">
        <div className="flex min-w-0 items-center gap-2 px-1 pb-1">
          <p className="min-w-0 flex-1 truncate px-2 text-xs text-muted-foreground">{summary}</p>
          <ShowHiddenToggle className="h-8 shrink-0" />
        </div>
        {groups.map((g) => (
          <section key={g.id || "other"} className="pb-2">
            {g.name ? (
              <h3 className="px-3 pb-1 pt-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {g.name}
              </h3>
            ) : null}
            {g.agents.map((a) => (
              <div key={a.slug}>
                <OverviewRow agent={a} onOpen={() => onOpen(a.slug)} />
                {showHidden && hidden?.[a.slug] ? (
                  <HiddenThreadRows
                    rows={hidden[a.slug]?.rows ?? []}
                    total={hidden[a.slug]?.total ?? 0}
                    roomy
                  />
                ) : null}
              </div>
            ))}
          </section>
        ))}
        <button
          type="button"
          onClick={() => onOpen("new")}
          className="mx-3 mt-2 flex h-11 w-[calc(100%-1.5rem)] items-center justify-center rounded-xl border border-dashed border-border text-sm text-muted-foreground hover:bg-state-hover"
        >
          New agent
        </button>
        {archived.length > 0 ? (
          <section className="pt-3">
            <button
              type="button"
              className="px-3 py-2 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => setShowArchived(!showArchived)}
              aria-expanded={showArchived}
            >
              Archived · {archived.length}
            </button>
            {showArchived
              ? archived.map((a) => (
                  <OverviewRow key={a.slug} agent={a} onOpen={() => onOpen(a.slug)} />
                ))
              : null}
          </section>
        ) : null}
      </div>
    </div>
  );
}
