// History in BB's sidebar footer: the newest work threads of all agents that
// BB keeps out of its thread list. Five rows, Show more / Show less; a row
// opens the thread so the user can read what the worker did and said.
// The full list per agent stays in the agent's Threads settings.

import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import type { HistoryRow } from "../lib/workerThreads.ts";
import { dayLabel, timeLabel } from "./format.ts";
import { useHistoryThreads } from "./shared.ts";

const FIRST = 5;
const STEP = 10;

function meta(r: HistoryRow): string {
  const day = r.at ? dayLabel(r.at) : "";
  const when = !r.at ? "" : day === "Today" ? timeLabel(r.at) : `${day} ${timeLabel(r.at)}`;
  return [r.agent, r.state.replace("_", " "), when, r.routine ? "routine" : ""]
    .filter(Boolean)
    .join(" · ");
}

export function SidebarHistory({ dismiss }: { dismiss: () => void }) {
  const navigate = useBbNavigate();
  const q = useHistoryThreads();
  const [shown, setShown] = useState(FIRST);
  const rows = q.data?.rows ?? [];
  const visible = rows.slice(0, shown);
  const canMore = rows.length > shown;
  return (
    <div className="flex max-h-[60vh] min-h-0 flex-col gap-1 py-1">
      <p className="px-2 text-xs font-medium text-muted-foreground">Agents' hidden threads</p>
      {q.isLoading && !q.data ? (
        <p className="px-2 py-1 text-xs text-muted-foreground">Loading…</p>
      ) : q.error ? (
        <p className="px-2 py-1 text-xs text-destructive-text" role="alert">
          Could not load the history.
        </p>
      ) : rows.length ? (
        <ul className="min-h-0 space-y-px overflow-y-auto">
          {visible.map((r) => (
            <li key={r.threadId}>
              <button
                type="button"
                onClick={() => {
                  navigate.toThread(r.threadId);
                  dismiss();
                }}
                className="block w-full min-w-0 rounded-md px-2 py-1 text-left hover:bg-state-hover"
              >
                <span className="block truncate text-[13px] leading-5 text-foreground">
                  {r.title}
                </span>
                <span className="block truncate text-[11px] leading-4 text-muted-foreground">
                  {meta(r)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-2 py-1 text-xs text-muted-foreground">No hidden work threads yet.</p>
      )}
      {canMore || shown > FIRST ? (
        <div className="flex gap-1 px-1">
          {canMore ? (
            <button
              type="button"
              onClick={() => setShown(shown + STEP)}
              className="rounded-md px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
            >
              Show more
            </button>
          ) : null}
          {shown > FIRST ? (
            <button
              type="button"
              onClick={() => setShown(FIRST)}
              className="rounded-md px-1.5 py-0.5 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
            >
              Show less
            </button>
          ) : null}
        </div>
      ) : null}
      {!canMore && q.data?.more && shown > FIRST ? (
        <p className="px-2 text-[11px] text-muted-foreground">
          Older ones: Settings → Agents → an agent's Threads.
        </p>
      ) : null}
    </div>
  );
}
