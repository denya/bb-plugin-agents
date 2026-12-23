// The overview: the Agents tab's root (the house) on every width. One row per live
// agent, in the user's sections, ordered as the sidebar (setting
// agentListOrder, lib/agentOrder.ts): who waits on the user, what is running,
// unread, the last line and its time. A tap opens the agent; the tab opens
// this list again. A long press on a phone (a right-click on a wide screen)
// opens the agent's menu, as in the sidebar (B-093), without «New section…».
// Above the agents: one row that opens the list of their work and the small
// settings (AGT-627, ui/HouseBar.tsx). Nothing on the first screen stops anything.
// AGT-16: in manual order a row drags to a new place (a finger holds first)
// or moves with Alt+ArrowUp/Down, as in the sidebar (ui/listDrag.ts).

import { type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import { type ListOrder, previewText, sortAgents } from "../lib/agentOrder.ts";
import type { WorkRow } from "../lib/houseWorks.ts";
import type { AgentSummary } from "../lib/ops.ts";
import {
  applyMove,
  type DropAt,
  type Group,
  isNoop,
  positionIn,
  stepTarget,
} from "../lib/reorder.ts";
import { workCountLabel } from "../lib/runningBar.ts";
import { waitingLabel } from "../lib/waiting.ts";
import { LastReplyDate, WorkCompletedDate } from "./AgentActivityDates.tsx";
import {
  AgentMenuArea,
  AgentMenuContent,
  type AgentMenuProps,
  DropdownMenu,
  DropdownMenuTrigger,
} from "./AgentMenu.tsx";
import { RoutinesWaitLine } from "./AllRoutines.tsx";
import { AllStarred } from "./AllStarred.tsx";
import { AllThreads } from "./AllThreads.tsx";
import { Avatar } from "./Avatar.tsx";
import { DeletedBanner } from "./DeletedBanner.tsx";
import { HouseBar } from "./HouseBar.tsx";
import { useListDrag } from "./listDrag.ts";
import { ThreadsByAgent } from "./ThreadsByAgent.tsx";
import { UnreadMark } from "./UnreadMark.tsx";
import { WorkingMark } from "./WorkingMark.tsx";

interface SectionView {
  id: string;
  name: string;
}

export interface OverviewActions {
  /** AGT-133: the emergency pause for all agents. */
  pauseAll: (on: boolean) => void;
  /** AGT-360: the plugin setting «Stop all probes». */
  stopProbes: (on: boolean) => void;
  move: (slug: string, sectionId: string | null) => void;
  /** AGT-16: a drag or keyboard move; settles once the list has reloaded. */
  reorder: (slug: string, at: DropAt) => Promise<void>;
  archive: (slug: string) => void;
  markRead: (slug: string) => void;
}

/** A live agent's row with its menu: long press on a phone, right-click on a wide screen. */
function MenuRow({
  agent,
  sections,
  actions,
  onOpen,
  rowRef,
  lifted,
  reorderable,
  onKeyMove,
  onLongPress,
}: {
  agent: AgentSummary;
  sections: readonly SectionView[];
  actions: OverviewActions;
  onOpen: () => void;
  rowRef: (el: HTMLElement | null) => void;
  lifted: boolean;
  reorderable: boolean;
  onKeyMove: (dir: -1 | 1) => void;
  /** False when a drag is under way: the hold then moves, it opens no menu. */
  onLongPress: () => boolean;
}) {
  const [open, setOpen] = useState(false);
  const here =
    agent.sectionId && sections.some((s) => s.id === agent.sectionId) ? agent.sectionId : null;
  const menu: AgentMenuProps = {
    sections: [...sections],
    here,
    onMove: (to) => actions.move(agent.slug, to),
    onArchive: () => actions.archive(agent.slug),
    unread: agent.unreadCount,
    onMarkRead: () => actions.markRead(agent.slug),
  };
  return (
    <AgentMenuArea
      title={agent.name}
      menu={menu}
      onLongPress={() => {
        if (onLongPress()) setOpen(true);
      }}
    >
      <div
        ref={rowRef}
        data-agent-row={agent.slug}
        className={`relative rounded-xl ${lifted ? "z-20 bg-background shadow-[0_6px_20px_rgb(0_0_0/0.18)]" : ""}`}
      >
        <OverviewRow
          agent={agent}
          onOpen={onOpen}
          onKeyDown={(e) => {
            if (!reorderable || !e.altKey || e.shiftKey || e.metaKey || e.ctrlKey) return;
            if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
            e.preventDefault();
            onKeyMove(e.key === "ArrowUp" ? -1 : 1);
          }}
          keyshortcuts={reorderable ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
        />
        {/* The house has no "…" button: the sheet opens from an empty anchor. */}
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger asChild>
            <span
              aria-hidden
              tabIndex={-1}
              className="pointer-events-none absolute right-3 top-1/2 size-0"
            />
          </DropdownMenuTrigger>
          <AgentMenuContent kind="dropdown" title={agent.name} {...menu} />
        </DropdownMenu>
      </div>
    </AgentMenuArea>
  );
}

function OverviewRow({
  agent,
  onOpen,
  onKeyDown,
  keyshortcuts,
}: {
  agent: AgentSummary;
  onOpen: () => void;
  onKeyDown?: (e: KeyboardEvent<HTMLButtonElement>) => void;
  keyshortcuts?: string;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      onKeyDown={onKeyDown}
      aria-keyshortcuts={keyshortcuts}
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
          <WorkingMark activity={agent.activity} />
          <LastReplyDate agent={agent} />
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
              {workCountLabel(agent.activity.working, agent.activity.waiting)}
            </span>
          ) : null}
          {agent.asks > 0 ? (
            <span className="shrink-0 rounded-full bg-muted px-1.5 text-[11px] leading-5 text-muted-foreground">
              asks you
            </span>
          ) : null}
          <span
            className={`min-w-0 flex-1 truncate text-[13px] leading-5 ${agent.unread ? "text-foreground" : "text-muted-foreground"}`}
            title={agent.lastLine ? previewText(agent) : undefined}
          >
            {previewText(agent) || " "}
          </span>
          <UnreadMark unreadCount={agent.unreadCount} />
        </span>
        <WorkCompletedDate agent={agent} />
      </span>
    </button>
  );
}

