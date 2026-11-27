// The Agents page (spec 9): agent list, one chat per agent, task cards,
// composer, task drill-down tab and memory tab.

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
import type { AgentSummary } from "../lib/ops.ts";
import { FILE_LIMITS } from "../lib/types.ts";
import { AgentChat } from "./Chat.tsx";
import { decodeSlug, elapsed } from "./format.ts";
import { errorText, MEMORY_TAB, PANEL_ID, useAgents, useTasks } from "./shared.ts";

export { useAgents };

/** Navigation badge (spec 7.12). */
export function useAgentsBadge() {
  const { data } = useAgents();
  const agents = data?.agents ?? [];
  const needs = agents.reduce((n, a) => n + (a.archived ? 0 : a.needsYou), 0);
  if (needs > 0)
    return {
      count: needs,
      tone: "warning" as const,
      label: `${needs} need${needs === 1 ? "s" : ""} you`,
    };
  if (agents.some((a) => !a.archived && a.unread)) return { label: "New results" };
  return null;
}

// ----- sidebar -----------------------------------------------------------------

function AgentRow({
  agent,
  active,
  onOpen,
}: {
  agent: AgentSummary;
  active: boolean;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-current={active ? "page" : undefined}
      className={`flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-state-hover ${active ? "bg-state-active" : ""}`}
    >
      <span className="mt-1.5 inline-block size-2 shrink-0 rounded-full" aria-hidden="true">
        {agent.unread ? <span className="block size-2 rounded-full bg-foreground" /> : null}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate font-medium">{agent.name}</span>
          {agent.running > 0 || agent.working ? (
            <Icon
              name="Loader"
              className="size-3.5 animate-spin text-muted-foreground"
              aria-label="working"
            />
          ) : null}
          {agent.needsYou > 0 ? (
            <span
              className="rounded bg-warning/20 px-1 text-[11px] font-medium text-warning-text"
              title={`${agent.needsYou} need you`}
            >
              {agent.needsYou}
            </span>
          ) : null}
        </span>
        {agent.lastLine ? (
          <span className="block truncate text-xs text-muted-foreground">{agent.lastLine}</span>
        ) : null}
      </span>
    </button>
  );
}

export function AgentList({ subPath }: { subPath: string }) {
  const { data } = useAgents();
  const navigate = useBbNavigate();
  const current = decodeSlug(subPath);
  const agents = data?.agents ?? [];
  const active = agents.filter((a) => !a.archived);
  const archived = agents.filter((a) => a.archived);
  const [showArchived, setShowArchived] = useState(false);
  return (
    <nav className="flex h-full flex-col gap-1 p-2" aria-label="Agents">
      {active.map((a) => (
        <AgentRow
          key={a.slug}
          agent={a}
          active={a.slug === current}
          onOpen={() => navigate.toPluginPanel(PANEL_ID, { subPath: a.slug })}
        />
      ))}
      <Button
        variant="ghost"
        size="sm"
        className="mt-1 justify-start"
        onClick={() => navigate.toPluginPanel(PANEL_ID, { subPath: "new" })}
      >
        <Icon name="Plus" /> New agent
      </Button>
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
                <AgentRow
                  key={a.slug}
                  agent={a}
                  active={a.slug === current}
                  onOpen={() => navigate.toPluginPanel(PANEL_ID, { subPath: a.slug })}
                />
              ))
            : null}
        </div>
      ) : null}
    </nav>
  );
}

// ----- header -------------------------------------------------------------------

export function AgentHeaderTitle({ subPath }: { subPath: string }) {
  const { data } = useAgents();
  const slug = decodeSlug(subPath);
  const agent = data?.agents.find((a) => a.slug === slug);
  if (!agent) return <span className="font-medium">Agents</span>;
  const parts = [
    agent.running > 0 ? `${agent.running} working` : "",
    agent.needsYou > 0 ? `${agent.needsYou} need you` : "",
  ].filter(Boolean);
  return (
    <span className="flex min-w-0 items-baseline gap-2">
      <span className="truncate font-medium">{agent.name}</span>
      {parts.length ? (
        <span className="truncate text-xs text-muted-foreground">{parts.join(" · ")}</span>
      ) : null}
    </span>
  );
}

