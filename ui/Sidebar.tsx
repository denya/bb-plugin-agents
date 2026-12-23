// The agent list: sections the user orders, rows
// with avatars, a row menu, drag and drop. Inside a section the rows follow
// the setting agentListOrder: the drag order, or the latest message first
// (lib/agentOrder.ts). In that mode dragging is off, so the drag order stays.
// AGT-16: the drag is ui/listDrag.ts (mouse, pen and touch); Alt+ArrowUp/Down
// on a focused row moves it by keyboard. Both show the new order at once and
// keep it until the list reloads.

import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import { Icon } from "@/components/ui/icon";
import type { rpcContract } from "../contract.ts";
import { worksNow } from "../lib/activity.ts";
import { previewText } from "../lib/agentOrder.ts";
import { sidebarGroups } from "../lib/homeAgent.ts";
import type { AgentSummary } from "../lib/ops.ts";
import {
  applyMove,
  type DropAt,
  type Group,
  isNoop,
  positionIn,
  stepTarget,
} from "../lib/reorder.ts";
import {
  computeRevealScrollTop,
  findSidebarScrollContainer,
  isPanelOpenState,
  isSectionAutoExpanded,
} from "../lib/sidebarScroll.ts";
import { sectionsSaveInput } from "../lib/uiRpcInput.ts";
import { waitingLabel } from "../lib/waiting.ts";
import { LastReplyDate, WorkCompletedDate } from "./AgentActivityDates.tsx";
import {
  AgentMenuArea,
  AgentMenuContent,
  type AgentMenuProps,
  DropdownMenu,
  DropdownMenuTrigger,
} from "./AgentMenu.tsx";
import { Avatar } from "./Avatar.tsx";
import { CircleConfiguration } from "./CirclesSettings.tsx";
import { useListDrag } from "./listDrag.ts";
import { Menu, type MenuItem } from "./Menu.tsx";
import { errorText, PANEL_ID, useAgents, useCurrentAgent } from "./shared.ts";
import { UnreadMark } from "./UnreadMark.tsx";
import { WorkingMark, WorkingSpinner } from "./WorkingMark.tsx";

interface SectionView {
  id: string;
  name: string;
  collapsed: boolean;
  communicator?: string | null | undefined;
}

/** Remember the sidebar scroll position across mounts while BB runs (AGT-452). */
let savedSidebarScrollTop: number | null = null;

/**
 * Noticeable active-row styling in both light and dark themes using BB's
 * native --timeline-accent token (bg-state-active alone disappears in dark mode).
 */
const ACTIVE_ROW_CLS =
  "relative bg-[color-mix(in_oklab,var(--timeline-accent)_16%,transparent)] text-foreground ring-1 ring-inset ring-[color-mix(in_oklab,var(--timeline-accent)_45%,transparent)] hover:bg-[color-mix(in_oklab,var(--timeline-accent)_22%,transparent)] before:pointer-events-none before:absolute before:inset-y-1.5 before:left-0.5 before:w-[3px] before:rounded-full before:bg-(--timeline-accent) before:content-['']";

function RightMark({ agent }: { agent: AgentSummary }) {
  // The avatar and WorkingMark show work; the column keeps what waits and the unread count.
  return (
    <>
      {agent.needsYou > 0 ? (
        <span
          className="rounded-full bg-warning/20 px-[5px] text-[10.5px] font-medium leading-4 text-warning-text"
          title={waitingLabel(agent.waiting)}
        >
          {agent.needsYou}
        </span>
      ) : null}
      <UnreadMark unreadCount={agent.unreadCount} />
    </>
  );
}

function NameField({
  initial,
  onDone,
  placeholder,
}: {
  initial: string;
  onDone: (value: string | null) => void;
  placeholder?: string;
}) {
  const [value, setValue] = useState(initial);
  const key = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") onDone(value.trim() || null);
    else if (e.key === "Escape") onDone(null);
  };
  return (
    <input
      // biome-ignore lint/a11y/noAutofocus: the field appears on request
      autoFocus
      value={value}
      maxLength={40}
      placeholder={placeholder}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={key}
      onBlur={() => onDone(value.trim() || null)}
      aria-label="Section name"
      title="Kept matter threads also appear in BB’s sidebar under this name."
      className="w-full rounded-md border border-input bg-transparent px-2 py-0.5 text-xs outline-none focus:border-ring"
    />
  );
}

