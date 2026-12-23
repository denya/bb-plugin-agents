// AGT-627: all agents' threads in one list, in place of the overview's agents:
// newest first, with each agent's tie to the thread. The rows are
// lib/houseThreads.ts; a tap opens the thread in BB.

import { useBbNavigate, experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { rpcContract } from "../contract.ts";
import { filterThreads, type HouseThreadRow } from "../lib/houseThreads.ts";
import { elapsed } from "./format.ts";
import { useDocumentVisible, useNow } from "./useNow.ts";

const PAGE = 50;

const focusRing =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

/**
 * A list shown in place of the agents: its header with the way back, which
 * Escape takes too. Both lists of the overview use it.
 */
export function HouseView({
  title,
  onBack,
  children,
}: {
  title: string;
  onBack: () => void;
  children: ReactNode;
}) {
  useEffect(() => {
    // What is open on top (a menu, an image) takes its own Escape first.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onBack]);
  return (
    <section aria-label={title} className="px-2 pb-2">
      <div className="flex min-w-0 items-center gap-2 pb-1">
        <button
          type="button"
          onClick={onBack}
          className={`inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-sm text-muted-foreground hover:bg-state-hover hover:text-foreground max-md:pointer-coarse:min-h-10 ${focusRing}`}
        >
          <Icon name="ChevronLeft" className="size-4" />
          Agents
        </button>
        <h2 className="min-w-0 truncate text-sm font-medium">{title}</h2>
      </div>
      {children}
    </section>
  );
}

function Row({
  row,
  now,
  onOpen,
}: {
  row: HouseThreadRow;
  now: number;
  onOpen: (threadId: string) => void;
}) {
  const age = elapsed(row.updatedAt, now);
  const body = (
    <>
      <span className="flex min-w-0 items-baseline gap-2">
        <span className="line-clamp-2 min-w-0 flex-1 break-words text-sm leading-5">
          {row.title}
        </span>
        {age ? (
          <span title="Last update" className="shrink-0 text-xs tabular-nums text-muted-foreground">
            {age} ago
          </span>
        ) : null}
      </span>
      <span className="flex min-w-0 flex-wrap items-center gap-1 pt-0.5 text-xs leading-5 text-muted-foreground">
        {row.project ? <span className="mr-0.5 min-w-0 break-words">{row.project}</span> : null}
        {row.agents.map((a) => (
          <span key={a.slug} className="max-w-full truncate rounded-full border border-border px-2">
            <span className="text-foreground">{a.name}</span> {a.ties.join(", ")}
          </span>
        ))}
      </span>
    </>
  );
  const id = row.threadId;
  return (
    <li>
      {id ? (
        <button
          type="button"
          onClick={() => onOpen(id)}
          className={`block w-full min-w-0 rounded-lg px-3 py-2 text-left hover:bg-state-hover active:bg-state-active ${focusRing}`}
        >
          {body}
        </button>
      ) : (
        <div className="min-w-0 px-3 py-2">{body}</div>
      )}
    </li>
  );
}

export function AllThreads({ onBack }: { onBack: () => void }) {
  const navigate = useBbNavigate();
  const visible = useDocumentVisible();
  const now = useNow(20_000, visible);
  const q = useRpcQuery({
    contract: rpcContract,
    method: "threads.all",
    input: { at: Math.floor(now / 60_000) },
    enabled: visible,
  });
  // The next minute's read keeps the rows on screen until it comes.
  const last = useRef(q.data);
  if (q.data) last.current = q.data;
  const data = q.data ?? last.current;
  const [query, setQuery] = useState("");
  const [count, setCount] = useState(PAGE);
  const rows = data ? filterThreads(data.rows, query) : [];
  return (
    <HouseView title="All threads" onBack={onBack}>
      <input
        type="search"
        aria-label="Search threads"
        placeholder="Search by title, project or agent"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setCount(PAGE);
        }}
        onKeyDown={(e) => {
          // The first Escape empties the search, the next one goes back.
          if (e.key !== "Escape" || !query) return;
          e.preventDefault();
          e.stopPropagation();
          setQuery("");
        }}
        className="w-full rounded-md border border-input bg-transparent px-2.5 py-1.5 text-sm outline-none placeholder:text-muted-foreground focus:border-ring max-md:pointer-coarse:min-h-10"
      />
      {q.error ? (
        <p role="alert" className="px-3 pt-2 text-xs text-destructive-text">
          The threads could not be read{data ? ": the list may be out of date" : ""}.
        </p>
      ) : null}
      {!data ? (
        q.error ? null : (
          <p className="px-3 pt-2 text-xs text-muted-foreground">Loading…</p>
        )
      ) : rows.length === 0 ? (
        <p className="px-3 pt-2 text-xs text-muted-foreground">
          {data.rows.length ? "No thread matches the search." : "No threads yet."}
        </p>
      ) : (
        <ul className="pt-1">
          {rows.slice(0, count).map((r) => (
            <Row key={r.key} row={r} now={now} onOpen={(id) => navigate.toThread(id)} />
          ))}
        </ul>
      )}
      {rows.length > count ? (
        <button
          type="button"
          onClick={() => setCount(count + PAGE)}
          className={`rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-state-hover hover:text-foreground max-md:pointer-coarse:min-h-10 ${focusRing}`}
        >
          Show more
        </button>
      ) : null}
    </HouseView>
  );
}
