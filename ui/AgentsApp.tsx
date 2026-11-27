// The Agents page (spec 9): agent list, one chat per agent, task cards,
// composer, task drill-down tab and memory tab.

import {
  experimental_FileLink as FileLink,
  Markdown,
  ThreadChat,
  experimental_useAppPanel as useAppPanel,
  useBbNavigate,
  useRealtime,
  useRpc,
  experimental_useRpcQuery as useRpcQuery,
  useSdk,
  experimental_VoiceInputTextarea as VoiceInputTextarea,
} from "@get-bb/plugin-sdk/app";
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { rpcContract } from "../contract.ts";
import type { AgentSummary, TaskView } from "../lib/ops.ts";
import {
  FILE_LIMITS,
  type NoticeEntry,
  type PublicEntry,
  type TaskEntry,
  type UserEntry,
} from "../lib/types.ts";
import { dayLabel, decodeSlug, elapsed, streamItems, timeLabel } from "./format.ts";

const PANEL_ID = "home";
const TASK_TAB = {
  id: "task",
  context: { kind: "nav-panel" as const, panelId: PANEL_ID },
  availability: "action" as const,
};
const MEMORY_TAB = {
  id: "memory",
  context: { kind: "nav-panel" as const, panelId: PANEL_ID },
  availability: "fixed" as const,
};

