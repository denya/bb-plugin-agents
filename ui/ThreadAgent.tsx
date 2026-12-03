// The agent of a thread, on BB's own thread surfaces: a menu
// entry, a row under the header, a row in Info and a mark on the sidebar row.
// All read one keyed query, so a change in one place shows in the others.

import {
  experimental_DetailRow as DetailRow,
  type ExperimentalThreadRowMetadataRegistration,
  type ExperimentalThreadHeaderRowProps as HeaderRowProps,
  type PluginThreadActionRegistration,
  useBbNavigate,
  experimental_usePluginId as usePluginId,
  useRpc,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  useSdk,
  useSettings,
  experimental_useSidebarThreads as useSidebarThreads,
} from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { Icon } from "@/components/ui/icon";
import { rpcContract } from "../contract.ts";
import { agentMenuEntry } from "../lib/agentMenu.ts";
import type { AgentSummary } from "../lib/ops.ts";
import { rowMark } from "../lib/rowMark.ts";
import { Avatar, initials } from "./Avatar.tsx";
import { Menu, type MenuItem } from "./Menu.tsx";
import { setPanelPart } from "./panelState.ts";
import { PANEL_ID, useAgents } from "./shared.ts";

const NONE = "__none";

function useThreadRows(threadIds: readonly string[]) {
  const q = useRpcKeyedQuery({
    contract: rpcContract,
    method: "bindings.forThreads",
    keys: threadIds,
  });
  return q.data ?? {};
}

/** Agents the user can pick: active ones; test agents only with diagnostics or when current. */
function pickable(agents: readonly AgentSummary[], diagnostics: boolean, current: string | null) {
  return agents.filter((a) => !a.archived && (!a.testAgent || diagnostics || a.slug === current));
}

const labelOf = (a: AgentSummary) =>
  a.avatar?.kind === "emoji" ? `${a.avatar.value} ${a.name}` : a.name;

// ----- the menu entry --------------------------------------------------------------

function useActionData({ threadIds }: { threadIds: readonly string[] }) {
  const rpc = useRpc<typeof rpcContract>();
  const rows = useThreadRows(threadIds);
  const { data } = useAgents();
  return { rows, agents: data?.agents ?? [], diagnostics: data?.diagnostics ?? false, rpc };
}
type ActionData = ReturnType<typeof useActionData>;

export const threadAgentAction: PluginThreadActionRegistration<ActionData> = {
  id: "agent",
  title: "Agent",
  icon: "Bot",
  group: "2_organize",
  useData: useActionData,
  item({ thread, data }) {
    const row = data?.rows[thread.id];
    const entry = data ? agentMenuEntry(row) : null;
    // While the row loads the entry is there, greyed, instead of missing.
    if (!data || !row || !entry)
      return { label: "Agent", detail: "…", icon: "Bot", disabled: true, run: () => {} };
    if (entry.kind === "disabled")
      return { label: "Agent", detail: entry.detail, icon: "Bot", disabled: true, run: () => {} };
    const current = row.agent?.slug ?? null;
    return {
      label: "Agent",
      detail: entry.detail,
      icon: "Bot",
      choices: {
        heading: "Agent of this thread",
        items: [
          ...pickable(data.agents, data.diagnostics, current).map((a) => ({
            id: a.slug,
            label: labelOf(a),
            selected: a.slug === current,
          })),
          { id: NONE, label: "None", selected: current === null },
        ],
      },
      run: async ({ value }) => {
        if (!value) return;
        await data.rpc.call("bindings.setThread", {
          threadId: thread.id,
          agent: value === NONE ? null : value,
        });
      },
    };
  },
};

// AGT-300: BB's own "Move to section" leaves out hidden threads and child threads,
// and an agent's chat and work threads are one or the other. Its chat (a top-level
// thread) gets the same entry here, which also shows it in the list; a work thread
// sits under its agent's chat, so the entry says why it cannot move.

function useSectionData({ threadIds }: { threadIds: readonly string[] }) {
  const rows = useThreadRows(threadIds);
  // AGT-321: whether a thread is hidden comes with its row from the server; the
  // sidebar list did not carry it for the open thread's header menu.
  const sections = useSidebarThreads().sections;
  const sdk = useSdk();
  return { rows, sections, sdk };
}
type SectionData = ReturnType<typeof useSectionData>;
const NO_SECTION = "__threads";

export const threadSectionAction: PluginThreadActionRegistration<SectionData> = {
  id: "agent-section",
  title: "Move to section",
  icon: "SectionMove",
  group: "2_organize",
  order: 51,
  useData: useSectionData,
  item({ thread, data }) {
    const row = data?.rows[thread.id];
    if (!data || !row?.worker || thread.archivedAt !== null) return null;
    if (thread.parentThreadId !== null)
      return {
        label: "Move to section",
        detail: `Stays under ${row.worker.name}'s chat`,
        icon: "SectionMove",
        disabled: true,
        run: () => {},
      };
    // A shown top-level thread has BB's own entry.
    if (!row.hidden) return null;
    const here = thread.pinnedAt === null ? thread.sectionId : undefined;
    return {
      label: "Move to section",
      icon: "SectionMove",
      choices: {
        items: [
          { id: NO_SECTION, label: "Threads", selected: here === null },
          ...data.sections.map((x) => ({ id: x.id, label: x.name, selected: here === x.id })),
        ],
      },
      run: async ({ value }) => {
        if (!value) return;
        await data.sdk.threads.update({
          threadId: thread.id,
          sectionId: value === NO_SECTION ? null : value,
          visibility: "visible",
        });
      },
    };
  },
};