function AgentRow({
  agent,
  active,
  sections,
  rowRef,
  lifted,
  reorderable,
  onOpen,
  onMove,
  onNewSectionFor,
  onArchive,
  onMarkRead,
  onKeyMove,
  onLongPress,
  communicator,
  nested,
}: {
  agent: AgentSummary;
  active: boolean;
  communicator: boolean;
  nested: boolean;
  sections: SectionView[];
  rowRef: (el: HTMLElement | null) => void;
  /** Being dragged: raised above the list. */
  lifted: boolean;
  /** Manual order: drag and Alt+Arrow move the row. */
  reorderable: boolean;
  onOpen: () => void;
  onMove: (sectionId: string | null) => void;
  onNewSectionFor: () => void;
  onArchive: () => void;
  onMarkRead: () => void;
  onKeyMove: (dir: -1 | 1) => void;
  /** False when a drag is under way: the hold then moves, it opens no menu. */
  onLongPress: () => boolean;
}) {
  const here =
    agent.sectionId && sections.some((s) => s.id === agent.sectionId) ? agent.sectionId : null;
  const menu: AgentMenuProps = {
    sections,
    here,
    onMove,
    onNewSectionFor,
    onArchive,
    unread: agent.unreadCount,
    onMarkRead,
  };
  const [open, setOpen] = useState(false);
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
        className={`group/row relative rounded-lg ${lifted ? "z-20 bg-background shadow-[0_6px_20px_rgb(0_0_0/0.18)]" : ""}`}
      >
        <button
          type="button"
          onClick={onOpen}
          onKeyDown={(e) => {
            if (!reorderable || !e.altKey || e.shiftKey || e.metaKey || e.ctrlKey) return;
            if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
            e.preventDefault();
            onKeyMove(e.key === "ArrowUp" ? -1 : 1);
          }}
          aria-current={active ? "page" : undefined}
          aria-keyshortcuts={reorderable ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
          className={`flex w-full items-center gap-2 rounded-lg px-1.5 text-left ${nested ? "min-h-10 py-1" : "min-h-11 py-[5px]"} ${active ? ACTIVE_ROW_CLS : "hover:bg-state-hover"}`}
        >
          <Avatar
            slug={agent.slug}
            name={agent.name}
            avatar={agent.avatar}
            size={nested ? 24 : 32}
            activity={agent.activity}
          />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-baseline gap-1.5">
              <span
                className={`min-w-0 flex-1 truncate text-[13.5px] leading-[18px] ${active ? "font-semibold" : "font-medium"}`}
              >
                {agent.name}
              </span>
              <WorkingMark activity={agent.activity} />
              <LastReplyDate agent={agent} compact />
            </span>
            <span className="mt-[1px] flex min-w-0 items-center gap-[5px]">
              {communicator ? (
                <span
                  className="shrink-0 rounded border border-border bg-muted/50 px-1 text-[10px] font-semibold leading-[14px] text-muted-foreground"
                  title="Communicator"
                >
                  Comm
                </span>
              ) : null}
              <span
                className="min-w-0 flex-1 truncate text-[11.5px] leading-[15px] text-muted-foreground"
                title={agent.lastLine ? previewText(agent) : undefined}
              >
                {previewText(agent) || " "}
              </span>
              {agent.needsYou > 0 || agent.unreadCount > 0 ? (
                <span className="flex shrink-0 items-center gap-1">
                  <RightMark agent={agent} />
                </span>
              ) : null}
            </span>
            <WorkCompletedDate agent={agent} compact />
          </span>
        </button>
        <div
          data-no-drag=""
          className="absolute inset-y-0 right-1.5 flex items-center opacity-0 focus-within:opacity-100 group-hover/row:opacity-100 has-[[data-state=open]]:opacity-100"
        >
          <DropdownMenu open={open} onOpenChange={setOpen}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={`${agent.name}: menu`}
                className="flex size-6 items-center justify-center rounded-md bg-background/90 text-muted-foreground shadow-sm hover:bg-state-hover hover:text-foreground data-[state=open]:bg-state-hover data-[state=open]:text-foreground"
              >
                <Icon name="MoreHorizontal" className="size-4" />
              </button>
            </DropdownMenuTrigger>
            <AgentMenuContent kind="dropdown" title={agent.name} {...menu} />
          </DropdownMenu>
        </div>
      </div>
    </AgentMenuArea>
  );
}

