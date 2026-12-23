// B-185: every agent's routines in one place, grouped by agent. Shown on BB's
// Settings → Plugins → Agents page and, folded, on the overview of all agents.
// An agent's own Routines tab shows only that agent's routines.

import { useRpc, experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import { useState } from "react";
import { rpcContract } from "../contract.ts";
import type { RoutineView as View } from "../lib/routines-view.ts";
import { Avatar } from "./Avatar.tsx";
import { CaseThreadsLine, RoutineRow, RoutinesInSettings, SendRules } from "./RoutinesPart.tsx";
import { errorText } from "./shared.ts";

type Filter = "all" | "waiting" | "active" | "paused" | "orphan";

const chip =
  "inline-flex h-7 items-center rounded-full border border-border px-2.5 text-xs whitespace-nowrap hover:bg-state-hover max-md:pointer-coarse:h-9";
const action =
  "inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs font-medium text-foreground hover:bg-state-hover disabled:opacity-40 max-md:pointer-coarse:h-10";
// Group marks, one colour per agent, with fallbacks.
const MARKS = [
  "var(--chart-1, #2563eb)",
  "var(--chart-2, #16a34a)",
  "var(--chart-3, #d97706)",
  "var(--chart-4, #9333ea)",
  "var(--chart-5, #db2777)",
  "var(--chart-6, #0891b2)",
];

const waits = (r: View) => !r.approved && r.state === "paused";

function fits(f: Filter, r: View, archived: boolean): boolean {
  switch (f) {
    case "all":
      return true;
    case "orphan":
      return archived;
    case "waiting":
      return !archived && waits(r);
    case "active":
      return !archived && r.state === "active";
    case "paused":
      return !archived && r.approved && (r.state === "paused" || r.state === "blocked");
  }
}

export function AllRoutines({
  initial = "all",
  inSettings = true,
}: {
  initial?: Filter;
  inSettings?: boolean;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const q = useRpcQuery({ contract: rpcContract, method: "routines.all", input: {} });
  const [filter, setFilter] = useState<Filter>(initial);
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState<string[]>([]);
  const [off, setOff] = useState<Set<string>>(new Set());
  const [arming, setArming] = useState<string | null>(null);
  const data = q.data;
  if (q.error)
    return (
      <p className="text-xs text-destructive-text" role="alert">
        {errorText(q.error)}
      </p>
    );
  if (!data) return <p className="text-xs text-muted-foreground">Loading…</p>;
  const groups = data.groups;
  const live = groups.filter((g) => !g.archived);
  const orphans = groups.filter((g) => g.archived);
  const flat = groups.flatMap((g) => g.routines.map((r) => ({ g, r })));
  const count = (f: Filter) => flat.filter(({ g, r }) => fits(f, r, g.archived)).length;
  const waiting = flat.filter(({ g, r }) => !g.archived && waits(r));
  const key = (slug: string, id: string) => `${slug}/${id}`;
  const chosen = waiting.filter(({ g, r }) => !off.has(key(g.slug, r.id)));
  const live2 = live.map((g) => ({ slug: g.slug, name: g.name }));
  const refresh = () => void q.refetch?.();

  const turnOn = async () => {
    setBusy(true);
    setNotes([]);
    try {
      const { results } = await rpc.call("routines.turnOnMany", {
        items: chosen.map(({ g, r }) => ({ slug: g.slug, id: r.id })),
      });
      setNotes(results.filter((x) => !x.ok).map((x) => `«${x.id}»: ${x.text}`));
    } catch (e) {
      setNotes([errorText(e)]);
    } finally {
      setBusy(false);
      refresh();
    }
  };
  const move = async (slug: string, id: string, to: string) => {
    try {
      const r = await rpc.call("routines.move", { slug, id, to });
      setNotes(r.ok ? [] : [r.text]);
    } catch (e) {
      setNotes([errorText(e)]);
    }
    refresh();
  };
  const remove = async (items: Array<{ slug: string; id: string }>) => {
    setArming(null);
    for (const it of items) {
      try {
        await rpc.call("routines.do", { slug: it.slug, id: it.id, action: "delete" });
      } catch (e) {
        setNotes([errorText(e)]);
      }
    }
    refresh();
  };

  const total = flat.length;
  const chips: Array<[Filter, string]> = [
    ["all", `All ${total}`],
    ["waiting", `Wait for approval ${count("waiting")}`],
    ["active", `Active ${count("active")}`],
    ["paused", `Paused ${count("paused")}`],
    ...(orphans.length
      ? ([["orphan", `No live agent ${count("orphan")}`]] as Array<[Filter, string]>)
      : []),
  ];
  const shown = (g: (typeof groups)[number]) =>
    g.routines.filter((r) => fits(filter, r, g.archived));

  return (
    <RoutinesInSettings.Provider value={inSettings}>
      <div className="min-w-0">
        <p className="break-words text-xs text-muted-foreground">
          {total} routine{total === 1 ? "" : "s"} · {live.length} live agent
          {live.length === 1 ? "" : "s"}
          {orphans.length ? `, ${orphans.length} archived` : ""} · {waiting.length} wait for
          approval · runs in 24 h: {data.all.used} of {data.all.limit} · times in {data.zone}. To
          create a routine or change its schedule, ask the agent in its chat.
        </p>
        <fieldset className="mt-2 flex flex-wrap gap-1.5" aria-label="Filter routines">
          {chips.map(([f, label]) => (
            <button
              key={f}
              type="button"
              aria-pressed={filter === f}
              className={`${chip} ${filter === f ? "bg-foreground text-background hover:bg-foreground" : "text-foreground"}`}
              onClick={() => setFilter(f)}
            >
              {label}
            </button>
          ))}
        </fieldset>
        {total === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            No agent has routines yet. Ask an agent in its chat to set one up.
          </p>
        ) : null}
        {groups.map((g, gi) => {
          const rows = shown(g);
          if (!rows.length) return null;
          const gWait = g.routines.filter(waits).length;
          return (
            <section key={g.slug} className="mt-4 min-w-0">
              <h4
                className={`flex min-w-0 items-center gap-2 rounded-md border-l-4 px-2 py-1.5 text-sm font-medium ${g.archived ? "bg-warning/10" : "bg-muted/50"}`}
                style={{
                  borderLeftColor: g.archived
                    ? "var(--warning, #d97706)"
                    : MARKS[gi % MARKS.length],
                }}
              >
                {g.archived ? null : (
                  <Avatar slug={g.slug} name={g.name} avatar={g.avatar} size={20} />
                )}
                <span className="min-w-0 flex-1 break-words">
                  {g.archived ? `No live agent: «${g.name}» (archived)` : g.name} ·{" "}
                  {g.routines.length}
                  {!g.archived && gWait ? ` · ${gWait} wait` : ""}
                </span>
                {g.archived ? (
                  <span className="shrink-0 text-xs font-normal text-muted-foreground">
                    does not run
                  </span>
                ) : null}
              </h4>
              <ul className="divide-y divide-border px-1">
                {rows.map((r) =>
                  g.archived ? (
                    <li key={r.id} className="py-3">
                      <p className="break-words text-sm font-medium">{r.title}</p>
                      <p className="break-words text-xs text-muted-foreground">{r.trigger}</p>
                      {r.caseThreads ? <CaseThreadsLine /> : null}
                      <SendRules r={r} />
                      <div className="mt-2 flex flex-wrap gap-2">
                        <select
                          className={`${action} max-w-full bg-transparent`}
                          aria-label={`Move «${r.title}» to agent`}
                          value=""
                          onChange={(e) =>
                            e.target.value && void move(g.slug, r.id, e.target.value)
                          }
                        >
                          <option value="">Move to agent…</option>
                          {live2.map((a) => (
                            <option key={a.slug} value={a.slug}>
                              {a.name}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className={`${action} ${arming === key(g.slug, r.id) ? "border-destructive/50 text-destructive-text" : ""}`}
                          onClick={() =>
                            arming === key(g.slug, r.id)
                              ? void remove([{ slug: g.slug, id: r.id }])
                              : setArming(key(g.slug, r.id))
                          }
                        >
                          {arming === key(g.slug, r.id) ? "Delete?" : "Delete"}
                        </button>
                      </div>
                    </li>
                  ) : (
                    <li key={r.id} className="flex min-w-0 items-start gap-2">
                      {waits(r) ? (
                        <input
                          type="checkbox"
                          className="mt-4 size-4 shrink-0"
                          aria-label={`Select «${r.title}» to turn on`}
                          checked={!off.has(key(g.slug, r.id))}
                          onChange={(e) =>
                            setOff((s) => {
                              const n = new Set(s);
                              if (e.target.checked) n.delete(key(g.slug, r.id));
                              else n.add(key(g.slug, r.id));
                              return n;
                            })
                          }
                        />
                      ) : null}
                      <ul className="min-w-0 flex-1">
                        <RoutineRow slug={g.slug} r={r} zone={data.zone} />
                      </ul>
                    </li>
                  ),
                )}
              </ul>
              {g.archived && g.routines.length > 1 ? (
                <button
                  type="button"
                  className="mt-1 px-1 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
                  onClick={() =>
                    arming === `all:${g.slug}`
                      ? void remove(g.routines.map((r) => ({ slug: g.slug, id: r.id })))
                      : setArming(`all:${g.slug}`)
                  }
                >
                  {arming === `all:${g.slug}`
                    ? `Delete all ${g.routines.length}?`
                    : `Delete all ${g.routines.length}`}
                </button>
              ) : null}
            </section>
          );
        })}
        {waiting.length && (filter === "all" || filter === "waiting") ? (
          <div className="mt-4 border-t border-border pt-3">
            <button
              type="button"
              className="rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50 max-md:pointer-coarse:py-2.5"
              disabled={busy || chosen.length === 0}
              onClick={() => void turnOn()}
            >
              {busy ? "Turning on…" : `Turn on selected (${chosen.length})`}
            </button>
            <p className="mt-1.5 text-xs text-muted-foreground">
              Turning them on is your approval; each one goes through its agent's daily limit.
            </p>
          </div>
        ) : null}
        {notes.length ? (
          <ul className="mt-2 text-xs text-destructive-text" role="alert">
            {notes.map((n) => (
              <li key={n} className="break-words">
                {n}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </RoutinesInSettings.Provider>
  );
}

/** The overview's one line: «N new routines wait for you · Review», which unfolds the list. */
export function RoutinesWaitLine() {
  const q = useRpcQuery({ contract: rpcContract, method: "routines.pending", input: {} });
  const [open, setOpen] = useState(false);
  const n = q.data?.items.length ?? 0;
  if (!n && !open) return null;
  return (
    <section className="mb-3 rounded-md border border-border px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 break-words">
          {n} new {n === 1 ? "routine waits" : "routines wait"} for you
        </span>
        <button
          type="button"
          className="rounded px-2 py-1 font-medium text-foreground hover:bg-state-hover"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? "Hide" : "Review"}
        </button>
      </div>
      {open ? (
        <div className="mt-2">
          <AllRoutines initial="waiting" inSettings={false} />
        </div>
      ) : null}
    </section>
  );
}
