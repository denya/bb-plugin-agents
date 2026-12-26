import type { ReactNode } from "react";
import {
  answerFiles,
  answerSources,
  answerVis,
  type Part,
  visibleParts,
} from "../lib/oneAnswer.ts";
import type { TaskEntry } from "../lib/types.ts";
import { AnswerLink } from "./ReplyChain.tsx";

export function Answer({
  parts,
  labels,
  body,
  files,
  vis,
  open,
  actions,
  pending,
}: {
  parts: Part[];
  labels: { workers: string; original: string };
  body: (part: Part) => ReactNode;
  files: (part: TaskEntry) => ReactNode;
  vis?: (id: string) => ReactNode;
  open: (part: TaskEntry) => void;
  actions: (part: Part) => ReactNode;
  pending: { ref: string; title: string; state: string }[];
}) {
  const groups = answerSources(parts);
  const shown = visibleParts(parts);
  // A jump to a part lands on its text here, else on its original under the
  // fold, opened (AGT-637). The block itself carries the first part's id.
  const inSight = new Set(shown.map((p) => p.id));
  return (
    <div className="min-w-0 text-sm leading-6 [overflow-wrap:anywhere]">
      {shown.map((p) => (
        <div
          key={p.id}
          className="my-1 min-w-0"
          data-agents-text=""
          data-entry={p.id === parts[0]?.id ? undefined : p.id}
        >
          {p.kind === "task" && p.event === "failed" ? (
            <strong className="text-destructive">{p.title} · failed</strong>
          ) : null}
          {body(p)}
        </div>
      ))}
      {answerFiles(parts).map((p) => (
        <div key={p.id}>{files(p)}</div>
      ))}
      {vis ? answerVis(parts, shown).map((id) => <div key={id}>{vis(id)}</div>) : null}
      {pending.map((t) => (
        <div key={t.ref} className="text-muted-foreground">
          {t.title} · {t.state}
        </div>
      ))}
      <details className="mt-1 min-w-0">
        <summary className="min-h-11 cursor-pointer py-2 text-muted-foreground">
          {labels.workers} · {groups.filter((g) => g[0]?.kind === "task").length}
        </summary>
        {groups.map((versions) => {
          const p = versions.at(-1)!;
          return (
            <div key={versions[0]!.id} className="min-w-0 border-l border-border pl-2">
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
              {versions.map((v, i) => (
                <div
                  key={v.id}
                  data-entry={inSight.has(v.id) || v.id === parts[0]?.id ? undefined : v.id}
                >
                  {v.carriedBy ? (
                    <AnswerLink chain={{ from: { id: v.carriedBy, count: 1 } }} />
                  ) : null}
                  <details data-original={inSight.has(v.id) ? undefined : v.id}>
                    <summary className="min-h-11 cursor-pointer py-2">
                      {labels.original}
                      {versions.length > 1 ? ` · ${i + 1}` : ""}
                    </summary>
                    {body(v)}
                    {actions(v)}
                  </details>
                </div>
              ))}
            </div>
          );
        })}
      </details>
    </div>
  );
}
