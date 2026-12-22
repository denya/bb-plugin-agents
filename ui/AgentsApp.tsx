// The Agents page: agent list, one chat per agent, task cards,
// composer, task drill-down tab; the Agent tab is in AgentPanel.tsx.

import {
  ThreadChat,
  experimental_useAppPanel as useAppPanel,
  useBbNavigate,
  useRpc,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { rpcContract } from "../contract.ts";
import {
  BACKGROUND,
  backgroundLabel,
  HEADER_PARTS,
  MENU_PARTS,
  PARTS,
  routinesLabel,
} from "../lib/agentNav.ts";
import { toggleLabel } from "../lib/background.ts";
import { Avatar } from "./Avatar.tsx";
import { AgentChat } from "./Chat.tsx";
import { decodeSlug, elapsed } from "./format.ts";
import { Menu, type MenuItem } from "./Menu.tsx";
import { AgentsOverview } from "./Overview.tsx";
import {
  isNarrow,
  type PanelPart,
  requestScroll,
  setPanelPart,
  toggleBackground,
  useBackgroundOpen,
} from "./panelState.ts";
import { SwitcherButton } from "./Switcher.tsx";
import {
  AGENT_TAB,
  errorText,
  PANEL_ID,
  resolveAgent,
  TASK_TAB,
  useAgents,
  useCurrentAgent,
  useTasks,
} from "./shared.ts";

export { useAgents };

/** Navigation badge. */
export function useAgentsBadge() {
  const { data } = useAgents();
  const agents = data?.agents ?? [];
  const needs = agents.reduce((n, a) => n + (a.archived ? 0 : a.needsYou), 0);
  if (needs > 0)
    return {
      count: needs,
      tone: "warning" as const,
      label: `${needs} wait${needs === 1 ? "s" : ""} on you`,
    };
  if (agents.some((a) => !a.archived && a.unread)) return { label: "New results" };
  return null;
}

export { AgentList } from "./Sidebar.tsx";

// ----- header -------------------------------------------------------------------

// The header resolves its agent like the page (useCurrentAgent); on the panel
// root (the house) there is none and it reads "Agents".
export function AgentHeaderTitle({ subPath }: { subPath: string }) {
  const panel = useAppPanel();
  const agent = useCurrentAgent(subPath);
  const bgOpen = useBackgroundOpen();
  if (!agent) return <span className="font-medium">Agents</span>;
  const status = toggleLabel(
    agent.activity.working,
    agent.needsYou,
    agent.asks,
    agent.activity.waiting,
  );
  return (
    <span className="flex min-w-0 items-center gap-1.5 sm:gap-2">
      <button
        type="button"
        onClick={() => {
          setPanelPart(agent.slug, "settings");
          panel.openTab({ tab: AGENT_TAB });
        }}
        className="flex min-w-0 items-center gap-2 rounded-md hover:opacity-80"
        aria-label={`${agent.name}: settings`}
      >
        {/* No avatar on a phone: at 360 px it left the name three letters.
            The ⋯ button carries a dot for running work there instead. */}
        <span className="hidden shrink-0 sm:flex">
          <Avatar
            slug={agent.slug}
            name={agent.name}
            avatar={agent.avatar}
            size={28}
            activity={agent.activity}
          />
        </span>
        <span className="truncate font-medium">{agent.name}</span>
      </button>
      {status ? (
        // The status toggles the background-work panel: no extra header icon.
        // Hidden on a phone, where it would squeeze the name: ⋯ has it there.
        <button
          type="button"
          onClick={toggleBackground}
          aria-pressed={bgOpen}
          aria-label={`${status}: ${bgOpen ? "hide" : "show"} background work`}
          title={bgOpen ? "Hide background work" : "Show background work"}
          className={`hidden h-7 min-w-0 shrink-[2] items-center gap-1 rounded-full px-2 text-xs hover:bg-state-hover hover:text-foreground sm:flex ${
            bgOpen ? "bg-state-hover text-foreground" : "text-muted-foreground"
          } ${agent.needsYou > 0 ? "text-warning-text" : ""}`}
        >
          <Icon name="agents-background" fallback="Loader" className="size-3.5 shrink-0" />
          <span className="truncate">{status}</span>
        </button>
      ) : null}
    </span>
  );
}

// AGT-120: 40 px on a phone (a finger's target); the panel parts move into ⋯
// there, so the agent name keeps its room at 360 px.
const HEADER_BTN =
  "flex size-10 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground sm:size-8";

export function AgentHeaderActions({ subPath }: { subPath: string }) {
  const panel = useAppPanel();
  const [menu, setMenu] = useState(false);
  const agent = useCurrentAgent(subPath);
  const bgOpen = useBackgroundOpen();
  const { data } = useAgents();
  const rpc = useRpc<typeof rpcContract>();
  if (!agent)
    return (
      <div className="flex shrink-0 items-center" data-agents-panel="">
        <SwitcherButton className={HEADER_BTN} />
      </div>
    );
  const slug = agent.slug;
  const open = (part: PanelPart) => {
    setPanelPart(slug, part);
    panel.openTab({ tab: AGENT_TAB });
  };
  const btn = HEADER_BTN;
  const icon = (part: PanelPart) => (
    <Icon name={PARTS[part].icon} fallback={PARTS[part].fallback} className="size-4" />
  );
  // Starred, Artifacts and Routines stay one tap away; settings are in ⋯.
  const live = agent.running + agent.needsYou;
  const label = (part: PanelPart) =>
    part === "routines" ? routinesLabel(agent.routines) : PARTS[part].label;
  const items: MenuItem[] = [
    // Always here, also when nothing runs and the title shows no status.
    {
      label: backgroundLabel(bgOpen, live),
      icon: <Icon name={BACKGROUND.icon} fallback={BACKGROUND.fallback} className="size-4" />,
      onSelect: toggleBackground,
    },
    // On a phone the header's own parts are here too (AGT-120).
    ...(isNarrow() ? HEADER_PARTS : []).map((part) => ({
      label: label(part),
      icon: icon(part),
      onSelect: () => open(part),
    })),
    ...(data && !data.probesStopped
      ? [
          {
            label: "Stop all probes",
            icon: <Icon name="CircleStop" className="size-4" />,
            onSelect: () => void rpc.call("probes.stop", { on: true }).catch(() => undefined),
          },
        ]
      : []),
    ...MENU_PARTS.map((part) => ({
      label: PARTS[part].label,
      icon: icon(part),
      onSelect: () => open(part),
    })),
  ];
  return (
    <div className="flex shrink-0 items-center sm:gap-0.5" data-agents-panel="">
      <SwitcherButton className={btn} />
      {HEADER_PARTS.map((part) => (
        <button
          key={part}
          type="button"
          aria-label={label(part)}
          title={label(part)}
          onClick={() => open(part)}
          className={`${btn} max-sm:hidden`}
        >
          {icon(part)}
        </button>
      ))}
      <Menu open={menu} onClose={() => setMenu(false)} items={items}>
        <button
          type="button"
          aria-label="More: background work, settings"
          aria-haspopup="menu"
          aria-expanded={menu}
          title="Background work, settings, memory, skills, threads"
          onClick={() => setMenu((m) => !m)}
          className={`${btn} relative`}
        >
          <Icon name="Ellipsis" fallback="MoreHorizontal" className="size-4" />
          {live > 0 ? (
            // A phone hides the status in the title: ⋯ carries the count (AGT-120).
            <span
              aria-hidden
              className={`absolute right-0.5 top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-none tabular-nums sm:hidden ${
                agent.needsYou > 0
                  ? "border border-warning bg-background text-warning-text"
                  : "bg-foreground text-background"
              }`}
            >
              {live}
            </span>
          ) : null}
        </button>
      </Menu>
    </div>
  );
}

// ----- new agent ------------------------------------------------------------------

function NewAgent({
  sectionId,
  onCreated,
}: {
  sectionId: string | null;
  onCreated: (slug: string) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [name, setName] = useState("");
  const [role, setRole] = useState("");
  const [paths, setPaths] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const presets = useRpcQuery({ contract: rpcContract, method: "presets.list", input: null });
  const fromPreset = async (preset: string) => {
    setBusy(true);
    setError("");
    try {
      const agent = await rpc.call("agents.create", {
        name: "",
        role: "",
        bindings: [],
        sectionId,
        preset,
      });
      onCreated(agent.slug);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const bindings = paths
        .split("\n")
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => (p.startsWith("proj_") ? { projectId: p, note: "" } : { path: p, note: "" }));
      const agent = await rpc.call("agents.create", { name, role, bindings, sectionId });
      onCreated(agent.slug);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mx-auto w-full max-w-xl space-y-4 p-5">
      <h2 className="text-base font-medium">New agent</h2>
      <p className="text-sm text-muted-foreground">
        An agent is a topic: money, one client, one product. It keeps its own chat, memory and
        background work.
      </p>
      {presets.data?.items.length ? (
        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">Start from a ready agent</p>
          <div className="grid gap-2 sm:grid-cols-3">
            {presets.data.items.map((p) => (
              <button
                key={p.id}
                type="button"
                disabled={busy}
                onClick={() => void fromPreset(p.id)}
                className="flex items-start gap-2.5 rounded-xl border border-border p-3 text-left hover:bg-state-hover disabled:opacity-50"
              >
                <span className="text-2xl leading-none">{p.emoji}</span>
                <span className="min-w-0">
                  <span className="block text-sm font-medium">{p.name}</span>
                  <span className="block text-xs text-muted-foreground">{p.blurb}</span>
                </span>
              </button>
            ))}
          </div>
          <p className="pt-2 text-xs font-medium text-muted-foreground">Or make your own</p>
        </div>
      ) : null}
      <label className="block space-y-1 text-sm" htmlFor="agents-new-name">
        <span>Name</span>
        <Input
          id="agents-new-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Travel"
          maxLength={80}
        />
      </label>
      <label className="block space-y-1 text-sm">
        <span>Role, in one or two sentences</span>
        <textarea
          className="min-h-20 w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm"
          value={role}
          onChange={(e) => setRole(e.target.value)}
          placeholder="Keeps my taxes, bills and bank statements in order."
        />
      </label>
      <label className="block space-y-1 text-sm">
        <span>Folders or project ids it works in (optional, one per line)</span>
        <textarea
          className="min-h-14 w-full rounded-md border border-input bg-transparent px-3 py-2 font-mono text-xs"
          value={paths}
          onChange={(e) => setPaths(e.target.value)}
        />
      </label>
      {error ? (
        <p className="text-sm text-destructive-text" role="alert">
          {error}
        </p>
      ) : null}
      <Button disabled={busy || !name.trim()} onClick={() => void submit()}>
        Create agent
      </Button>
    </div>
  );
}

// ----- stream ------------------------------------------------------------------------

function Diagnostics({ slug }: { slug: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const [threadId, setThreadId] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    void rpc
      .call("frontdesk.thread", { slug, purpose: "diagnostics" })
      .then((r) => setThreadId(r.threadId));
  }, [rpc, slug]);
  if (threadId === undefined) return <p className="p-4 text-sm text-muted-foreground">Loading…</p>;
  if (!threadId)
    return (
      <p className="p-4 text-sm text-muted-foreground">
        Diagnostics are off, or the agent has no conversation yet.
      </p>
    );
  return <ThreadChat threadId={threadId} variant="timeline" />;
}

/** B-211: the page carries the panel mark (and the agent in view) for the Cmd+K switcher. */
export function AgentsPage({ subPath }: { subPath: string }) {
  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-clip"
      data-agents-panel=""
      data-agents-current={decodeSlug(subPath.split("/")[0] ?? "")}
    >
      <AgentsPageBody subPath={subPath} />
    </div>
  );
}

