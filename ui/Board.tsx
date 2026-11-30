// The board: a project's backlog and its agents' live work, made to act on
// (lib/board.ts). «Waiting on you» says who waits, what and why, and takes the
// answer on the card; every card opens its worker thread or the owning
// agent's chat; «In progress» shows each worker's live state; «Next» who picks
// it up and in what order. One board per project, chosen at the top.

import {
  Markdown,
  useBbNavigate,
  useRealtime,
  useRpc,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { Icon } from "@/components/ui/icon";
import { rpcContract } from "../contract.ts";
import type {
  BoardAsk,
  BoardCard,
  BoardColumn,
  BoardView,
  BoardWorker,
  LoopSide,
} from "../lib/board.ts";
import type { BoardConfig } from "../lib/boardSchema.ts";
import { PANEL_ID } from "./shared.ts";

const BOARD_PATH = "board";
const POLL_MS = 30_000;
const LAST_KEY = "agents.board.last";

const COLUMNS: { id: BoardColumn; title: string; hint: string }[] = [
  { id: "waiting", title: "Waiting on you", hint: "Only you can decide these." },
  { id: "progress", title: "In progress", hint: "Workers on it now." },
  { id: "next", title: "Next", hint: "In this order; who picks each up." },
  { id: "backlog", title: "Backlog", hint: "" },
  { id: "done", title: "Done (recent)", hint: "" },
];

const ACCENT: Record<BoardColumn, string> = {
  waiting: "bg-warning",
  progress: "bg-success",
  next: "bg-foreground/70",
  backlog: "bg-muted-foreground/40",
  done: "bg-muted-foreground/60",
};

const PRIORITY: Record<string, string> = {
  P0: "bg-destructive/15 text-destructive",
  P1: "bg-warning/20 text-warning",
  P2: "bg-secondary text-muted-foreground",
  P3: "bg-secondary text-muted-foreground",
};

const WORKER: Record<BoardWorker["state"], { label: string; cls: string }> = {
  running: { label: "running", cls: "bg-success/15 text-success" },
  stuck: { label: "stuck", cls: "bg-destructive/15 text-destructive" },
  waiting: { label: "waiting", cls: "bg-warning/20 text-warning" },
  idle: { label: "idle", cls: "bg-secondary text-muted-foreground" },
  done: { label: "done", cls: "bg-secondary text-muted-foreground" },
};

function readLast(): string | null {
  try {
    return localStorage.getItem(LAST_KEY);
  } catch {
    return null;
  }
}
function writeLast(id: string) {
  try {
    localStorage.setItem(LAST_KEY, id);
  } catch {}
}

function useBoard(id: string | null) {
  const q = useRpcQuery({ contract: rpcContract, method: "board.get", input: { board: id } });
  const last = useRef(0);
  const { refetch } = q;
  useRealtime("agents", () => {
    const now = Date.now();
    if (now - last.current < 3_000) return;
    last.current = now;
    void refetch();
  });
  useEffect(() => {
    const t = setInterval(() => void refetch(), POLL_MS);
    return () => clearInterval(t);
  }, [refetch]);
  return q;
}

function time(iso: string | null): string {
  if (!iso) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;
  const d = new Date(iso);
  const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return new Date().toDateString() === d.toDateString()
    ? hm
    : `${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")} ${hm}`;
}

function ago(iso: string | null): string {
  if (!iso) return "";
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} d ago`;
}

/** Opens a card: its worker thread, else the owning agent's chat. */
function useOpen() {
  const navigate = useBbNavigate();
  return (threadId: string | null, slug: string | null) => {
    if (threadId) navigate.toThread(threadId);
    else if (slug) navigate.toPluginPanel(PANEL_ID, { subPath: slug });
  };
}

const stop = (e: MouseEvent | KeyboardEvent) => e.stopPropagation();

function Chip({ className, children }: { className: string; children: ReactNode }) {
  return <span className={`whitespace-nowrap rounded px-1.5 py-px ${className}`}>{children}</span>;
}

function LinkButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={(e) => {
        stop(e);
        onClick();
      }}
      onKeyDown={stop}
      className="inline-flex items-center gap-1 rounded text-left text-foreground no-underline underline-offset-2 hover:underline"
    >
      {children}
    </button>
  );
}

function Workers({ workers }: { workers: BoardWorker[] }) {
  const open = useOpen();
  const live = workers.filter((w) => w.state !== "done");
  if (!live.length) return null;
  return (
    <ul className="mt-2 flex flex-col gap-1 border-t pt-2 text-xs">
      {live.map((w, i) => (
        <li key={`${w.ref ?? w.threadId ?? i}`} className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium text-foreground">{w.agent}</span>
          <Chip className={WORKER[w.state].cls}>{WORKER[w.state].label}</Chip>
          {w.lastAt ? <span className="text-muted-foreground">{ago(w.lastAt)}</span> : null}
          {w.threadId ? (
            <LinkButton onClick={() => open(w.threadId, w.slug)}>thread ↗</LinkButton>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function Answer({ board, card, ask }: { board: string; card: BoardCard; ask: BoardAsk }) {
  const rpc = useRpc<typeof rpcContract>();
  const open = useOpen();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const send = async (answer: string) => {
    const a = answer.trim();
    if (!a || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await rpc.call("board.answer", { board, key: card.key, text: a });
      setSent(
        r.sentTo === "thread"
          ? `Sent into ${ask.who}'s worker thread: «${a}»`
          : `Sent to ${ask.who}'s chat: «${a}»`,
      );
      setText("");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  if (sent)
    return (
      <p className="mt-1 rounded-md bg-success/10 px-2 py-1.5 text-xs text-foreground [overflow-wrap:anywhere]">
        {sent}
      </p>
    );
  if (ask.target === "none")
    return (
      <div className="mt-1">
        <button
          type="button"
          onClick={(e) => {
            stop(e);
            open(ask.threadId ?? card.openThread, ask.whoSlug);
          }}
          onKeyDown={stop}
          className="rounded-md border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-state-hover"
        >
          Answer in the thread ↗
        </button>
      </div>
    );
  const where = ask.target === "thread" ? `${ask.who}'s worker thread` : `${ask.who}'s chat`;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: keeps clicks on the form off the card
    <div className="mt-1 flex flex-col gap-1.5" onClick={stop} onKeyDown={stop}>
      {ask.options.length ? (
        <div className="flex flex-wrap gap-1.5">
          {ask.options.map((o) => (
            <button
              key={o}
              type="button"
              disabled={busy}
              onClick={() => void send(o)}
              className="rounded-md border bg-secondary px-3 py-1 text-xs font-medium text-foreground hover:bg-state-hover disabled:opacity-50"
            >
              {o}
            </button>
          ))}
        </div>
      ) : null}
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void send(text);
        }}
        rows={2}
        placeholder="Your answer…"
        aria-label={`Answer to ${card.id}`}
        className="w-full resize-y rounded-md border bg-background px-2 py-1.5 text-base text-foreground placeholder:text-muted-foreground sm:text-sm"
      />
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy || !text.trim()}
          onClick={() => void send(text)}
          className="rounded-md bg-foreground px-3 py-1 text-xs font-medium text-background disabled:opacity-40"
        >
          {busy ? "Sending…" : "Send"}
        </button>
        <span className="text-xs text-muted-foreground">→ {where}</span>
      </div>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