function randomKey(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `ck_${Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("")}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ----- shared data hooks -----------------------------------------------------

export function useAgents() {
  const q = useRpcQuery({ contract: rpcContract, method: "agents.list", input: null });
  useRealtime("agents", () => void q.refetch());
  return q;
}

function useChat(slug: string) {
  const q = useRpcQuery({
    contract: rpcContract,
    method: "chat.list",
    input: { slug, limit: 300 },
    enabled: slug !== "",
  });
  useRealtime("agents", (payload) => {
    if ((payload as { slug?: string } | null)?.slug === slug) void q.refetch();
  });
  return q;
}

function useTasks(slug: string) {
  const q = useRpcQuery({
    contract: rpcContract,
    method: "tasks.list",
    input: { slug },
    enabled: slug !== "",
  });
  useRealtime("agents", (payload) => {
    if ((payload as { slug?: string } | null)?.slug === slug) void q.refetch();
  });
  return q;
}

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

interface CardActions {
  open: (ref: string, title: string, thread: string | null) => void;
  reply: (ref: string, title: string) => void;
  stop: (ref: string) => void;
  close: (ref: string) => void;
  retry: (ref: string) => void;
}

function stateLabel(e: TaskEntry): string {
  switch (e.event) {
    case "queued":
      return "waiting for a free slot";
    case "started":
      return "working";
    case "needs_you":
      return e.needsType === "question"
        ? "needs you"
        : e.needsType === "approval"
          ? "approval needed"
          : "question in the task";
    case "review":
      return "reply to check";
    case "result":
      return "done";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
    case "closed":
      return "closed";
  }
}

function TaskCard({
  entry,
  task,
  actions,
}: {
  entry: TaskEntry;
  task: TaskView | undefined;
  actions: CardActions;
}) {
  const [expanded, setExpanded] = useState(false);
  const running = entry.event === "started" || entry.event === "queued";
  const needs = entry.event === "needs_you";
  const hasThread = !!(task?.threadId ?? entry.thread);
  const text = entry.text ?? "";
  const long = text.split("\n").length > 8 || text.length > 700;
  const ref = entry.task;
  return (
    <article
      className={`my-2 rounded-lg border p-3 text-sm ${needs ? "border-warning bg-warning/5" : "border-border bg-card"}`}
      aria-label={`${entry.title}: ${stateLabel(entry)}`}
    >
      <header className="flex items-center gap-2">
        {running ? (
          <Icon
            name="Loader"
            className="size-3.5 animate-spin text-muted-foreground"
            aria-hidden="true"
          />
        ) : null}
        <span className="min-w-0 flex-1 truncate font-medium">{entry.title}</span>
        <span className="shrink-0 text-xs text-muted-foreground">
          {stateLabel(entry)}
          {running && task?.startedAt ? ` · ${elapsed(task.startedAt)}` : ""}
          {entry.model ? ` · ${entry.model}` : ""}
        </span>
      </header>
      {text && entry.event !== "started" && entry.event !== "queued" ? (
        <div className={`mt-2 ${long && !expanded ? "max-h-40 overflow-hidden" : ""}`}>
          {entry.event === "failed" || entry.event === "stopped" ? (
            <p className="text-muted-foreground">{text.split("\n")[0]}</p>
          ) : (
            <Markdown content={text} />
          )}
        </div>
      ) : null}
      {long && entry.event !== "failed" ? (
        <button
          type="button"
          className="mt-1 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show less" : "Show more"}
        </button>
      ) : null}
      {entry.files?.length ? (
        <ul className="mt-2 flex flex-wrap gap-2">
          {entry.files.map((f) => (
            <li
              key={`${f.target.kind}:${f.target.path}`}
              className="rounded border border-border px-2 py-0.5 text-xs"
            >
              <FileLink target={f.target}>{f.label}</FileLink>
            </li>
          ))}
        </ul>
      ) : null}
      <footer className="mt-2 flex flex-wrap gap-1">
        {running ? (
          <Button size="sm" variant="ghost" onClick={() => actions.stop(ref)}>
            Stop
          </Button>
        ) : null}
        {(needs && entry.needsType === "question") ||
        entry.event === "result" ||
        entry.event === "review" ? (
          <Button size="sm" variant="ghost" onClick={() => actions.reply(ref, entry.title)}>
            Reply
          </Button>
        ) : null}
        {hasThread ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => actions.open(ref, entry.title, task?.threadId ?? entry.thread)}
          >
            Open
          </Button>
        ) : null}
        {entry.event === "result" || entry.event === "review" ? (
          <Button size="sm" variant="ghost" onClick={() => actions.close(ref)}>
            Close
          </Button>
        ) : null}
        {entry.event === "failed" || entry.event === "stopped" ? (
          <Button size="sm" variant="ghost" onClick={() => actions.retry(ref)}>
            Retry
          </Button>
        ) : null}
      </footer>
    </article>
  );
}

function UserBubble({
  entry,
  onRetry,
  replyTitle,
}: {
  entry: UserEntry;
  onRetry: () => void;
  replyTitle: string | null;
}) {
  return (
    <div className="my-2 flex justify-end">
      <div className="max-w-[80%] space-y-1">
        {entry.sender.kind === "agent-thread" ? (
          <p className="text-right text-xs text-muted-foreground">from another agent</p>
        ) : null}
        {replyTitle ? (
          <p className="text-right text-xs text-muted-foreground">→ {replyTitle}</p>
        ) : null}
        <div className="whitespace-pre-wrap rounded-2xl bg-secondary px-3 py-2 text-sm text-secondary-foreground">
          {entry.text}
        </div>
        {entry.attachments.length ? (
          <div className="flex flex-wrap justify-end gap-1">
            {entry.attachments.map((a) => (
              <span
                key={a.handle}
                className="rounded border border-border px-1.5 text-xs text-muted-foreground"
              >
                {a.name}
              </span>
            ))}
          </div>
        ) : null}
        {entry.delivery === "queued" ? (
          <p className="text-right text-xs text-muted-foreground">queued</p>
        ) : null}
        {entry.delivery === "uncertain" ? (
          <p className="text-right text-xs text-muted-foreground">checking delivery…</p>
        ) : null}
        {entry.delivery === "failed" ? (
          <p className="text-right text-xs text-destructive-text">
            failed ·{" "}
            <button type="button" className="underline" onClick={onRetry}>
              Retry
            </button>
          </p>
        ) : null}
      </div>
    </div>
  );
}

function Notice({ entry, onAction }: { entry: NoticeEntry; onAction: (e: NoticeEntry) => void }) {
  return (
    <div
      className={`my-2 flex items-center gap-2 border-l-2 pl-2 text-xs ${entry.level === "error" ? "border-destructive text-destructive-text" : "border-border text-muted-foreground"}`}
    >
      <span className="flex-1">{entry.text}</span>
      {entry.action === "retry-front-desk" ? (
        <Button size="sm" variant="ghost" onClick={() => onAction(entry)}>
          Retry
        </Button>
      ) : null}
      {entry.action === "open-front-desk-interaction" ? (
        <Button size="sm" variant="ghost" onClick={() => onAction(entry)}>
          Open
        </Button>
      ) : null}
    </div>
  );
}

// ----- composer --------------------------------------------------------------------------

interface Attachment {
  type: "localFile" | "localImage";
  path: string;
  name: string;
  mimeType: string | null;
}

function Composer({
  slug,
  personalProjectId,
  reply,
  clearReply,
}: {
  slug: string;
  personalProjectId: string | null;
  reply: { ref: string; title: string } | null;
  clearReply: () => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const [text, setText] = useState("");
  const [voice, setVoice] = useState(false);
  const [files, setFiles] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(0);
  const [error, setError] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const canSend = text.trim().length > 0 && !voice && uploading === 0;

  const send = async () => {
    if (!canSend) return;
    const body = text;
    const attachments = files;
    const replyTo = reply?.ref ?? null;
    setText("");
    setFiles([]);
    clearReply();
    setError("");
    try {
      await rpc.call("chat.send", {
        slug,
        clientKey: randomKey(),
        text: body,
        attachments,
        replyTo,
      });
    } catch (err) {
      setText(body);
      setFiles(attachments);
      setError(errorText(err));
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  const upload = async (list: FileList | null) => {
    if (!list || !personalProjectId) return;
    for (const file of Array.from(list)) {
      setUploading((n) => n + 1);
      try {
        const res = await sdk.projects.attachments.upload({
          projectId: personalProjectId,
          clientFile: file,
          filename: file.name,
        });
        setFiles((prev) => [
          ...prev,
          { type: res.type, path: res.path, name: res.name, mimeType: res.mimeType ?? null },
        ]);
      } catch (err) {
        setError(`Upload failed: ${errorText(err)}`);
      } finally {
        setUploading((n) => n - 1);
      }
    }
  };

  return (
    <div className="border-t border-border p-3">
      {reply ? (
        <div className="mb-2 flex items-center gap-2 text-xs text-muted-foreground">
          <span>→ {reply.title}</span>
          <button
            type="button"
            aria-label="Cancel reply"
            onClick={clearReply}
            className="hover:text-foreground"
          >
            <Icon name="X" className="size-3.5" />
          </button>
        </div>
      ) : null}
      {files.length ? (
        <div className="mb-2 flex flex-wrap gap-1">
          {files.map((f) => (
            <span
              key={f.path}
              className="flex items-center gap-1 rounded border border-border px-1.5 text-xs"
            >
              {f.name}
              <button
                type="button"
                aria-label={`Remove ${f.name}`}
                onClick={() => setFiles((prev) => prev.filter((x) => x.path !== f.path))}
              >
                <Icon name="X" className="size-3" />
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <div className="flex items-end gap-2">
        <Button
          variant="ghost"
          size="icon"
          aria-label="Attach files"
          onClick={() => fileInput.current?.click()}
          disabled={!personalProjectId}
        >
          <Icon name="Paperclip" />
        </Button>
        <input
          ref={fileInput}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            void upload(e.target.files);
            e.target.value = "";
          }}
        />
        <VoiceInputTextarea
          value={text}
          onValueChange={setText}
          onVoiceInputActiveChange={setVoice}
          onKeyDown={onKeyDown}
          rows={2}
          placeholder="Write or dictate…"
          aria-label="Message"
          className="max-h-60 min-h-10 flex-1 resize-none rounded-md border border-input bg-transparent px-3 py-2 text-sm"
        />
        <Button size="icon" aria-label="Send" onClick={() => void send()} disabled={!canSend}>
          <Icon name="ArrowUp" />
        </Button>
      </div>
      {error ? (
        <p className="mt-1 text-xs text-destructive-text" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

// ----- chat view -----------------------------------------------------------------------------

function Pane({
  threadId,
  title,
  onClose,
}: {
  threadId: string;
  title: string;
  onClose: () => void;
}) {
  return (
    <aside className="flex min-h-0 w-1/2 flex-col border-l border-border" aria-label={title}>
      <div className="flex items-center gap-2 border-b border-border px-3 py-2 text-sm">
        <span className="flex-1 truncate font-medium">{title}</span>
        <Button size="sm" variant="ghost" aria-label="Close" onClick={onClose}>
          <Icon name="X" />
        </Button>
      </div>
      <div className="min-h-0 flex-1">
        <ThreadChat threadId={threadId} variant="compact" />
      </div>
    </aside>
  );
}

function AgentChat({
  slug,
  personalProjectId,
}: {
  slug: string;
  personalProjectId: string | null;
}) {
  const chat = useChat(slug);
  const tasks = useTasks(slug);
  const rpc = useRpc<typeof rpcContract>();
  const panel = useAppPanel();
  const [reply, setReply] = useState<{ ref: string; title: string } | null>(null);
  const [pane, setPane] = useState<{ threadId: string; title: string } | null>(null);
  const [flash, setFlash] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const entries: PublicEntry[] = chat.data?.entries ?? [];
  const items = useMemo(() => streamItems(entries), [entries]);
  const taskByRef = useMemo(
    () => new Map((tasks.data?.tasks ?? []).map((t) => [t.ref, t])),
    [tasks.data],
  );
  const lastId = entries[entries.length - 1]?.id;

  // Keep the newest entry in view; rendered Markdown can grow after the
  // first paint, so scroll again once it settles.
  useEffect(() => {
    if (!lastId) return;
    const toEnd = () => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    };
    const frame = requestAnimationFrame(toEnd);
    const late = setTimeout(toEnd, 400);
    if (document.visibilityState === "visible")
      void rpc.call("chat.markRead", { slug, entryId: lastId }).catch(() => undefined);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(late);
    };
  }, [lastId, slug, rpc]);

  const say = (msg: string) => {
    setFlash(msg);
    setTimeout(() => setFlash(""), 6000);
  };
  const act = useCallback(async (work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (err) {
      say(errorText(err));
    }
  }, []);
  const actions: CardActions = {
    open: (ref, title, thread) => {
      const ok = panel.openTab({
        tab: TASK_TAB,
        params: { slug, task: ref, thread, title },
        title,
      });
      if (!ok) {
        const t = taskByRef.get(ref);
        if (t?.threadId) setPane({ threadId: t.threadId, title });
      }
    },
    reply: (ref, title) => setReply({ ref, title }),
    stop: (ref) => void act(() => rpc.call("tasks.stop", { slug, task: ref })),
    close: (ref) =>
      void act(async () => {
        const r = await rpc.call("tasks.close", { slug, task: ref });
        if (r.kept) say(`Closed; the workspace was kept: ${r.kept}.`);
      }),
    retry: (ref) => void act(() => rpc.call("tasks.retry", { slug, task: ref })),
  };
  const onNotice = (e: NoticeEntry) => {
    if (e.action === "retry-front-desk") void act(() => rpc.call("frontdesk.retry", { slug }));
    if (e.action === "open-front-desk-interaction")
      void act(async () => {
        const r = await rpc.call("frontdesk.thread", { slug, purpose: "interaction" });
        if (r.threadId) setPane({ threadId: r.threadId, title: "Agent approval" });
      });
  };

  let lastDay = "";
  const rows: ReactNode[] = [];
  for (const item of items) {
    const day = dayLabel(item.entry.ts);
    if (day && day !== lastDay) {
      lastDay = day;
      rows.push(
        <div key={`day:${item.key}`} className="my-3 text-center text-xs text-muted-foreground">
          {day}
        </div>,
      );
    }
    const e = item.entry;
    if (e.kind === "user")
      rows.push(
        <UserBubble
          key={item.key}
          entry={e}
          replyTitle={e.replyTo ? (taskByRef.get(e.replyTo)?.title ?? null) : null}
          onRetry={() => void act(() => rpc.call("chat.retrySend", { slug, entryId: e.id }))}
        />,
      );
    else if (e.kind === "agent")
      rows.push(
        <div key={item.key} className="my-2 max-w-[90%] text-sm" title={timeLabel(e.ts)}>
          <Markdown content={e.text} />
        </div>,
      );
    else if (e.kind === "task")
      rows.push(
        <TaskCard key={item.key} entry={e} task={taskByRef.get(e.task)} actions={actions} />,
      );
    else if (e.kind === "notice")
      rows.push(<Notice key={item.key} entry={e} onAction={onNotice} />);
  }

  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-h-0 flex-1 flex-col">
        <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-3 md:px-6">
          <div className="mx-auto w-full max-w-3xl">
            {chat.isLoading ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
            {!chat.isLoading && entries.length === 0 ? (
              <p className="mt-8 text-center text-sm text-muted-foreground">
                Write the first message. The agent starts when you send it.
              </p>
            ) : null}
            {rows}
            {chat.data?.working ? (
              <p className="my-2 text-xs text-muted-foreground">working…</p>
            ) : null}
            {flash ? (
              <p className="my-2 text-xs text-muted-foreground" role="status">
                {flash}
              </p>
            ) : null}
          </div>
        </div>
        <div className="mx-auto w-full max-w-3xl">
          <Composer
            slug={slug}
            personalProjectId={personalProjectId}
            reply={reply}
            clearReply={() => setReply(null)}
          />
        </div>
      </div>
      {pane ? (
        <Pane threadId={pane.threadId} title={pane.title} onClose={() => setPane(null)} />
      ) : null}
    </div>
  );
}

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
      personalProjectId={data?.personalProjectId ?? null}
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