function AgentsPageBody({ subPath }: { subPath: string }) {
  const { data, isLoading, refetch } = useAgents();
  const rpc = useRpc<typeof rpcContract>();
  const again = () => void refetch();
  const panel = useAppPanel();
  const navigate = useBbNavigate();
  const [first, second] = subPath.split("/");
  const slug = decodeSlug(first ?? "");
  const agents = data?.agents ?? [];
  if (isLoading && !data) return <p className="p-4 text-sm text-muted-foreground">Loading…</p>;
  if (slug === "new" || agents.length === 0)
    return (
      <NewAgent
        sectionId={slug === "new" ? (second ?? null) : null}
        onCreated={(s) => navigate.toPluginPanel(PANEL_ID, { subPath: s, replace: true })}
      />
    );
  // The house selects no agent: the list of agents, on a phone and a wide screen alike.
  const agent = resolveAgent(data, slug);
  if (!agent)
    return (
      <AgentsOverview
        agents={agents}
        sections={data?.sections ?? []}
        order={data?.listOrder ?? "manual"}
        housePaused={data?.housePaused ?? null}
        probesStopped={data?.probesStopped ?? false}
        activeProbes={data?.activeProbes ?? 0}
        onOpen={(s) => navigate.toPluginPanel(PANEL_ID, { subPath: s })}
        onOpenWork={(r) => {
          if (r.entryId) {
            requestScroll(r.chat, r.entryId);
            navigate.toPluginPanel(PANEL_ID, { subPath: r.chat });
          } else if (r.routed && r.threadId) navigate.toThread(r.threadId);
          else if (
            !r.ref ||
            !panel.openTab({
              tab: TASK_TAB,
              params: { slug: r.slug, task: r.ref, thread: r.threadId, title: r.title },
              title: r.title,
            })
          )
            navigate.toPluginPanel(PANEL_ID, { subPath: r.chat });
        }}
        actions={{
          pauseAll: (on) => void rpc.call("agents.pause", { slug: null, on }).then(again, again),
          stopProbes: (on) => void rpc.call("probes.stop", { on }).then(again, again),
          // A failed call shows as the row not changing; the list reloads either way.
          move: (s, sectionId) =>
            void rpc.call("agents.move", { slug: s, sectionId, before: null }).then(again, again),
          // AGT-16: settles once the list has the new order (or the old one, on failure).
          reorder: async (s, at) => {
            await rpc.call("agents.move", { slug: s, ...at }).catch(() => undefined);
            await refetch();
          },
          archive: (s) => void rpc.call("agents.archive", { slug: s }).then(again, again),
          markRead: (s) => void rpc.call("chat.markAllRead", { slug: s }).then(again, again),
        }}
      />
    );
  if (second === "diagnostics") return <Diagnostics slug={agent.slug} />;
  return (
    <AgentChat
      key={agent.slug}
      slug={agent.slug}
      agentName={agent.name}
      personalProjectId={data?.personalProjectId ?? null}
      hostId={data?.primaryHostId ?? null}
      defaultModel={agent.defaultModel}
      workerModel={agent.workerModel}
      onOpenFiles={() => {
        setPanelPart(agent.slug, "files");
        panel.openTab({ tab: AGENT_TAB });
      }}
    />
  );
}