// ----- under the header -------------------------------------------------------------

export function ThreadAgentHeaderRow({ threadId }: HeaderRowProps) {
  const rows = useThreadRows([threadId]);
  const settings = useSettings();
  const navigate = useBbNavigate();
  const rpc = useRpc<typeof rpcContract>();
  const { data } = useAgents();
  const [menu, setMenu] = useState(false);
  const row = rows[threadId];
  if (!row?.agent || settings.values?.showAgentInThread === false) return null;
  const agent = row.agent;
  // The same check as the menu entry: a thread that cannot be bound offers no change.
  const entry = agentMenuEntry(row);
  const items: MenuItem[] =
    entry?.kind === "disabled"
      ? [
          { label: "Agent of this thread", heading: true },
          { label: entry.detail, heading: true },
        ]
      : [
          { label: "Agent of this thread", heading: true },
          ...pickable(data?.agents ?? [], data?.diagnostics ?? false, agent.slug).map((a) => ({
            label: labelOf(a),
            checked: a.slug === agent.slug,
            onSelect: () => void rpc.call("bindings.setThread", { threadId, agent: a.slug }),
          })),
          {
            label: "None",
            onSelect: () => void rpc.call("bindings.setThread", { threadId, agent: null }),
          },
        ];
  return (
    <div className="flex h-7 items-center gap-2 border-b border-border px-3 text-xs text-muted-foreground">
      <Avatar
        slug={agent.slug}
        name={agent.name}
        avatar={agent.avatar}
        size={20}
        activity={agent.activity}
      />
      <button
        type="button"
        className="truncate font-medium text-foreground hover:underline"
        onClick={() => {
          // AGT-69: from a thread, the agent opens on its Threads tab.
          setPanelPart(agent.slug, "threads");
          navigate.toPluginPanel(PANEL_ID, { subPath: agent.slug });
        }}
      >
        {agent.name}
      </button>
      {row.hereWorking ? <span>· working here</span> : null}
      <Menu open={menu} onClose={() => setMenu(false)} items={items} align="start">
        <button
          type="button"
          aria-label="Change the agent"
          onClick={() => setMenu(!menu)}
          className="flex size-5 items-center justify-center rounded hover:bg-state-hover hover:text-foreground"
        >
          <Icon name="ChevronDown" className="size-3.5" />
        </button>
      </Menu>
    </div>
  );
}

// ----- Info tab ---------------------------------------------------------------------

export function ThreadAgentInfoRow({ threadId }: { threadId: string }) {
  const rows = useThreadRows([threadId]);
  const navigate = useBbNavigate();
  const agent = rows[threadId]?.agent;
  if (!agent) return null;
  return (
    <DetailRow label="Agent" icon="Bot">
      <button
        type="button"
        className="hover:underline"
        onClick={() => navigate.toPluginPanel(PANEL_ID, { subPath: agent.slug })}
      >
        {agent.name}
      </button>
    </DetailRow>
  );
}

// ----- sidebar row mark -------------------------------------------------------------
// bb puts row marks on a second line under the title (Organize → Rows → Metadata).
// An agent's work thread, when BB's list shows it, gets a chip with the agent's
// name and a grey tint on the whole row. A bound thread gets one glyph, opt-in
// (showAgentInSidebar). No SDK slot colours a row, so the tint is a style rule
// keyed on the chip inside BB's row element (B-080).

type RowMarkData = { showBound: boolean; rows: ReturnType<typeof useThreadRows> };

// Only the innermost row: sections and parent rows are rename rows too.
const WORKER_TINT = `[data-sidebar-rename-row]:has([data-agents-worker-chip]):not(:has([data-sidebar-rename-row] [data-agents-worker-chip])){background-image:linear-gradient(color-mix(in oklab,var(--foreground) 6%,transparent),color-mix(in oklab,var(--foreground) 6%,transparent))}`;

export const threadAgentRowMark: ExperimentalThreadRowMetadataRegistration<RowMarkData> = {
  id: "agent",
  order: 50,
  useData({ threads }) {
    const settings = useSettings();
    const pluginId = usePluginId();
    const showBound = settings.values?.showAgentInSidebar === true;
    // AGT-299: every thread this plugin made, hidden ones too: BB's list shows
    // hidden threads when the user asks for them, and they need the name most.
    const keys = threads.filter((t) => showBound || t.originPluginId === pluginId).map((t) => t.id);
    const q = useRpcKeyedQuery({
      contract: rpcContract,
      method: "bindings.forThreads",
      keys,
      enabled: keys.length > 0,
    });
    return { showBound, rows: q.data ?? {} };
  },
  component({ thread, data }) {
    const row = data.rows[thread.id];
    if (row?.worker)
      return (
        <span
          data-agents-worker-chip=""
          title={`Thread of ${row.worker.name}`}
          className="inline-block h-4 max-w-[9rem] shrink-0 truncate rounded-full bg-secondary px-1.5 align-middle text-[10px] font-medium leading-4 text-secondary-foreground"
        >
          <style>{WORKER_TINT}</style>
          {row.worker.name}
        </span>
      );
    const mark = rowMark(row?.agent, data.showBound, initials);
    if (!mark) return null;
    return (
      <span
        role="img"
        aria-label={mark.label}
        title={mark.label}
        className="flex size-4 shrink-0 items-center justify-center rounded-full bg-secondary text-[9px] font-semibold leading-none"
      >
        {mark.glyph}
      </span>
    );
  },
};
