// AGT-611: the overview's one list of work across agents: what waits on the
// user, what failed or is overdue, what runs, and, folded, what was done in 24
// hours. The counts filter it. A tap leads to the card in the chat or, where
// there is none, to the work's own tab. The rules are lib/houseWorks.ts.
// AGT-627: the bar above opens it (ui/HouseBar.tsx); failed work has Retry and
// Close here, the owner's own buttons of the work's card.

import { type ReactNode, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { actOn, canAct, closeAll, closeReport, type WorkAct } from "../lib/houseView.ts";
import { type HouseWorks, LATE_RULE, statusWords, type WorkRow } from "../lib/houseWorks.ts";
import { elapsed } from "./format.ts";
import { errorText } from "./shared.ts";

type SectionId = "waits" | "late" | "running" | "done";

const SECTIONS: ReadonlyArray<{ id: SectionId; title: string; tone: string }> = [
  { id: "waits", title: "Waits on you", tone: "text-warning-text" },
  { id: "late", title: "Failed or overdue", tone: "text-destructive-text" },
  { id: "running", title: "Running", tone: "text-muted-foreground" },
  { id: "done", title: "Done in 24 h", tone: "text-muted-foreground" },
];

/** Rows of a section before «Show all»: the agents stay in reach below the list. */
const SHORT = 5;

export const focusRing =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

const smallButton = `rounded-md px-2 py-1 text-xs font-medium hover:bg-state-hover disabled:opacity-40 pointer-coarse:min-h-10 ${focusRing}`;
const textButton = `${smallButton} text-muted-foreground hover:text-foreground`;

/** The two calls of a failed row, for the work as the row showed it. */
export type RunWork = (method: "tasks.retry" | "tasks.close", act: WorkAct) => Promise<unknown>;

/** Under a failed row, beside its tap and not inside it. */
function RowActions({
  row,
  target,
  off,
  run,
  reread,
}: {
  row: WorkRow;
  target: WorkAct;
  /** «Close all» is at work. */
  off: boolean;
  run: RunWork;
  reread: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const act = async (method: "tasks.retry" | "tasks.close") => {
    setBusy(true);
    setError("");
    try {
      await run(method, target);
    } catch (err) {
      setError(errorText(err));
    }
    // After a refusal too: the work may have changed since the list was read.
    await reread();
    setBusy(false);
  };
  return (
    <div className="flex items-center justify-end gap-1 px-1 pb-1">
      {error ? (
        <p
          role="alert"
          title={error}
          className="min-w-0 flex-1 truncate px-2 text-xs text-destructive-text"
        >
          {error}
        </p>
      ) : null}
      {/* A routed message is never retried: tasks.retry refuses it. */}
      {(row.routed ? (["tasks.close"] as const) : (["tasks.retry", "tasks.close"] as const)).map(
        (method) => {
          const word = method === "tasks.retry" ? "Retry" : "Close";
          return (
            <button
              key={method}
              type="button"
              aria-label={`${word}: ${row.title}`}
              disabled={busy || off}
              onClick={() => void act(method)}
              className={`shrink-0 ${textButton}`}
            >
              {word}
            </button>
          );
        },
      )}
    </div>
  );
}

/** «Close all N»: the first tap asks in place, the second closes one after another. */
function CloseAll({
  count,
  closing,
  onClose,
}: {
  count: number;
  closing: boolean;
  onClose: () => void;
}) {
  const [asked, setAsked] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  // The button that asked is gone: the keyboard goes on from the safe one.
  useEffect(() => {
    if (asked) cancel.current?.focus();
  }, [asked]);
  if (closing) return <p className="px-3 py-1.5 text-xs text-muted-foreground">Closing…</p>;
  if (!asked)
    return (
      <button type="button" onClick={() => setAsked(true)} className={`mx-1 ${textButton}`}>
        Close all {count}
      </button>
    );
  return (
    <div className="flex flex-wrap items-center gap-1 px-3 text-xs text-muted-foreground">
      <span className="mr-1">Close {count} failed works?</span>
      <button
        type="button"
        onClick={() => {
          setAsked(false);
          onClose();
        }}
        className={`${smallButton} text-destructive-text`}
      >
        Close
      </button>
      <button type="button" ref={cancel} onClick={() => setAsked(false)} className={textButton}>
        Cancel
      </button>
    </div>
  );
}

function Row({
  row,
  tone,
  now,
  onOpen,
  children,
}: {
  row: WorkRow;
  tone: string;
  now: number;
  onOpen: (row: WorkRow) => void;
  children?: ReactNode;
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
      {children}
    </li>
  );
}

export function WorkList({
  data,
  now,
  onOpen,
  run,
  reread,
}: {
  data: HouseWorks;
  now: number;
  onOpen: (row: WorkRow) => void;
  run: RunWork;
  /** Reads the list again after a change; never rejects (the bar shows a failed read). */
  reread: () => Promise<void>;
}) {
  const [only, setOnly] = useState<SectionId | null>(null);
  const [doneOpen, setDoneOpen] = useState(false);
  const [all, setAll] = useState<ReadonlySet<SectionId>>(new Set());
  const [closing, setClosing] = useState(false);
  const [report, setReport] = useState("");
  const filled = SECTIONS.filter((s) => data[s.id].length > 0);
  const failed = data.late.filter(canAct);
  const closeFailed = async () => {
    setClosing(true);
    setReport("");
    const result = await closeAll(failed, async (r) => {
      const target = actOn(r);
      if (target) await run("tasks.close", target);
    });
    setReport(closeReport(result));
    await reread();
    setClosing(false);
  };
  const said = report ? (
    <p role="status" className="px-3 py-1 text-xs text-muted-foreground">
      {report}
    </p>
  ) : null;
  if (!filled.length)
    return (
      <section aria-label="Work of all agents" className="px-2 pb-2">
        {said ?? <p className="px-3 py-1 text-xs text-muted-foreground">No work to show.</p>}
      </section>
    );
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
      {said}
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
              <h3 title={s.id === "late" ? LATE_RULE : undefined} className={`py-1 ${head}`}>
                {s.title}
              </h3>
            )}
            {chosen === "late" ? (
              <p className="px-1 pb-0.5 text-xs text-muted-foreground">{LATE_RULE}</p>
            ) : null}
            {open ? (
              <ul>
                {shown.map((r) => {
                  const target = s.id === "late" ? actOn(r) : null;
                  return (
                    <Row key={r.key} row={r} tone={s.tone} now={now} onOpen={onOpen}>
                      {target ? (
                        <RowActions
                          row={r}
                          target={target}
                          off={closing}
                          run={run}
                          reread={reread}
                        />
                      ) : null}
                    </Row>
                  );
                })}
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
            {s.id === "late" && (failed.length > 1 || closing) ? (
              <CloseAll
                count={failed.length}
                closing={closing}
                onClose={() => void closeFailed()}
              />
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