function Card({ board, card }: { board: string; card: BoardCard }) {
  const open = useOpen();
  const go = () => open(card.openThread, card.openAgent);
  const opens = card.openThread
    ? "Opens the worker thread"
    : card.openAgent
      ? "Opens the agent's chat"
      : "";
  const ask = card.ask;
  return (
    // biome-ignore lint/a11y/useSemanticElements: the card holds buttons and a form, so it cannot be one button
    <div
      role="button"
      tabIndex={0}
      title={opens}
      onClick={go}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          go();
        }
      }}
      className={`w-full cursor-pointer rounded-lg border bg-background p-2.5 text-left shadow-xs transition-colors hover:bg-state-hover focus-visible:outline-2 focus-visible:outline-foreground ${
        ask ? "border-warning/60" : ""
      }`}
    >
      <div className="flex items-start gap-1.5 text-xs">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <span className="font-mono text-muted-foreground">{card.id}</span>
          {card.priority ? (
            <Chip className={`font-medium ${PRIORITY[card.priority] ?? PRIORITY.P3}`}>
              {card.priority}
            </Chip>
          ) : null}
          {card.badge ? (
            <Chip
              className={
                card.badge === "stuck" || card.badge === "no worker"
                  ? "bg-destructive/15 text-destructive"
                  : "bg-secondary text-muted-foreground"
              }
            >
              {card.badge}
            </Chip>
          ) : null}
          {card.pick ? (
            <span className="font-medium text-foreground">
              #{card.pick.order} → {card.pick.agent}
            </span>
          ) : null}
        </div>
        {card.at && !card.pick ? (
          <span className="ml-auto shrink-0 whitespace-nowrap text-muted-foreground">
            {time(card.at)}
          </span>
        ) : null}
      </div>
      <div className="mt-1 text-sm font-medium leading-snug text-foreground [overflow-wrap:anywhere]">
        {card.title}
      </div>
      {ask ? (
        <div className="mt-2 flex flex-col gap-1.5 text-xs [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
            <span className="rounded-full border px-2 py-px text-foreground">{ask.who}</span>
            <span>waits · {ask.why}</span>
            {ask.threadId ? (
              <LinkButton onClick={() => open(ask.threadId, ask.whoSlug)}>thread ↗</LinkButton>
            ) : ask.whoSlug ? (
              <LinkButton onClick={() => open(null, ask.whoSlug)}>chat ↗</LinkButton>
            ) : null}
          </div>
          {ask.question ? (
            // biome-ignore lint/a11y/noStaticElementInteractions: links in the question open, not the card
            // biome-ignore lint/a11y/useKeyWithClickEvents: keys are stopped by the links themselves
            <div className="text-sm leading-snug text-foreground" onClick={stop}>
              <Markdown content={ask.question} />
            </div>
          ) : null}
          {ask.whyYou ? (
            <p className="text-muted-foreground">
              <span className="font-medium">Why you: </span>
              {ask.whyYou}
            </p>
          ) : null}
          <Answer board={board} card={card} ask={ask} />
        </div>
      ) : (
        <>
          {card.source === "backlog" && card.column !== "done" ? (
            <p className="mt-1 text-xs leading-snug text-muted-foreground [overflow-wrap:anywhere]">
              {card.status}
            </p>
          ) : null}
          {card.owner && !card.pick ? (
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span className="rounded-full border px-2 py-px text-foreground/80">
                {card.owner}
              </span>
              {card.source !== "backlog" ? <span>{card.status}</span> : null}
            </div>
          ) : null}
          {card.column === "progress" ? <Workers workers={card.workers} /> : null}
        </>
      )}
    </div>
  );
}

