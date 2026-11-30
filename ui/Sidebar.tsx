// The agent list: sections the user orders, rows
// with avatars, a row menu, drag and drop. Inside a section the rows follow
// the setting agentListOrder: the drag order, or the latest message first
// (lib/agentOrder.ts). In that mode dragging is off, so the drag order stays.

import { useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { type DragEvent, type KeyboardEvent, useState } from "react";
import { Icon } from "@/components/ui/icon";
import type { rpcContract } from "../contract.ts";
import { lastWhen } from "../lib/agentOrder.ts";
import { sidebarGroups } from "../lib/homeAgent.ts";
import type { AgentSummary } from "../lib/ops.ts";
import { waitingLabel } from "../lib/waiting.ts";
import { Avatar } from "./Avatar.tsx";
import { HiddenThreadRows, ShowHiddenToggle } from "./HiddenThreads.tsx";
import { Menu, type MenuItem } from "./Menu.tsx";
import {
  errorText,
  PANEL_ID,
  useAgents,
  useCurrentAgent,
  useHiddenThreads,
  useShowHidden,
} from "./shared.ts";
import { UnreadMark } from "./UnreadMark.tsx";

interface SectionView {
  id: string;
  name: string;
  collapsed: boolean;
}

interface DropAt {
  sectionId: string | null;
  before: string | null;
}

function RightMark({ agent }: { agent: AgentSummary }) {
  // The avatar's ring and dots show work; the column keeps what waits and the unread count.
  return (
    <>
      {agent.needsYou > 0 ? (
        <span
          className="rounded-full bg-warning/20 px-1.5 text-[11px] font-medium leading-5 text-warning-text"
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
      className="w-full rounded-md border border-input bg-transparent px-2 py-0.5 text-xs outline-none focus:border-ring"
    />
  );
}

function AgentRow({
  agent,
  active,
  sections,
  dropBefore,
  draggable,
  onOpen,
  onMove,
  onNewSectionFor,
  onArchive,
  onDragStart,
  onDragOverRow,
  onDragEnd,
}: {
  agent: AgentSummary;
  active: boolean;
  sections: SectionView[];
  dropBefore: boolean;
  draggable: boolean;
  onOpen: () => void;
  onMove: (sectionId: string | null) => void;
  onNewSectionFor: () => void;
  onArchive: () => void;
  onDragStart: () => void;
  onDragOverRow: (e: DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
}) {
  const [menu, setMenu] = useState(false);
  const when = lastWhen(agent.lastAt);
  const here =
    agent.sectionId && sections.some((s) => s.id === agent.sectionId) ? agent.sectionId : null;
  const items: MenuItem[] = [
    { label: "Move to", heading: true },
    ...sections.map((s) => ({
      label: s.name,
      checked: here === s.id,
      disabled: here === s.id,
      onSelect: () => onMove(s.id),
    })),
    ...(sections.length
      ? [
          {
            label: "Unassigned",
            checked: here === null,
            disabled: here === null,
            onSelect: () => onMove(null),
          },
        ]
      : []),
    { label: "New section…", onSelect: onNewSectionFor },
    { label: "Archive", danger: true, onSelect: onArchive },
  ];
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: drag source and drop target
    <div
      className="group/row relative"
      draggable={draggable}
      onDragStart={(e) => {
        if (!draggable) return;
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", agent.slug);
        onDragStart();
      }}
      onDragOver={onDragOverRow}
      onDragEnd={onDragEnd}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu(true);
      }}
    >
      {dropBefore ? (
        <div className="absolute -top-px left-2 right-2 z-10 h-0.5 rounded bg-brand" />
      ) : null}
      <button
        type="button"
        onClick={onOpen}
        aria-current={active ? "page" : undefined}
        className={`flex h-14 w-full items-center gap-2.5 rounded-lg px-2 text-left hover:bg-state-hover ${active ? "bg-state-active" : ""}`}
      >
        <Avatar
          slug={agent.slug}
          name={agent.name}
          avatar={agent.avatar}
          size={40}
          activity={agent.activity}
        />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="min-w-0 flex-1 truncate text-sm font-medium leading-5">
              {agent.name}
            </span>
            {when ? (
              <span
                title={when.full}
                className={`shrink-0 text-[11px] tabular-nums leading-5 ${agent.unread ? "text-ring" : "text-muted-foreground"}`}
              >
                {when.short}
              </span>
            ) : null}
          </span>
          <span className="block truncate text-xs leading-4 text-muted-foreground">
            {agent.lastLine || agent.role || " "}
          </span>
        </span>
        <span className="flex min-w-5 shrink-0 items-center justify-end gap-1 group-focus-within/row:invisible group-hover/row:invisible">
          <RightMark agent={agent} />
        </span>
      </button>
      <div className="absolute inset-y-0 right-1.5 flex items-center opacity-0 focus-within:opacity-100 group-hover/row:opacity-100">
        <Menu open={menu} onClose={() => setMenu(false)} items={items}>
          <button
            type="button"
            aria-label={`${agent.name}: menu`}
            onClick={() => setMenu(!menu)}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground"
          >
            <Icon name="MoreHorizontal" className="size-4" />
          </button>
        </Menu>
      </div>
    </div>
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
  const [sectionMenu, setSectionMenu] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [drop, setDrop] = useState<DropAt | null>(null);
  const showHidden = useShowHidden();
  const hidden = useHiddenThreads(showHidden).data;

  const sections: SectionView[] = data?.sections ?? [];
  const agents = data?.agents ?? [];
  const order = data?.listOrder ?? "manual";
  const archived = agents.filter((a) => a.archived);
  const groups = sidebarGroups(agents, sections, order);

  const act = async (work: () => Promise<unknown>) => {
    setError("");
    try {
      await work();
      void refetch();
    } catch (err) {
      setError(errorText(err));
    }
  };
  const saveSections = (next: Array<{ id?: string; name: string; collapsed: boolean }>) =>
    act(() => rpc.call("sections.save", { sections: next }));
  const move = (slug: string, sectionId: string | null, before: string | null = null) =>
    act(() => rpc.call("agents.move", { slug, sectionId, before }));

  const addSection = async (name: string | null) => {
    const pending = adding;
    setAdding(null);
    if (!name) return;
    await act(async () => {
      const r = await rpc.call("sections.save", {
        sections: [...sections, { name, collapsed: false }],
      });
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

  const rowDragOver =
    (sectionId: string | null, list: AgentSummary[], idx: number) =>
    (e: DragEvent<HTMLDivElement>) => {
      if (!dragging) return;
      e.preventDefault();
      e.stopPropagation();
      const r = e.currentTarget.getBoundingClientRect();
      const lower = e.clientY > r.top + r.height / 2;
      const target = lower ? list[idx + 1] : list[idx];
      setDrop({ sectionId, before: target?.slug ?? null });
    };
  const finishDrop = (e: DragEvent<HTMLElement>) => {
    e.preventDefault();
    const slug = dragging;
    const at = drop;
    setDragging(null);
    setDrop(null);
    if (!slug || !at || at.before === slug) return;
    void move(slug, at.sectionId, at.before);
  };

  return (
    <nav className="flex flex-col gap-0.5 p-2" aria-label="Agents">
      {groups.map(({ section, agents: list }, gi) => {
        const sid = section?.id ?? null;
        const folded = section?.collapsed ?? false;
        const flag = list.some((a) => a.needsYou > 0)
          ? "needs"
          : list.some((a) => a.unread)
            ? "unread"
            : null;
        const showHeader = section !== null || sections.length > 0;
        const endLine = dragging && drop && drop.sectionId === sid && drop.before === null;
        return (
          // biome-ignore lint/a11y/noStaticElementInteractions: drop target for a section
          <div
            key={sid ?? "unassigned"}
            className={gi > 0 && showHeader ? "mt-2" : ""}
            onDragOver={(e) => {
              if (!dragging) return;
              e.preventDefault();
              if (!drop || drop.sectionId !== sid) setDrop({ sectionId: sid, before: null });
            }}
            onDrop={finishDrop}
          >
            {showHeader ? (
              <div className="group/sec flex h-7 items-center gap-1 px-2">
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
                ) : (
                  <button
                    type="button"
                    disabled={!section}
                    aria-expanded={section ? !folded : undefined}
                    onClick={() =>
                      section &&
                      void saveSections(
                        sections.map((x) =>
                          x.id === section.id ? { ...x, collapsed: !x.collapsed } : x,
                        ),
                      )
                    }
                    className="flex min-w-0 flex-1 items-center gap-1 text-left text-[11px] font-medium text-muted-foreground hover:text-foreground disabled:hover:text-muted-foreground"
                  >
                    {section ? (
                      <Icon
                        name={folded ? "ChevronRight" : "ChevronDown"}
                        className="size-3 shrink-0"
                      />
                    ) : null}
                    <span className="truncate">{section?.name ?? "Unassigned"}</span>
                    {folded && list.some((a) => a.activity.thinking) ? (
                      <span
                        className="ml-1 size-2 rounded-full border border-brand/30 border-t-brand animate-spin motion-reduce:animate-none"
                        title="Thinking"
                      />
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
                  <div className="opacity-0 focus-within:opacity-100 group-hover/sec:opacity-100">
                    <Menu
                      open={sectionMenu === section.id}
                      onClose={() => setSectionMenu(null)}
                      items={sectionItems(section, gi)}
                    >
                      <button
                        type="button"
                        aria-label={`${section.name}: menu`}
                        onClick={() =>
                          setSectionMenu(sectionMenu === section.id ? null : section.id)
                        }
                        className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground"
                      >
                        <Icon name="MoreHorizontal" className="size-3.5" />
                      </button>
                    </Menu>
                  </div>
                ) : null}
              </div>
            ) : null}
            {folded
              ? null
              : list.map((a, i) => (
                  <div key={a.slug}>
                    <AgentRow
                      agent={a}
                      active={a.slug === current}
                      sections={sections}
                      dropBefore={!!dragging && drop?.sectionId === sid && drop.before === a.slug}
                      draggable={order === "manual"}
                      onOpen={() => navigate.toPluginPanel(PANEL_ID, { subPath: a.slug })}
                      onMove={(to) => void move(a.slug, to)}
                      onNewSectionFor={() => setAdding({ moveSlug: a.slug })}
                      onArchive={() => void act(() => rpc.call("agents.archive", { slug: a.slug }))}
                      onDragStart={() => setDragging(a.slug)}
                      onDragOverRow={rowDragOver(sid, list, i)}
                      onDragEnd={() => {
                        setDragging(null);
                        setDrop(null);
                      }}
                    />
                    {showHidden && hidden?.[a.slug] ? (
                      <HiddenThreadRows
                        rows={hidden[a.slug]?.rows ?? []}
                        total={hidden[a.slug]?.total ?? 0}
                      />
                    ) : null}
                  </div>
                ))}
            {endLine && !folded ? <div className="mx-2 h-0.5 rounded bg-brand" /> : null}
          </div>
        );
      })}
      {adding ? (
        <div className="mt-2 px-2">
          <NameField
            initial=""
            placeholder="Section name"
            onDone={(name) => void addSection(name)}
          />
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
          className="flex h-8 items-center gap-1.5 rounded-md px-2 text-sm text-muted-foreground hover:bg-state-hover hover:text-foreground"
        >
          <Icon name="Plus" className="size-4" /> New agent
        </button>
        <button
          type="button"
          onClick={() => setAdding({ moveSlug: null })}
          className="flex h-8 items-center gap-1.5 rounded-md px-2 text-sm text-muted-foreground hover:bg-state-hover hover:text-foreground"
        >
          <Icon name="Plus" className="size-4" /> New section
        </button>
      </div>
      <ShowHiddenToggle className="h-8 self-start" />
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
            onClick={() => setShowArchived(!showArchived)}
            aria-expanded={showArchived}
          >
            Archived · {archived.length}
          </button>
          {showArchived
            ? archived.map((a) => (
                <button
                  key={a.slug}
                  type="button"
                  onClick={() => navigate.toPluginPanel(PANEL_ID, { subPath: a.slug })}
                  aria-current={a.slug === current ? "page" : undefined}
                  className={`flex h-10 w-full items-center gap-2 rounded-lg px-2 text-left text-sm text-muted-foreground hover:bg-state-hover ${a.slug === current ? "bg-state-active" : ""}`}
                >
                  <Avatar slug={a.slug} name={a.name} avatar={a.avatar} size={28} />
                  <span className="truncate">{a.name}</span>
                </button>
              ))
            : null}
        </div>
      ) : null}
    </nav>
  );
}