/** AGT-627: the agents, or in their place one of the two lists across them. */
type View = "home" | "threads" | "saved";

export function AgentsOverview(props: Omit<Parameters<typeof AgentsHome>[0], "onView">) {
  const [view, setView] = useState<View>("home");
  if (view === "home") return <AgentsHome {...props} onView={setView} />;
  // The list takes Escape itself: what is open in it (an image, a search) goes first.
  const List = view === "threads" ? AllThreads : AllStarred;
  return (
    <div className="h-full min-h-0 overflow-y-auto overflow-x-hidden">
      <div className="mx-auto w-full max-w-xl px-1 pb-[calc(1rem+var(--bb-content-bottom-inset,env(safe-area-inset-bottom)))] pt-2">
        <List onBack={() => setView("home")} />
      </div>
    </div>
  );
}

function AgentsHome({
  agents,
  sections,
  order,
  onOpen,
  onOpenWork,
  onView,
  actions,
  housePaused,
  probesStopped = false,
  activeProbes = 0,
}: {
  onView: (view: View) => void;
  housePaused: string | null;
  probesStopped?: boolean;
  activeProbes?: number;
  agents: readonly AgentSummary[];
  sections: readonly SectionView[];
  order: ListOrder;
  onOpen: (slug: string) => void;
  /** AGT-611: a row of the list of work: its card, or its own tab. */
  onOpenWork: (row: WorkRow) => void;
  actions: OverviewActions;
}) {
  const [showArchived, setShowArchived] = useState(false);
  const [pending, setPending] = useState<{ slug: string; at: DropAt } | null>(null);
  const [said, setSaid] = useState("");
  const refocus = useRef<string | null>(null);
  const live = sortAgents(
    agents.filter((a) => !a.archived),
    order,
  );
  const archived = agents.filter((a) => a.archived);
  const known = new Set(sections.map((s) => s.id));
  const all = [
    ...sections.map((s) => ({
      section: { id: s.id, name: s.name } as SectionView | null,
      agents: live.filter((a) => a.sectionId === s.id),
    })),
    {
      section: null,
      agents: live.filter((a) => !a.sectionId || !known.has(a.sectionId)),
    },
  ];
  const moved = pending ? applyMove(all, pending.slug, pending.at) : all;
  const groups = moved
    .map((g) => ({
      id: g.section?.id ?? "",
      name: g.section?.name ?? (sections.length ? "Unassigned" : ""),
      agents: g.agents,
    }))
    .filter((g) => g.agents.length > 0);
  // Only the groups on screen: a drag or a step never lands in a hidden one.
  const model = (gs: ReadonlyArray<{ id: string; agents: readonly AgentSummary[] }>): Group[] =>
    gs.map((g) => ({ sectionId: g.id || null, slugs: g.agents.map((a) => a.slug) }));
  const reorder = async (slug: string, at: DropAt) => {
    const now = model(groups);
    if (isNoop(now, slug, at)) return;
    const next = model(
      applyMove(
        groups.map((g) => ({ section: g.id ? { id: g.id } : null, agents: g.agents })),
        slug,
        at,
      ).map((g) => ({ id: g.section?.id ?? "", agents: g.agents })),
    );
    const { n, of } = positionIn(next, slug);
    const name = agents.find((a) => a.slug === slug)?.name ?? slug;
    const where = at.sectionId
      ? (sections.find((s) => s.id === at.sectionId)?.name ?? "")
      : sections.length
        ? "Unassigned"
        : "";
    setSaid(`${name}: ${n} of ${of}${where ? ` in ${where}` : ""}`);
    setPending({ slug, at });
    try {
      await actions.reorder(slug, at);
    } finally {
      setPending((p) => (p?.slug === slug && p.at === at ? null : p));
    }
  };
  const drag = useListDrag({
    enabled: order === "manual",
    onDrop: (slug, at) => void reorder(slug, at),
  });
  useLayoutEffect(() => {
    const slug = refocus.current;
    if (!slug) return;
    const el = document.querySelector<HTMLElement>(
      `[data-agents-house] [data-agent-row="${CSS.escape(slug)}"] button`,
    );
    if (el && document.activeElement !== el) el.focus();
    refocus.current = null;
  });
  return (
    <div className="h-full min-h-0 overflow-y-auto overflow-x-hidden">
      <div
        ref={drag.listRef}
        data-agents-house=""
        className="relative mx-auto w-full max-w-xl px-1 pb-[calc(1rem+var(--bb-content-bottom-inset,env(safe-area-inset-bottom)))] pt-2"
      >
        {drag.dragging ? (
          // Where the dragged agent lands; listDrag.ts moves it.
          <div
            ref={drag.placeholderRef}
            aria-hidden
            className="pointer-events-none absolute rounded-xl border border-dashed border-border bg-state-hover"
          />
        ) : null}
        <p className="sr-only" aria-live="polite">
          {said}
        </p>
        {housePaused ? (
          <div className="mx-2 mb-2 flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-sm">
            <span className="min-w-0 flex-1">
              Emergency pause: no routine, probe or new work starts. Your messages are still
              answered.
            </span>
            <button
              type="button"
              className="shrink-0 rounded-md px-2 py-1 text-sm font-medium hover:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => actions.pauseAll(false)}
            >
              Resume
            </button>
          </div>
        ) : null}
        {probesStopped ? (
          <div className="mx-2 mb-2 flex items-center justify-between gap-2 rounded-lg border border-destructive px-3 py-2 text-sm text-destructive-text">
            <span className="min-w-0">
              Probes stopped. Scheduled routines and outside archivers keep running.
            </span>
            <button
              type="button"
              className="shrink-0 rounded-md px-2 py-1 text-sm font-medium hover:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:pointer-coarse:min-h-10"
              onClick={() => actions.stopProbes(false)}
            >
              Start probes
            </button>
          </div>
        ) : null}
        <DeletedBanner />
        <HouseBar
          onOpenWork={onOpenWork}
          onThreads={() => onView("threads")}
          onSaved={() => onView("saved")}
          probesStopped={probesStopped}
          activeProbes={activeProbes}
          housePaused={housePaused}
          stopProbes={actions.stopProbes}
          pauseAll={actions.pauseAll}
        />
        <div className="px-2">
          <RoutinesWaitLine />
        </div>
        <ThreadsByAgent agents={live} />
        {groups.map((g) => (
          <section key={g.id || "other"} className="pb-2">
            {g.name ? (
              <h3
                ref={drag.headerRef(g.id || null)}
                className="px-3 pb-1 pt-2 text-xs font-medium uppercase tracking-wide text-muted-foreground"
              >
                {g.name}
              </h3>
            ) : (
              // The drag measures where each section starts.
              <div ref={drag.headerRef(g.id || null)} />
            )}
            {g.agents.map((a) => (
              <MenuRow
                key={a.slug}
                agent={a}
                sections={sections}
                actions={actions}
                onOpen={() => onOpen(a.slug)}
                rowRef={drag.rowRef(a.slug, g.id || null)}
                lifted={drag.dragging === a.slug}
                reorderable={order === "manual"}
                onKeyMove={(dir) => {
                  const at = stepTarget(model(groups), a.slug, dir);
                  if (!at) return;
                  refocus.current = a.slug;
                  void reorder(a.slug, at);
                }}
                onLongPress={() => {
                  if (drag.moved()) return false;
                  drag.cancel();
                  return true;
                }}
              />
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
