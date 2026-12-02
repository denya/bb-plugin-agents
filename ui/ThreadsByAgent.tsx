// B-073 (AGT-69): in the house, «Threads by agent»: one chip per agent; the
// chosen agent's matters and the threads bound to it, grouped by project.
// BB's own thread list cannot be filtered by a plugin, so this list is ours.

import { useBbNavigate, experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { Icon } from "@/components/ui/icon";
import { rpcContract } from "../contract.ts";
import type { AgentSummary } from "../lib/ops.ts";
import { groupByProject } from "../lib/threadsByAgent.ts";

export function ThreadsByAgent({ agents }: { agents: readonly AgentSummary[] }) {
  const navigate = useBbNavigate();
  const [open, setOpen] = useState(false);
  const [slug, setSlug] = useState<string | null>(null);
  const chosen = slug ?? agents[0]?.slug ?? null;
  const q = useRpcQuery({
    contract: rpcContract,
    method: "bindings.listForAgent",
    input: { slug: chosen ?? "" },
    enabled: open && !!chosen,
  });
  if (!agents.length) return null;
  const d = q.data;
  const groups = d
    ? groupByProject([
        ...(d.matters?.open ?? []).map((m) => ({
          threadId: m.threadId ?? null,
          title: m.title,
          project: m.project,
          at: m.at,
          kind: "matter" as const,
        })),
        ...d.threads.map((t) => ({
          threadId: t.threadId,
          title: t.title,
          project: t.project,
          at: t.updatedAt,
          kind: "thread" as const,
        })),
      ])
    : [];
  return (
    <section className="px-2 pb-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-1.5 rounded-md px-1 py-1 text-xs font-medium uppercase tracking-wide text-muted-foreground hover:bg-state-hover"
      >
        <Icon name="ChevronRight" className={`size-3.5 ${open ? "rotate-90" : ""}`} />
        Threads by agent
      </button>
      {open ? (
        <div className="px-1 pt-1">
          <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Agent">
            {agents.map((a) => (
              <button
                key={a.slug}
                type="button"
                role="radio"
                aria-checked={a.slug === chosen}
                onClick={() => setSlug(a.slug)}
                className={`min-h-8 rounded-full border px-2.5 text-xs ${
                  a.slug === chosen
                    ? "border-foreground bg-state-hover text-foreground"
                    : "border-border text-muted-foreground hover:text-foreground"
                }`}
              >
                {a.name}
              </button>
            ))}
          </div>
          {q.isLoading ? (
            <p className="pt-2 text-xs text-muted-foreground">Loading…</p>
          ) : groups.length === 0 ? (
            <p className="pt-2 text-xs text-muted-foreground">No matters or threads yet.</p>
          ) : (
            groups.map((g) => (
              <div key={g.project || "none"} className="pt-2">
                <h4 className="pb-0.5 text-xs font-medium text-muted-foreground">
                  {g.project || "No project"}
                </h4>
                <ul className="divide-y divide-border">
                  {g.rows.map((r) => (
                    <li key={`${r.kind}:${r.threadId ?? r.title}`}>
                      <button
                        type="button"
                        disabled={!r.threadId}
                        onClick={() => r.threadId && navigate.toThread(r.threadId)}
                        className="flex w-full items-start gap-2 py-1.5 text-left text-sm disabled:cursor-default"
                      >
                        <span className="min-w-0 flex-1 break-words hover:underline">
                          {r.title}
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {r.kind === "matter" ? "matter" : "thread"}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ))
          )}
        </div>
      ) : null}
    </section>
  );
}