export function AgentHeaderActions({ subPath }: { subPath: string }) {
  const slug = decodeSlug(subPath);
  const { data } = useAgents();
  const rpc = useRpc<typeof rpcContract>();
  const panel = useAppPanel();
  const navigate = useBbNavigate();
  const [message, setMessage] = useState("");
  const agent = data?.agents.find((a) => a.slug === slug);
  if (!agent) return null;
  const run = async (work: () => Promise<string>) => {
    try {
      setMessage(await work());
    } catch (err) {
      setMessage(errorText(err));
    }
    setTimeout(() => setMessage(""), 6000);
  };
  return (
    <div className="flex items-center gap-1">
      {message ? (
        <span className="max-w-64 truncate text-xs text-muted-foreground" role="status">
          {message}
        </span>
      ) : null}
      <Button variant="ghost" size="sm" onClick={() => panel.openTab({ tab: MEMORY_TAB })}>
        Memory
      </Button>
      {!agent.archived ? (
        <>
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              void run(async () => {
                const r = await rpc.call("agent.reset", { slug });
                return r.cleared ? "Context reset." : `Not reset: ${r.reason ?? ""}`;
              })
            }
          >
            Reset context
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              void run(async () => {
                const r = await rpc.call("agents.archive", { slug });
                return r.kept.length
                  ? `Archived. Kept: ${r.kept.map((k) => `${k.title} (${k.reason}) ${k.path}`).join("; ")}`
                  : "Archived.";
              })
            }
          >
            Archive
          </Button>
        </>
      ) : (
        <Button
          variant="ghost"
          size="sm"
          onClick={() =>
            void run(async () => {
              await rpc.call("agents.unarchive", { slug });
              return "Restored.";
            })
          }
        >
          Restore
        </Button>
      )}
      {data?.diagnostics && agent.hasFrontDesk ? (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => navigate.toPluginPanel(PANEL_ID, { subPath: `${slug}/diagnostics` })}
        >
          Open front-desk thread
        </Button>
      ) : null}
    </div>
  );
}

// ----- new agent ------------------------------------------------------------------

function NewAgent({ onCreated }: { onCreated: (slug: string) => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const [name, setName] = useState("");
  const [role, setRole] = useState("");
  const [paths, setPaths] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const bindings = paths
        .split("\n")
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => (p.startsWith("proj_") ? { projectId: p, note: "" } : { path: p, note: "" }));
      const agent = await rpc.call("agents.create", { name, role, bindings });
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

export function AgentsPage({ subPath }: { subPath: string }) {
  const { data, isLoading } = useAgents();
  const navigate = useBbNavigate();
  const [first, second] = subPath.split("/");
  const slug = decodeSlug(first ?? "");
  const agents = data?.agents ?? [];
  if (isLoading && !data) return <p className="p-4 text-sm text-muted-foreground">Loading…</p>;
  if (slug === "new" || agents.length === 0)
    return (
      <NewAgent
        onCreated={(s) => navigate.toPluginPanel(PANEL_ID, { subPath: s, replace: true })}
      />
    );
  const agent = agents.find((a) => a.slug === slug) ?? agents.find((a) => !a.archived) ?? agents[0];
  if (!agent) return null;
  if (second === "diagnostics") return <Diagnostics slug={agent.slug} />;
  return (
    <AgentChat
      key={agent.slug}
      slug={agent.slug}
      agentName={agent.name}
      personalProjectId={data?.personalProjectId ?? null}
      hostId={data?.primaryHostId ?? null}
      defaultModel={agent.defaultModel}
      onOpenFiles={() => undefined}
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

const FILES = [
  { file: "identity" as const, label: "Identity and standing rules", limit: FILE_LIMITS.identity },
  { file: "memory" as const, label: "Memory", limit: FILE_LIMITS.memory },
  { file: "state" as const, label: "Where we are", limit: FILE_LIMITS.state },
];

function FileEditor({
  slug,
  file,
  label,
  limit,
}: {
  slug: string;
  file: "identity" | "memory" | "state";
  label: string;
  limit: number;
}) {
  const q = useRpcQuery({ contract: rpcContract, method: "files.read", input: { slug, file } });
  const rpc = useRpc<typeof rpcContract>();
  const [draft, setDraft] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const value = draft ?? q.data?.content ?? "";
  const bytes = new TextEncoder().encode(value).length;
  const save = async () => {
    if (!q.data) return;
    try {
      const r = await rpc.call("files.write", {
        slug,
        file,
        content: value,
        expectedSha256: q.data.sha256,
      });
      if ("conflict" in r) setMsg("Changed elsewhere; reload and edit again.");
      else {
        setMsg("Saved.");
        setDraft(null);
        void q.refetch();
      }
    } catch (err) {
      setMsg(errorText(err));
    }
  };
  return (
    <section className="space-y-1">
      <div className="flex items-baseline justify-between text-sm">
        <span className="font-medium">{label}</span>
        <span
          className={`text-xs ${bytes > limit ? "text-destructive-text" : "text-muted-foreground"}`}
        >
          {bytes} / {limit} bytes
        </span>
      </div>
      <textarea
        className="min-h-32 w-full rounded-md border border-input bg-transparent px-2 py-1.5 font-mono text-xs"
        value={value}
        onChange={(e) => setDraft(e.target.value)}
        aria-label={label}
      />
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          disabled={draft === null || bytes > limit}
          onClick={() => void save()}
        >
          Save
        </Button>
        {msg ? <span className="text-xs text-muted-foreground">{msg}</span> : null}
      </div>
    </section>
  );
}

export function MemoryTab({ subPath }: { subPath: string }) {
  const { data } = useAgents();
  const slug = decodeSlug(subPath) || data?.agents[0]?.slug || "";
  if (!slug || slug === "new")
    return <p className="p-3 text-sm text-muted-foreground">Open an agent first.</p>;
  return (
    <div className="space-y-4 overflow-y-auto p-3">
      {FILES.map((f) => (
        <FileEditor key={`${slug}:${f.file}`} slug={slug} {...f} />
      ))}
      <p className="text-xs text-muted-foreground">
        Identity changes reach the agent after its next context reset.
      </p>
    </div>
  );
}
