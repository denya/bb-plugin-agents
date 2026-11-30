// "Show hidden threads" in the house: the switch, and an agent's work threads
// (with their forks and subagents) under its row. Hidden rows get a muted
// background so they read apart from the agents; it follows the theme.

import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { HiddenThreadRow } from "../lib/workerThreads.ts";
import { dayLabel as day } from "./format.ts";
import { setShowHidden, useShowHidden } from "./shared.ts";

export function ShowHiddenToggle({ className = "" }: { className?: string }) {
  const on = useShowHidden();
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={() => setShowHidden(!on)}
      className={`flex items-center gap-1.5 rounded-md px-2 text-sm hover:bg-state-hover hover:text-foreground ${on ? "text-foreground" : "text-muted-foreground"} ${className}`}
    >
      <span
        aria-hidden
        className={`flex h-4 w-7 shrink-0 items-center rounded-full p-0.5 transition-colors ${on ? "bg-foreground" : "bg-muted-foreground/30"}`}
      >
        <span
          className={`size-3 rounded-full bg-background shadow-sm transition-transform ${on ? "translate-x-3" : ""}`}
        />
      </span>
      Show hidden threads
    </button>
  );
}

function stateLabel(r: HiddenThreadRow): string {
  const parts = [
    r.state ? r.state.replace("_", " ") : r.depth > 0 ? "subthread" : "",
    r.at ? day(r.at) : "",
    r.routine ? "routine" : "",
    r.hidden ? "hidden" : "",
  ];
  return parts.filter(Boolean).join(" · ");
}

export function HiddenThreadRows({
  rows,
  total,
  roomy = false,
}: {
  rows: readonly HiddenThreadRow[];
  total: number;
  roomy?: boolean;
}) {
  const navigate = useBbNavigate();
  if (!rows.length) return null;
  const shownRoots = rows.filter((r) => r.depth === 0).length;
  return (
    <ul className={`mb-1 space-y-px ${roomy ? "ml-12 mr-2" : "ml-11 mr-1"}`}>
      {rows.map((r) => (
        <li key={r.threadId}>
          <button
            type="button"
            onClick={() => navigate.toThread(r.threadId)}
            title={r.hidden ? "Hidden from BB's thread list" : undefined}
            style={{ paddingLeft: `${0.5 + r.depth * 0.75}rem` }}
            className={`block w-full min-w-0 rounded-md py-1 pr-2 text-left hover:bg-state-hover ${r.hidden ? "bg-muted" : ""}`}
          >
            <span
              className={`block truncate leading-5 ${roomy ? "text-[13px]" : "text-xs"} ${r.depth ? "text-muted-foreground" : "text-foreground"}`}
            >
              {r.depth ? "↳ " : ""}
              {r.title}
            </span>
            <span className="block truncate text-[11px] leading-4 text-muted-foreground">
              {stateLabel(r)}
            </span>
          </button>
        </li>
      ))}
      {total > shownRoots ? (
        <li className="px-2 py-0.5 text-[11px] text-muted-foreground">
          The newest {shownRoots} of {total}. The agent's Threads tab lists more.
        </li>
      ) : null}
    </ul>
  );
}