function LoopItem({ job, side }: { job: string; side: LoopSide | null }) {
  const open = useOpen();
  if (!side) return null;
  return (
    <div className="flex min-w-0 flex-col gap-0.5 rounded-lg border bg-background px-2.5 py-1.5 text-xs">
      <div className="flex items-center gap-1.5">
        <LinkButton onClick={() => open(null, side.slug)}>
          <span className="font-medium text-foreground">{side.agent}</span>
        </LinkButton>
        <span className="text-muted-foreground">{job}</span>
      </div>
      <div className="text-foreground [overflow-wrap:anywhere]">
        {side.now ? (
          <LinkButton onClick={() => open(side.now?.threadId ?? null, side.slug)}>
            Now: {side.now.title}
          </LinkButton>
        ) : (
          <span className="text-muted-foreground">Now: idle</span>
        )}
      </div>
      {side.last ? (
        <div className="text-muted-foreground [overflow-wrap:anywhere]">
          Last delivered {time(side.last.at)}: {side.last.title}
        </div>
      ) : null}
    </div>
  );
}

function wide(): boolean {
  try {
    return window.matchMedia("(min-width: 640px)").matches;
  } catch {
    return true;
  }
}

function Loop({ view }: { view: BoardView }) {
  const { loop } = view;
  // Open on a wide window; one line on a phone, so «Waiting on you» stays in view.
  const [open, setOpen] = useState(wide);
  if (!loop.builder && !loop.designer && !loop.lead) return null;
  const b = loop.builder?.agent ?? "the builder";
  const l = loop.lead?.agent ?? "the lead";
  const d = loop.designer?.agent ?? "the designer";
  const now = (s: LoopSide | null) => (s ? `${s.agent}: ${s.now ? "working" : "idle"}` : null);
  return (
    <section aria-label="Work loop" className="px-4 pb-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="mb-1 flex w-full items-start gap-1 rounded text-left text-xs text-muted-foreground hover:text-foreground"
      >
        <span aria-hidden="true">{open ? "▾" : "▸"}</span>
        <span>
          {open
            ? `Loop: ${b} takes Next in order and reports to ${l}; ${d} checks UI before release; ${l} refills Next (${loop.next} there now).`
            : `Loop · ${[now(loop.builder), now(loop.designer), now(loop.lead)].filter(Boolean).join(" · ")} · Next ${loop.next}`}
        </span>
      </button>
      {open ? (
        <div className="grid gap-2 sm:grid-cols-3">
          <LoopItem job="builds" side={loop.builder} />
          <LoopItem job="checks UI" side={loop.designer} />
          <LoopItem job="decides, refills Next" side={loop.lead} />
        </div>
      ) : null}
    </section>
  );
}

