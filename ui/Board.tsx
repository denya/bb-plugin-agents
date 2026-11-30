// The product board: the developer backlog and the agents' live work as
// Kanban columns (lib/board.ts). Read when opened, again every 30 s and when
// an agent changes. Columns side by side on a wide window; on a phone each
// column is a swipeable page.

import {
  useBbNavigate,
  useRealtime,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { rpcContract } from "../contract.ts";
import type { BoardCard, BoardColumn } from "../lib/board.ts";
import { PANEL_ID } from "./shared.ts";

const COLUMNS: { id: BoardColumn; title: string }[] = [
  { id: "backlog", title: "Backlog" },
  { id: "next", title: "Next" },
  { id: "progress", title: "In progress" },
  { id: "waiting", title: "Waiting on you" },
  { id: "done", title: "Done (recent)" },
];

const POLL_MS = 30_000;

function useBoard() {
  const q = useRpcQuery({ contract: rpcContract, method: "board.get", input: null });
  const last = useRef(0);
  const { refetch } = q;
  useRealtime("agents", () => {
    const now = Date.now();
    if (now - last.current < 3_000) return;
    last.current = now;
    void refetch();
  });
  useEffect(() => {
    const id = setInterval(() => void refetch(), POLL_MS);
    return () => clearInterval(id);
  }, [refetch]);
  return q;
}

function time(iso: string | null): string {
  if (!iso) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return `${iso.slice(8, 10)}.${iso.slice(5, 7)}`;
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return today
    ? hm
    : `${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")} ${hm}`;
}

const PRIORITY: Record<string, string> = {
  P0: "bg-destructive/15 text-destructive",
  P1: "bg-warning/20 text-warning",
  P2: "bg-secondary text-muted-foreground",
  P3: "bg-secondary text-muted-foreground",
};

const ACCENT: Record<BoardColumn, string> = {
  backlog: "bg-muted-foreground/40",
  next: "bg-brand",
  progress: "bg-success",
  waiting: "bg-warning",
  done: "bg-muted-foreground/60",
};

function Card({ card }: { card: BoardCard }) {
  const navigate = useBbNavigate();
  const [open, setOpen] = useState(false);
  const opens = card.threadId !== null || card.slug !== null;
  const onClick = () => {
    if (card.threadId) navigate.toThread(card.threadId);
    else if (card.slug) navigate.toPluginPanel(PANEL_ID, { subPath: card.slug });
    else setOpen((v) => !v);
  };
  return (
    <button
      type="button"
      onClick={onClick}
      aria-expanded={opens ? undefined : open}
      className="w-full rounded-lg border bg-background p-2.5 text-left shadow-xs transition-colors hover:bg-state-hover"
    >
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className="font-mono text-muted-foreground">{card.id}</span>
        {card.priority ? (
          <span
            className={`rounded px-1.5 py-px font-medium ${PRIORITY[card.priority] ?? PRIORITY.P3}`}
          >
            {card.priority}
          </span>
        ) : null}
        {card.badge ? (
          <span className="rounded bg-secondary px-1.5 py-px text-muted-foreground">
            {card.badge}
          </span>
        ) : null}
        {card.at ? (
          <span className="ml-auto whitespace-nowrap text-muted-foreground">{time(card.at)}</span>
        ) : null}
      </div>
      <div className="mt-1 text-sm leading-snug text-foreground [overflow-wrap:anywhere]">
        {card.title}
      </div>
      {card.owner || card.source !== "backlog" ? (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          {card.owner ? (
            <span className="rounded-full border px-2 py-px text-foreground/80">{card.owner}</span>
          ) : null}
          {card.source !== "backlog" ? (
            <span className="[overflow-wrap:anywhere]">{card.status}</span>
          ) : null}
        </div>
      ) : null}
      {open && card.source === "backlog" ? (
        <div className="mt-1.5 text-xs leading-snug text-muted-foreground [overflow-wrap:anywhere]">
          {card.status}
        </div>
      ) : null}
    </button>
  );
}

export function BoardPage() {
  const q = useBoard();
  const data = q.data;
  if (!data)
    return (
      <p className="p-4 text-sm text-muted-foreground">
        {q.error ? `Could not read the board: ${String(q.error)}` : "Loading…"}
      </p>
    );
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 pt-3 pb-2 text-xs text-muted-foreground">
        <span>
          {data.backlog
            ? `Backlog file changed ${time(data.backlogAt)}`
            : "No backlog file: the agents' work only"}
          {` · read ${time(data.readAt)}`}
        </span>
        <button
          type="button"
          onClick={() => void q.refetch()}
          className="flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-state-hover hover:text-foreground"
        >
          <Icon name="RefreshCw" fallback="↻" className="size-3.5" />
          Refresh
        </button>
      </div>
      <div className="flex min-h-0 flex-1 snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-4">
        {COLUMNS.map((col) => {
          const cards = data.cards.filter((c) => c.column === col.id);
          return (
            <section
              key={col.id}
              aria-label={col.title}
              className="flex min-h-0 w-[calc(100vw-48px)] max-w-[340px] shrink-0 snap-start flex-col rounded-xl bg-secondary/40 sm:w-auto sm:min-w-[180px] sm:max-w-none sm:flex-1"
            >
              <header className="flex items-center gap-2 px-3 pt-2.5 pb-2 text-sm font-medium text-foreground">
                <span className={`size-2 rounded-full ${ACCENT[col.id]}`} aria-hidden="true" />
                {col.title}
                <span className="ml-auto text-xs font-normal text-muted-foreground">
                  {cards.length}
                </span>
              </header>
              <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-2 pb-2">
                {cards.length === 0 ? (
                  <p className="px-1 py-2 text-xs text-muted-foreground">Nothing here.</p>
                ) : (
                  cards.map((c) => <Card key={c.key} card={c} />)
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