// ----- tabs ----------------------------------------------------------------------------------

export function TaskTab({ subPath, params }: { subPath: string; params?: unknown }) {
  const p = (params ?? {}) as { slug?: unknown; task?: unknown; thread?: unknown; title?: unknown };
  const fallbackThread = typeof p.thread === "string" ? p.thread : null;
  const fallbackTitle = typeof p.title === "string" ? p.title : "";
  const slug = typeof p.slug === "string" ? p.slug : decodeSlug(subPath);
  const ref = typeof p.task === "string" ? p.task : "";
  const tasks = useTasks(slug);
  const rpc = useRpc<typeof rpcContract>();
  const [msg, setMsg] = useState("");
  const task = tasks.data?.tasks.find((t) => t.ref === ref);
  if (!task) {
    if (tasks.isLoading) return <p className="p-3 text-sm text-muted-foreground">Loading…</p>;
    if (!fallbackThread)
      return <p className="p-3 text-sm text-muted-foreground">This work is no longer listed.</p>;
    // An old task pruned from tasks.json: its card still knows the worker.
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="border-b border-border px-3 py-2 text-sm font-medium">{fallbackTitle}</div>
        <div className="min-h-0 flex-1">
          <ThreadChat threadId={fallbackThread} variant="compact" />
        </div>
      </div>
    );
  }
  const live = task.state === "running" || task.state === "starting" || task.state === "queued";
  const run = async (method: "tasks.stop" | "tasks.close") => {
    try {
      const r = await rpc.call(method, { slug, task: ref });
      setMsg("kept" in r && r.kept ? `Kept: ${r.kept}` : "");
    } catch (err) {
      setMsg(errorText(err));
    }
  };
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="space-y-1 border-b border-border px-3 py-2 text-sm">
        <div className="font-medium">{task.title}</div>
        <div className="text-xs text-muted-foreground">
          {task.state.replace("_", " ")} · {task.modelLabel} · {task.whereLabel}
          {task.startedAt
            ? ` · ${elapsed(task.startedAt, task.finishedAt ? Date.parse(task.finishedAt) : Date.now())}`
            : ""}
        </div>
        <div className="flex gap-1">
          {live ? (
            <Button size="sm" variant="ghost" onClick={() => void run("tasks.stop")}>
              Stop
            </Button>
          ) : null}
          {task.state !== "closed" && !live ? (
            <Button size="sm" variant="ghost" onClick={() => void run("tasks.close")}>
              Close
            </Button>
          ) : null}
          {msg ? <span className="self-center text-xs text-muted-foreground">{msg}</span> : null}
        </div>
      </div>
      <div className="min-h-0 flex-1">
        {task.threadId ? (
          <ThreadChat threadId={task.threadId} variant="compact" />
        ) : (
          <p className="p-3 text-sm text-muted-foreground">Not started yet.</p>
        )}
      </div>
    </div>
  );
}