const EMPTY: BoardConfig = {
  id: "",
  name: "",
  backlog: null,
  agents: [],
  lead: null,
  builder: null,
  designer: null,
};

function newId(taken: string[]): string {
  let id = "board";
  for (let i = 2; taken.includes(id); i++) id = `board-${i}`;
  return id;
}

function Settings({ onDone }: { onDone: () => void }) {
  const rpc = useRpc<typeof rpcContract>();
  const q = useRpcQuery({ contract: rpcContract, method: "board.config", input: null });
  const [boards, setBoards] = useState<BoardConfig[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (q.data && boards === null) setBoards(q.data.boards);
  }, [q.data, boards]);
  if (!boards || !q.data) return <p className="p-4 text-sm text-muted-foreground">Loading…</p>;
  const agents = q.data.agents;
  const set = (i: number, patch: Partial<BoardConfig>) =>
    setBoards(boards.map((b, j) => (j === i ? { ...b, ...patch } : b)));
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await rpc.call("board.configSave", { boards });
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const input =
    "w-full rounded-md border bg-background px-2 py-1 text-sm text-foreground placeholder:text-muted-foreground";
  const role = (i: number, key: "lead" | "builder" | "designer", label: string) => (
    <label className="flex flex-col gap-0.5 text-xs text-muted-foreground">
      {label}
      <select
        value={boards[i]?.[key] ?? ""}
        onChange={(e) => set(i, { [key]: e.target.value || null })}
        className={input}
      >
        <option value="">—</option>
        {agents.map((a) => (
          <option key={a.slug} value={a.slug}>
            {a.name}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pb-6">
      <p className="text-sm text-muted-foreground">
        One board per project. The backlog is a Markdown file of «### B-NNN title» entries; done.md
        beside it fills Done.
      </p>
      {boards.map((b, i) => (
        <fieldset key={b.id || i} className="flex flex-col gap-2 rounded-xl border p-3">
          <div className="flex items-center gap-2">
            <input
              className={input}
              value={b.name}
              placeholder="Board name"
              aria-label="Board name"
              onChange={(e) => set(i, { name: e.target.value })}
            />
            <button
              type="button"
              disabled={boards.length < 2}
              onClick={() => setBoards(boards.filter((_, j) => j !== i))}
              className="rounded-md px-2 py-1 text-xs text-destructive hover:bg-state-hover disabled:opacity-40"
            >
              Remove
            </button>
          </div>
          <label className="flex flex-col gap-0.5 text-xs text-muted-foreground">
            Backlog file (absolute path, .md; empty: the agents' work only)
            <input
              className={`${input} font-mono`}
              value={b.backlog ?? ""}
              placeholder="/path/to/project/.dev/backlog.md"
              onChange={(e) => set(i, { backlog: e.target.value || null })}
            />
          </label>
          <div className="grid gap-2 sm:grid-cols-3">
            {role(i, "lead", "Lead (decides, refills Next)")}
            {role(i, "builder", "Builder (takes Next)")}
            {role(i, "designer", "Designer (checks UI)")}
          </div>
          <div className="text-xs text-muted-foreground">
            Agents on this board (none: all agents)
            <div className="mt-1 flex flex-wrap gap-1.5">
              {agents.map((a) => {
                const on = b.agents.includes(a.slug);
                return (
                  <button
                    key={a.slug}
                    type="button"
                    aria-pressed={on}
                    onClick={() =>
                      set(i, {
                        agents: on ? b.agents.filter((s) => s !== a.slug) : [...b.agents, a.slug],
                      })
                    }
                    className={`rounded-full border px-2 py-0.5 ${
                      on ? "border-foreground bg-secondary text-foreground" : "hover:bg-state-hover"
                    }`}
                  >
                    {a.name}
                  </button>
                );
              })}
            </div>
          </div>
        </fieldset>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() =>
            setBoards([
              ...boards,
              {
                ...EMPTY,
                name: "New board",
                id: newId(boards.map((b) => b.id)),
              },
            ])
          }
          className="rounded-md border px-3 py-1 text-sm hover:bg-state-hover"
        >
          Add board
        </button>
        <span className="flex-1" />
        <button
          type="button"
          onClick={onDone}
          className="rounded-md px-3 py-1 text-sm hover:bg-state-hover"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void save()}
          className="rounded-md bg-foreground px-3 py-1 text-sm font-medium text-background disabled:opacity-50"
        >
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
      {error ? <p className="text-sm text-destructive">{error}</p> : null}
    </div>
  );
}

export function BoardPage({ subPath }: { subPath: string }) {
  const navigate = useBbNavigate();
  const wanted = decodeURIComponent(subPath.split("/")[0] ?? "") || readLast();
  const q = useBoard(wanted);
  const [editing, setEditing] = useState(false);
  const view = q.data;
  useEffect(() => {
    if (view) writeLast(view.board.id);
  }, [view]);
  if (!view)
    return (
      <p className="p-4 text-sm text-muted-foreground">
        {q.error ? `Could not read the board: ${String(q.error)}` : "Loading…"}
      </p>
    );
  const pick = (id: string) => navigate.toPluginPanel(BOARD_PATH, { subPath: id });
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 pt-3 pb-2 text-xs text-muted-foreground">
        <select
          aria-label="Project board"
          value={view.board.id}
          onChange={(e) => pick(e.target.value)}
          className="rounded-md border bg-background px-2 py-1 text-sm font-medium text-foreground"
        >
          {view.boards.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          aria-pressed={editing}
          onClick={() => setEditing((v) => !v)}
          className="flex items-center gap-1 rounded-md px-1.5 py-1 hover:bg-state-hover hover:text-foreground"
        >
          <Icon name="Settings" fallback="⚙" className="size-3.5" />
          Boards
        </button>
        <button
          type="button"
          onClick={() => void q.refetch()}
          className="flex items-center gap-1 rounded-md px-1.5 py-1 hover:bg-state-hover hover:text-foreground"
        >
          <Icon name="RefreshCw" fallback="↻" className="size-3.5" />
          Refresh
        </button>
        <span>
          {view.backlog
            ? `Backlog changed ${time(view.backlogAt)}`
            : view.board.backlogPath
              ? "Backlog file not found"
              : "No backlog file: the agents' work only"}
          {` · read ${time(view.readAt)}`}
        </span>
      </div>
      {editing ? (
        <Settings
          onDone={() => {
            setEditing(false);
            void q.refetch();
          }}
        />
      ) : (
        <>
          <Loop view={view} />
          <div className="flex min-h-0 flex-1 snap-x snap-mandatory scroll-px-4 gap-3 overflow-x-auto px-4 pb-4">
            {COLUMNS.map((col) => {
              const cards = view.cards.filter((c) => c.column === col.id);
              return (
                <section
                  key={col.id}
                  aria-label={col.title}
                  className={`flex min-h-0 w-[calc(100vw-48px)] max-w-[380px] shrink-0 snap-start flex-col rounded-xl bg-secondary/40 sm:w-auto sm:max-w-none ${
                    col.id === "waiting"
                      ? "sm:min-w-[260px] sm:flex-[1.5]"
                      : "sm:min-w-[170px] sm:flex-1"
                  }`}
                >
                  <header className="px-3 pt-2.5 pb-2">
                    <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                      <span
                        className={`size-2 rounded-full ${ACCENT[col.id]}`}
                        aria-hidden="true"
                      />
                      {col.title}
                      <span className="ml-auto text-xs font-normal text-muted-foreground">
                        {cards.length}
                      </span>
                    </div>
                    {col.hint ? (
                      <div className="mt-0.5 text-xs text-muted-foreground">{col.hint}</div>
                    ) : null}
                  </header>
                  <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
                    {cards.length === 0 ? (
                      <p className="px-1 py-2 text-xs text-muted-foreground">Nothing here.</p>
                    ) : (
                      cards.map((c) => <Card key={c.key} board={view.board.id} card={c} />)
                    )}
                  </div>
                </section>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