export function AgentList({ subPath }: { subPath: string }) {
  const { data, refetch } = useAgents();
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  // The row the page shows; none on the panel root (the house).
  const current = useCurrentAgent(subPath)?.slug ?? "";
  const [error, setError] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ moveSlug: string | null } | null>(null);
  const [sectionMenu, setSectionMenu] = useState<{ id: string; opener: HTMLButtonElement } | null>(
    null,
  );
  const [configuration, setConfiguration] = useState<typeof sectionMenu>(null);
  const compact = useIsCompactViewport();
  const listId = useId();
  // A move shown before the list reloads with it (AGT-16).
  const [pending, setPending] = useState<{ slug: string; at: DropAt } | null>(null);
  const [said, setSaid] = useState("");
  const refocus = useRef<string | null>(null);
  const navElRef = useRef<HTMLElement | null>(null);
  const restoredScrollRef = useRef(false);
  const [manuallyFolded, setManuallyFolded] = useState<string | null>(null);
  const [archivedManuallyClosed, setArchivedManuallyClosed] = useState<string | null>(null);
  const [openTick, setOpenTick] = useState(0);

  const sections: SectionView[] = data?.sections ?? [];
  const agents = data?.agents ?? [];
  const order = data?.listOrder ?? "manual";
  const archived = agents.filter((a) => a.archived);
  const archivedHasCurrent = !!current && archived.some((a) => a.slug === current);
  const archivedEffectiveOpen =
    showArchived || (archivedHasCurrent && archivedManuallyClosed !== current);
  const served = sidebarGroups(agents, sections, order);
  const groups = pending ? applyMove(served, pending.slug, pending.at) : served;
  const model = (gs: typeof groups): Group[] =>
    gs.map((g) => ({ sectionId: g.section?.id ?? null, slugs: g.agents.map((a) => a.slug) }));

  const act = async (work: () => Promise<unknown>) => {
    setError("");
    try {
      await work();
      void refetch();
    } catch (err) {
      setError(errorText(err));
    }
  };
  const writeSections = (next: Array<{ id?: string; name: string; collapsed: boolean }>) =>
    rpc.call("sections.save", sectionsSaveInput(next));
  const saveSections = (next: SectionView[]) => act(() => writeSections(next));
  const move = (slug: string, sectionId: string | null, before: string | null = null) =>
    act(() => rpc.call("agents.move", { slug, sectionId, before }));

  // Drag and keyboard moves: the new order shows at once, an aria-live line
  // says where the agent is now, and an error puts the list back.
  const reorder = async (slug: string, at: DropAt) => {
    const target = groups.find((g) => (g.section?.id ?? null) === at.sectionId);
    const lead = target?.agents.find((a) => a.slug === target.section?.communicator);
    if (lead?.slug === slug) return;
    if (lead && at.before === lead.slug) {
      at = { ...at, before: target?.agents.find((a) => a !== lead)?.slug ?? null };
    }
    if (isNoop(model(groups), slug, at)) return;
    const next = model(applyMove(groups, slug, at));
    const { n, of } = positionIn(next, slug);
    const name = agents.find((a) => a.slug === slug)?.name ?? slug;
    const where = at.sectionId
      ? (sections.find((s) => s.id === at.sectionId)?.name ?? "")
      : sections.length
        ? "Unassigned"
        : "";
    setSaid(`${name}: ${n} of ${of}${where ? ` in ${where}` : ""}`);
    setPending({ slug, at });
    setError("");
    try {
      await rpc.call("agents.move", { slug, ...at });
      await refetch();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setPending((p) => (p?.slug === slug && p.at === at ? null : p));
    }
  };
  const drag = useListDrag({
    enabled: order === "manual",
    onDrop: (slug, at) => void reorder(slug, at),
  });
  const setNavRef = useCallback(
    (el: HTMLElement | null) => {
      navElRef.current = el;
      drag.listRef(el);
    },
    [drag.listRef],
  );

  // Switching to another agent clears any manual fold override so the newly selected agent is shown.
  useEffect(() => {
    setManuallyFolded(null);
    setArchivedManuallyClosed(null);
  }, [current]);

  // Keep scroll position across mounts and re-reveal current when the mobile sidebar drawer opens.
  useEffect(() => {
    const nav = navElRef.current;
    if (!nav) return;
    const scrollBox = findSidebarScrollContainer(nav);
    const panel = nav.closest<HTMLElement>('[data-sidebar="panel"]');
    const onScroll = () => {
      if (!scrollBox || scrollBox.clientHeight <= 0 || !isPanelOpenState(panel)) return;
      savedSidebarScrollTop = scrollBox.scrollTop;
    };
    scrollBox?.addEventListener("scroll", onScroll, { passive: true });
    let wasOpen = isPanelOpenState(panel);
    const mo = panel
      ? new MutationObserver(() => {
          const nowOpen = isPanelOpenState(panel);
          if (!wasOpen && nowOpen) {
            setManuallyFolded(null);
            setArchivedManuallyClosed(null);
            setOpenTick((n) => n + 1);
          }
          wasOpen = nowOpen;
        })
      : null;
    if (panel && mo) {
      mo.observe(panel, {
        attributes: true,
        attributeFilter: ["data-state", "data-sidebar-state"],
      });
    }
    return () => {
      scrollBox?.removeEventListener("scroll", onScroll);
      mo?.disconnect();
    };
  }, []);

  // Restore saved scroll on mount and scroll to the selected agent only if it is not already visible.
  useLayoutEffect(() => {
    const nav = navElRef.current;
    if (!nav) return;
    const scrollBox = findSidebarScrollContainer(nav);
    if (!scrollBox) return;
    const panel = nav.closest<HTMLElement>('[data-sidebar="panel"]');
    const reveal = () => {
      if (!restoredScrollRef.current) {
        if (savedSidebarScrollTop === null) {
          restoredScrollRef.current = true;
        } else if (scrollBox.scrollHeight > scrollBox.clientHeight) {
          if (scrollBox.scrollTop === 0) scrollBox.scrollTop = savedSidebarScrollTop;
          restoredScrollRef.current = true;
        }
      }
      if (!current || !isPanelOpenState(panel) || scrollBox.clientHeight <= 0) return false;
      const row = nav.querySelector<HTMLElement>(`[data-agent-row="${CSS.escape(current)}"]`);
      if (!row) return false;
      const containerRect = scrollBox.getBoundingClientRect();
      const itemRect = row.getBoundingClientRect();
      const target = computeRevealScrollTop({
        containerTop: containerRect.top,
        containerHeight: scrollBox.clientHeight,
        containerScrollTop: scrollBox.scrollTop,
        containerScrollHeight: scrollBox.scrollHeight,
        itemTop: itemRect.top,
        itemBottom: itemRect.bottom,
      });
      if (target !== null) {
        scrollBox.scrollTop = target;
        savedSidebarScrollTop = target;
      }
      return true;
    };
    if (reveal()) return;
    const raf = window.requestAnimationFrame(() => {
      reveal();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [current, openTick, agents.length, sections.length]);

  // A keyboard move into another section mounts the row anew: focus follows it.
  useLayoutEffect(() => {
    const slug = refocus.current;
    if (!slug) return;
    const el = document.querySelector<HTMLElement>(
      `[data-agents-panel] [data-agent-row="${CSS.escape(slug)}"] button`,
    );
    if (el && document.activeElement !== el) el.focus();
    refocus.current = null;
  });

  const addSection = async (name: string | null) => {
    const pending = adding;
    setAdding(null);
    if (!name) return;
    await act(async () => {
      const r = await writeSections([...sections, { name, collapsed: false }]);
      const created = r.sections.find((s) => s.name === name);
      if (pending?.moveSlug && created)
        await rpc.call("agents.move", {
          slug: pending.moveSlug,
          sectionId: created.id,
          before: null,
        });
    });
  };

  const sectionItems = (s: SectionView, i: number): MenuItem[] => {
    const swap = (j: number) => {
      const next = [...sections];
      const a = next[i];
      const b = next[j];
      if (!a || !b) return;
      next[i] = b;
      next[j] = a;
      void saveSections(next);
    };
    return [
      { label: "Configuration…", onSelect: () => setConfiguration(sectionMenu) },
      { label: "Rename", onSelect: () => setRenaming(s.id) },
      { label: "Move up", disabled: i === 0, onSelect: () => swap(i - 1) },
      { label: "Move down", disabled: i === sections.length - 1, onSelect: () => swap(i + 1) },
      {
        label: "Delete",
        danger: true,
        onSelect: () => void saveSections(sections.filter((x) => x.id !== s.id)),
      },
    ];
  };

  return (
    <nav
      ref={setNavRef}
      className="relative flex flex-col gap-0.5 p-1.5"
      aria-label="Agents"
      data-agents-panel=""
    >
      {drag.dragging ? (
        // Where the dragged agent lands; listDrag.ts moves it.
        <div
          ref={drag.placeholderRef}
          aria-hidden
          className="pointer-events-none absolute rounded-lg border border-dashed border-border bg-state-hover"
        />
      ) : null}
      <p className="sr-only" aria-live="polite">
        {said}
      </p>
      {groups.map(({ section, agents: list }, gi) => {
        const sid = section?.id ?? null;
        const communicator = list.find((a) => a.slug === section?.communicator);
        const members = list.filter((a) => a !== communicator);
        const autoExpanded = section
          ? isSectionAutoExpanded({
              sectionId: section.id,
              collapsed: section.collapsed,
              memberSlugs: members.map((m) => m.slug),
              currentSlug: current,
              manuallyFoldedKey: manuallyFolded,
            })
          : false;
        const folded = (section?.collapsed ?? false) && !autoExpanded;
        const memberListId = `${listId}-${section?.id ?? "unassigned"}`;
        const toggle = () => {
          if (!section) return;
          if (folded) {
            if (manuallyFolded?.startsWith(`${section.id}:`)) setManuallyFolded(null);
          } else if (current && members.some((m) => m.slug === current)) {
            setManuallyFolded(`${section.id}:${current}`);
          }
          void act(() => rpc.call("sections.collapse", { id: section.id, collapsed: !folded }));
        };
        const flag = members.some((a) => a.needsYou > 0)
          ? "needs"
          : members.some((a) => a.unread)
            ? "unread"
            : null;
        const hiddenActivity =
          folded && communicator
            ? [
                members.some((a) => a.activity.thinking) && "Thinking",
                members.some((a) => a.activity.working) && "Working",
                members.some((a) => a.activity.waiting) && "Waiting",
                members.some((a) => a.unread) && "New results",
                members.some((a) => a.needsYou) && "Waiting on you",
              ].filter(Boolean)
            : [];
        const row = (a: AgentSummary) => (
          <AgentRow
            key={a.slug}
            agent={a}
            communicator={a === communicator}
            nested={!!communicator && a !== communicator}
            active={a.slug === current}
            sections={sections}
            rowRef={drag.rowRef(a.slug, sid)}
            lifted={drag.dragging === a.slug}
            reorderable={order === "manual" && a !== communicator}
            onOpen={() => navigate.toPluginPanel(PANEL_ID, { subPath: a.slug })}
            onMove={(to) => void move(a.slug, to)}
            onNewSectionFor={() => setAdding({ moveSlug: a.slug })}
            onArchive={() => void act(() => rpc.call("agents.archive", { slug: a.slug }))}
            onMarkRead={() => void act(() => rpc.call("chat.markAllRead", { slug: a.slug }))}
            onKeyMove={(dir) => {
              const keyboard = groups.map((group) => {
                const lead = group.section?.communicator;
                const slugs = group.agents.map((entry) => entry.slug);
                return {
                  sectionId: group.section?.id ?? null,
                  slugs:
                    lead === a.slug
                      ? [a.slug]
                      : group.section?.collapsed
                        ? []
                        : slugs.filter((slug) => slug !== lead),
                };
              });
              const at = stepTarget(keyboard, a.slug, dir);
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
        );
        const showHeader = section !== null || sections.length > 0;
        return (
          <div key={sid ?? "unassigned"} className={gi > 0 && showHeader ? "mt-2.5" : ""}>
            {showHeader ? (
              <div
                ref={drag.headerRef(sid)}
                className="group/sec flex h-[26px] items-center gap-1 px-1.5"
              >
                {section && renaming === section.id ? (
                  <NameField
                    initial={section.name}
                    onDone={(name) => {
                      setRenaming(null);
                      if (name && name !== section.name)
                        void saveSections(
                          sections.map((x) => (x.id === section.id ? { ...x, name } : x)),
                        );
                    }}
                  />
                ) : communicator || !section ? (
                  <span className="min-w-0 flex-1 truncate text-[11px] font-semibold tracking-[0.01em] text-muted-foreground">
                    {section?.name ?? "Unassigned"}
                  </span>
                ) : (
                  <button
                    type="button"
                    aria-expanded={!folded}
                    aria-controls={memberListId}
                    onClick={toggle}
                    className={`relative flex min-h-[26px] min-w-0 flex-1 items-center gap-1 text-left text-[11px] font-semibold tracking-[0.01em] text-muted-foreground hover:text-foreground ${compact ? "after:absolute after:inset-x-0 after:-inset-y-2 after:content-['']" : ""}`}
                  >
                    <Icon
                      name={folded ? "ChevronRight" : "ChevronDown"}
                      className="size-3 shrink-0"
                    />
                    <span className="truncate">{section.name}</span>
                    {folded && members.some((a) => worksNow(a.activity)) ? (
                      <span className="ml-1 flex" title="Working">
                        <WorkingSpinner />
                      </span>
                    ) : null}
                    {folded && flag === "needs" ? (
                      <span
                        className="ml-1 size-1.5 rounded-full bg-warning"
                        title="Waiting on you: open the agent to see what"
                      />
                    ) : folded && flag === "unread" ? (
                      <span className="ml-1 size-1.5 rounded-full bg-ring" title="New results" />
                    ) : null}
                  </button>
                )}
                {section && renaming !== section.id ? (
                  <div
                    className={
                      compact
                        ? ""
                        : "opacity-0 focus-within:opacity-100 group-hover/sec:opacity-100"
                    }
                  >
                    <Menu
                      open={sectionMenu?.id === section.id}
                      onClose={() => setSectionMenu(null)}
                      items={sectionItems(section, gi)}
                    >
                      <button
                        type="button"
                        aria-label={`${section.name}: menu`}
                        onClick={(event) =>
                          setSectionMenu(
                            sectionMenu?.id === section.id
                              ? null
                              : { id: section.id, opener: event.currentTarget },
                          )
                        }
                        aria-expanded={sectionMenu?.id === section.id}
                        aria-haspopup="menu"
                        className={`relative flex h-[26px] w-7 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground ${compact ? "after:absolute after:-inset-y-2 after:-inset-x-1.5 after:content-['']" : ""}`}
                      >
                        <Icon name="MoreHorizontal" className="size-3.5" />
                      </button>
                    </Menu>
                  </div>
                ) : null}
              </div>
            ) : (
              // The drag measures where each section starts.
              <div ref={drag.headerRef(sid)} />
            )}
            {section && renaming === section.id ? (
              <p className="px-2 text-xs text-muted-foreground">
                Kept matter threads also appear in BB’s sidebar under this name.
              </p>
            ) : null}
            {communicator ? row(communicator) : null}
            {communicator && members.length ? (
              // AGT-470 / AGT-528: compact fold row aligned with the tree line (14 px),
              // with an expanded invisible touch target (>= 40 px) on compact viewports.
              <button
                type="button"
                aria-expanded={!folded}
                aria-controls={memberListId}
                aria-label={`${folded ? "Show" : "Hide"} agents in ${section?.name ?? ""}${hiddenActivity.length ? `: ${hiddenActivity.join(", ")}` : ""}`}
                onClick={toggle}
                className={`relative flex w-full items-center gap-1.5 rounded-lg pl-3.5 pr-1.5 text-left text-[11px] text-muted-foreground hover:bg-state-hover hover:text-foreground ${
                  folded ? "h-[30px]" : "h-6"
                } ${compact ? "after:absolute after:inset-x-0 after:-inset-y-2 after:content-['']" : ""}`}
              >
                <Icon
                  name="ChevronRight"
                  className={`size-3 shrink-0 transition-transform duration-150 motion-reduce:transition-none ${folded ? "" : "rotate-90"}`}
                />
                {folded ? (
                  <>
                    <span className="isolate flex -space-x-1" aria-hidden="true">
                      {members.slice(0, 3).map((member, index) => (
                        <span
                          key={member.slug}
                          className="rounded-full bg-background ring-[1.5px] ring-background"
                          style={{ zIndex: 3 - index }}
                        >
                          <Avatar
                            slug={member.slug}
                            name={member.name}
                            avatar={member.avatar}
                            size={18}
                          />
                        </span>
                      ))}
                    </span>
                    <span className="tabular-nums" aria-hidden="true">
                      {members.length}
                    </span>
                    {members.some((a) => worksNow(a.activity)) ? <WorkingSpinner /> : null}
                    {hiddenActivity.length ? (
                      <span
                        aria-hidden="true"
                        className={`size-1.5 shrink-0 rounded-full ${flag === "needs" ? "bg-warning" : flag === "unread" ? "bg-ring" : "border border-ring"}`}
                      />
                    ) : null}
                  </>
                ) : (
                  <span aria-hidden="true">
                    {members.length} {members.length === 1 ? "agent" : "agents"}
                  </span>
                )}
              </button>
            ) : null}
            <div
              id={memberListId}
              hidden={folded}
              className={
                communicator
                  ? "relative ml-3.5 pl-[7px] before:absolute before:inset-y-[3px] before:left-0 before:w-px before:bg-border before:content-['']"
                  : undefined
              }
            >
              {folded ? null : members.map(row)}
            </div>
          </div>
        );
      })}
      {configuration ? (
        <CircleConfiguration
          sectionId={configuration.id}
          opener={configuration.opener}
          onClose={() => setConfiguration(null)}
        />
      ) : null}
      {adding ? (
        <div className="mt-2 px-2">
          <NameField
            initial=""
            placeholder="Section name"
            onDone={(name) => void addSection(name)}
          />
          <p className="text-xs text-muted-foreground">
            Kept matter threads also appear in BB’s sidebar under this name.
          </p>
        </div>
      ) : null}
      <div className="mt-1 flex items-center gap-1">
        <button
          type="button"
          onClick={() => {
            const open = agents.find((a) => a.slug === current && !a.archived);
            const sid =
              open?.sectionId && sections.some((s) => s.id === open.sectionId)
                ? open.sectionId
                : "";
            navigate.toPluginPanel(PANEL_ID, { subPath: sid ? `new/${sid}` : "new" });
          }}
          className="flex h-[30px] items-center gap-1.5 rounded-md px-[7px] text-[12.5px] text-muted-foreground hover:bg-state-hover hover:text-foreground"
        >
          <Icon name="Plus" className="size-4" /> New agent
        </button>
        <button
          type="button"
          onClick={() => setAdding({ moveSlug: null })}
          className="flex h-[30px] items-center gap-1.5 rounded-md px-[7px] text-[12.5px] text-muted-foreground hover:bg-state-hover hover:text-foreground"
        >
          <Icon name="Plus" className="size-4" /> New section
        </button>
      </div>
      {error ? (
        <p className="px-2 text-xs text-destructive-text" role="alert">
          {error}
        </p>
      ) : null}
      {archived.length > 0 ? (
        <div className="mt-3">
          <button
            type="button"
            className="px-2 text-xs text-muted-foreground hover:text-foreground"
            onClick={() => {
              if (archivedEffectiveOpen) {
                if (archivedHasCurrent && current) setArchivedManuallyClosed(current);
                setShowArchived(false);
              } else {
                setArchivedManuallyClosed(null);
                setShowArchived(true);
              }
            }}
            aria-expanded={archivedEffectiveOpen}
          >
            Archived · {archived.length}
          </button>
          {archivedEffectiveOpen
            ? archived.map((a) => {
                const active = a.slug === current;
                return (
                  <button
                    key={a.slug}
                    type="button"
                    data-agent-row={a.slug}
                    onClick={() => navigate.toPluginPanel(PANEL_ID, { subPath: a.slug })}
                    aria-current={active ? "page" : undefined}
                    className={`flex h-10 w-full items-center gap-2 rounded-lg px-2 text-left text-sm ${active ? `${ACTIVE_ROW_CLS} font-semibold` : "text-muted-foreground hover:bg-state-hover"}`}
                  >
                    <Avatar slug={a.slug} name={a.name} avatar={a.avatar} size={28} />
                    <span className="truncate">{a.name}</span>
                  </button>
                );
              })
            : null}
        </div>
      ) : null}
    </nav>
  );
}
