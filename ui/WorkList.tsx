// AGT-611: the overview's one list of work across agents, in place of its line
// of counts: what waits on the user, what failed or is overdue, what runs, and,
// folded, what was done in 24 hours. The counts filter it. A tap leads to the
// card in the chat or, where there is none, to the work's own tab. The rules
// are lib/houseWorks.ts.

import { experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import { useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { rpcContract } from "../contract.ts";
import { type HouseWorks, LATE_RULE, statusWords, type WorkRow } from "../lib/houseWorks.ts";
import { elapsed } from "./format.ts";
import { useDocumentVisible, useNow } from "./useNow.ts";

type SectionId = "waits" | "late" | "running" | "done";

const SECTIONS: ReadonlyArray<{ id: SectionId; title: string; tone: string }> = [
  { id: "waits", title: "Waits on you", tone: "text-warning-text" },
  { id: "late", title: "Failed or overdue", tone: "text-destructive-text" },
  { id: "running", title: "Running", tone: "text-muted-foreground" },
  { id: "done", title: "Done in 24 h", tone: "text-muted-foreground" },
];

/** Rows of a section before «Show all»: the agents stay in reach below the list. */
const SHORT = 5;

const focusRing =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

function Row({
  row,
  tone,
  now,
  onOpen,
}: {
  row: WorkRow;
  tone: string;
  now: number;
  onOpen: (row: WorkRow) => void;
}) {
  const age = elapsed(row.at, now);
  return (
    <li>
      <button
        type="button"
        data-work-row={row.key}
        onClick={() => onOpen(row)}
        className={`block w-full min-w-0 rounded-lg px-3 py-2 text-left hover:bg-state-hover active:bg-state-active ${focusRing}`}
      >
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="line-clamp-2 min-w-0 flex-1 break-words text-sm leading-5">
            {row.title}
          </span>
          {age ? (
            <span
              title="Last progress"
              className="shrink-0 text-xs tabular-nums text-muted-foreground"
            >
              {age} ago
            </span>
          ) : null}
        </span>
        <span className="block break-words text-xs leading-5 text-muted-foreground">
          {row.agent} · <span className={tone}>{statusWords(row, now)}</span>
        </span>
        {row.text ? (
          <span className="block truncate text-xs leading-5 text-muted-foreground">{row.text}</span>
        ) : null}
      </button>
    </li>
  );
}

export function WorkList({
  data,
  now,
  onOpen,
}: {
  data: HouseWorks;
  now: number;
  onOpen: (row: WorkRow) => void;
}) {
  const [only, setOnly] = useState<SectionId | null>(null);
  const [doneOpen, setDoneOpen] = useState(false);
  const [all, setAll] = useState<ReadonlySet<SectionId>>(new Set());
  const filled = SECTIONS.filter((s) => data[s.id].length > 0);
  if (!filled.length) return null;
  // The chosen section may have emptied since: then all of them show again.
  const chosen = filled.some((s) => s.id === only) ? only : null;
  return (
    <section aria-label="Work of all agents" className="px-2 pb-2">
      <div className="flex flex-wrap gap-1.5 px-1 pb-1">
        {filled.map((s) => (
          <button
            key={s.id}
            type="button"
            aria-pressed={chosen === s.id}
            onClick={() => setOnly(chosen === s.id ? null : s.id)}
            className={`min-h-8 rounded-full border px-2.5 text-xs max-md:pointer-coarse:min-h-10 ${focusRing} ${
              chosen === s.id
                ? "border-foreground bg-state-hover text-foreground"
                : "border-border text-muted-foreground hover:text-foreground"
            }`}
          >
            {s.title} <span className="tabular-nums">{data[s.id].length}</span>
          </button>
        ))}
      </div>
      {filled.map((s) => {
        if (chosen && chosen !== s.id) return null;
        const rows = data[s.id];
        const open = s.id !== "done" || doneOpen || chosen === "done";
        const shown = chosen || all.has(s.id) ? rows : rows.slice(0, SHORT);
        const head = `px-1 text-xs font-medium uppercase tracking-wide ${s.tone}`;
        return (
          <div key={s.id} data-work-section={s.id} className="pt-1.5">
            {s.id === "done" && chosen !== "done" ? (
              <button
                type="button"
                aria-expanded={open}
                onClick={() => setDoneOpen(!doneOpen)}
                className={`flex w-full items-center gap-1.5 rounded-md py-1 text-left hover:bg-state-hover max-md:pointer-coarse:min-h-10 ${head} ${focusRing}`}
              >
                <Icon name="ChevronRight" className={`size-3.5 ${open ? "rotate-90" : ""}`} />
                {s.title}
              </button>
            ) : (
              <h3 className={`py-1 ${head}`}>{s.title}</h3>
            )}
            {s.id === "late" ? (
              <p className="px-1 pb-0.5 text-xs text-muted-foreground">{LATE_RULE}</p>
            ) : null}
            {open ? (
              <ul>
                {shown.map((r) => (
                  <Row key={r.key} row={r} tone={s.tone} now={now} onOpen={onOpen} />
                ))}
              </ul>
            ) : null}
            {open && shown.length < rows.length ? (
              <button
                type="button"
                onClick={() => setAll(new Set(all).add(s.id))}
                className={`rounded-md px-3 py-1.5 text-xs font-medium text-muted-foreground hover:bg-state-hover hover:text-foreground max-md:pointer-coarse:min-h-10 ${focusRing}`}
              >
                Show all {rows.length}
              </button>
            ) : null}
            {open && s.id === "done" && data.routineRunsDone ? (
              <p className="px-3 py-1 text-xs text-muted-foreground">
                Plus {data.routineRunsDone} routine run{data.routineRunsDone === 1 ? "" : "s"}
              </p>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}

/** Reads the list: on every change of an agent, and once a minute for what only time changes. */
export function HouseWorkList({ onOpen }: { onOpen: (row: WorkRow) => void }) {
  const visible = useDocumentVisible();
  const now = useNow(20_000, visible);
  const q = useRpcQuery({
    contract: rpcContract,
    method: "works.list",
    input: { at: Math.floor(now / 60_000) },
    enabled: visible,
  });
  // The next minute's read keeps the rows on screen until it comes.
  const last = useRef<HouseWorks | undefined>(undefined);
  if (q.data) last.current = q.data;
  const data = q.data ?? last.current;
  return (
    <>
      {q.error ? (
        <p role="alert" className="px-3 pb-1 text-xs text-destructive-text">
          The list of work could not be read{data ? ": it may be out of date" : ""}.
        </p>
      ) : null}
      {data ? <WorkList data={data} now={now} onOpen={onOpen} /> : null}
    </>
  );
}
