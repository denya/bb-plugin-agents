import type { ReactNode } from "react";
import { type Part, visibleParts } from "../lib/oneAnswer.ts";
import type { TaskEntry } from "../lib/types.ts";

export function Answer({
  parts,
  labels,
  body,
  files,
  open,
  actions,
  pending,
}: {
  parts: Part[];
  labels: { workers: string; original: string };
  body: (part: Part) => ReactNode;
  files: (part: TaskEntry) => ReactNode;
  open: (part: TaskEntry) => void;
  actions: (part: Part) => ReactNode;
  pending: { ref: string; title: string; state: string }[];
}) {
  const sources = parts.filter((p): p is TaskEntry => p.kind === "task");
  return (
    <div className="min-w-0 text-sm leading-6 [overflow-wrap:anywhere]">
      {visibleParts(parts).map((p) => (
        <div key={p.id} className="my-1 min-w-0" data-agents-text="">
          {p.kind === "task" && p.event === "failed" ? (
            <strong className="text-destructive">{p.title} · failed</strong>
          ) : null}
          {body(p)}
        </div>
      ))}
      {sources.map((p) => (
        <div key={p.id}>{files(p)}</div>
      ))}
      {pending.map((t) => (
        <div key={t.ref} className="text-muted-foreground">
          {t.title} · {t.state}
        </div>
      ))}
      <details className="mt-1 min-w-0">
        <summary className="min-h-11 cursor-pointer py-2 text-muted-foreground">
          {labels.workers} · {sources.length}
        </summary>
        {parts.map((p) => (
          <div
            key={p.id}
            data-entry={p.id === parts[0]?.id ? undefined : p.id}
            className="min-w-0 border-l border-border pl-2"
          >
            {p.kind === "task" ? (
              <button
                type="button"
                disabled={!p.thread}
                onClick={() => open(p)}
                className="min-h-11 max-w-full whitespace-normal text-left text-brand hover:underline"
              >
                {p.title} · {p.event} {p.thread ? "↗" : ""}
              </button>
            ) : (
              <span>Front desk</span>
            )}
            <details>
              <summary className="min-h-11 cursor-pointer py-2">{labels.original}</summary>
              {body(p)}
              {actions(p)}
            </details>
          </div>
        ))}
      </details>
    </div>
  );
}
