// The agent's Routines part: what each routine
// does and when, its last run, and pause/resume, Run now and delete. Creating
// and changing schedules stays in the chat with the agent.

import {
  experimental_useAppPanel as useAppPanel,
  useRpc,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { rpcContract } from "../contract.ts";
import type { RoutineRunView as RunView, RoutineView as View } from "../lib/routines-view.ts";
import { isNarrow, requestScroll } from "./panelState.ts";
import { errorText } from "./shared.ts";

// 32 px on a mouse, 40 px under a finger on a phone.
const action =
  "inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-2.5 text-xs font-medium text-foreground hover:bg-state-hover disabled:opacity-40 max-md:pointer-coarse:h-10 max-md:pointer-coarse:px-3 max-md:pointer-coarse:text-sm";
const link =
  "inline-flex items-center gap-1 rounded text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline max-md:pointer-coarse:min-h-10 max-md:pointer-coarse:text-sm";

const STATE_LOOK: Record<View["state"], { label: string; dot: string; text: string }> = {
  active: { label: "Active", dot: "bg-success", text: "text-muted-foreground" },
  paused: { label: "Paused", dot: "bg-warning", text: "text-warning-text" },
  blocked: { label: "Blocked", dot: "bg-destructive", text: "text-destructive-text" },
  done: { label: "Done", dot: "bg-muted-foreground/40", text: "text-muted-foreground" },
};
// Added from the command line and never turned on.
const NEW_LOOK = { label: "New · off", dot: "bg-muted-foreground/40", text: "text-foreground" };

function useShowInChat(slug: string) {
  const panel = useAppPanel();
  return (anchor: string) => {
    requestScroll(slug, anchor);
    if (isNarrow()) panel.close();
  };
}

function RunLine({
  slug,
  run,
  prefix,
  suffix,
}: {
  slug: string;
  run: RunView;
  prefix?: string;
  suffix?: string;
}) {
  const show = useShowInChat(slug);
  const bad = run.status === "failed" || run.status === "missed";
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
      <span className={bad ? "text-destructive-text" : ""}>
        {prefix ? `${prefix} ` : ""}
        {run.when}
        {suffix ?? ""} · {run.cause} · {run.outcome}
      </span>
      {run.anchor ? (
        <button type="button" className={link} onClick={() => show(run.anchor as string)}>
          <Icon name="MessageSquare" className="size-3" />
          Show in chat
        </button>
      ) : null}
    </p>
  );
}

function RoutineRow({ slug, r, zone }: { slug: string; r: View; zone: string }) {
  const zoneNote = r.zone !== zone ? ` (${r.zone})` : "";
  const rpc = useRpc<typeof rpcContract>();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [history, setHistory] = useState(false);
  // A new routine shows what it does: turning it on is the user's approval.
  const [showBrief, setShowBrief] = useState(!r.approved);
  const [msg, setMsg] = useState<{ text: string; error: boolean } | null>(null);
  const look = r.approved || r.state !== "paused" ? STATE_LOOK[r.state] : NEW_LOOK;
  const lastOpen = r.last?.status === "running" || r.last?.status === "reserved";
  // A note ("Started…") answers one press and fades after 8 s, or when the
  // run it speaks of ends. A refusal stays until the routine moves on.
  useEffect(() => {
    if (!msg || msg.error) return;
    const t = setTimeout(() => setMsg(null), 8000);
    return () => clearTimeout(t);
  }, [msg]);
  const moved = `${r.state}:${r.last?.id ?? ""}:${r.last?.status ?? ""}`;
  useEffect(() => setMsg((m) => (m?.error ? null : m)), [moved]);
  const wasOpen = useRef(lastOpen);
  useEffect(() => {
    if (wasOpen.current && !lastOpen) setMsg(null);
    wasOpen.current = lastOpen;
  }, [lastOpen]);
  const act = async (a: "pause" | "resume" | "delete" | "run") => {
    setBusy(true);
    setMsg(null);
    try {
      const out = await rpc.call("routines.do", { slug, id: r.id, action: a });
      if (!out.ok) setMsg({ text: out.text, error: true });
      else if (a === "run") setMsg({ text: out.note ?? "Started.", error: false });
      else if (out.note) setMsg({ text: out.note, error: false });
    } catch (err) {
      setMsg({ text: errorText(err), error: true });
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  };
  const canResume = r.state === "paused" || r.state === "blocked";
  return (
    <li className="py-3">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="break-words text-sm font-medium">{r.title}</p>
          <p className="break-words text-xs text-muted-foreground" title={r.label || undefined}>
            {r.trigger}
          </p>
          {r.probe ? <p className="break-words text-xs text-muted-foreground">{r.probe}</p> : null}
        </div>
        <span className={`mt-0.5 inline-flex shrink-0 items-center gap-1.5 text-xs ${look.text}`}>
          <span className={`size-2 rounded-full ${look.dot}`} aria-hidden />
          {look.label}
        </span>
      </div>
      <div className="mt-1.5 space-y-0.5">
        {r.why && r.state !== "active" && r.why !== look.label ? (
          <p className={`break-words text-xs ${look.text}`}>{r.why}</p>
        ) : null}
        {r.running && !lastOpen ? (
          <p className="flex items-center gap-1.5 text-xs text-foreground">
            <Icon name="Loader" className="size-3 animate-spin" />
            Running now
          </p>
        ) : null}
        {r.waitingAnswer ? (
          <p className="break-words text-xs text-foreground">
            Waits for your answer to its last question. Scheduled runs skip until you answer or
            dismiss it.
          </p>
        ) : null}
        {r.next ? (
          <p className="text-xs text-muted-foreground">
            Next: {r.next.when}
            {zoneNote}
          </p>
        ) : null}
        {r.last ? (
          <RunLine slug={slug} run={r.last} prefix="Last:" suffix={zoneNote} />
        ) : (
          <p className="text-xs text-muted-foreground">Has not run yet.</p>
        )}
        <p className="text-xs text-muted-foreground">
          {r.runs24h === 0
            ? "No runs in the last 24 h"
            : `${r.runs24h} run${r.runs24h === 1 ? "" : "s"} in the last 24 h`}
        </p>
      </div>
      {confirm ? (
        <fieldset className="mt-2 rounded-lg border border-destructive/40 px-3 py-2">
          <legend className="sr-only">Confirm delete</legend>
          <p className="text-xs">
            Delete «{r.title}»? It will not run again. To get it back, ask the agent to set it up
            anew.
            {r.running
              ? " A run is going now: it finishes unless you stop it as work in the chat."
              : ""}
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              className={`${action} border-destructive/50 text-destructive-text`}
              onClick={() => void act("delete")}
            >
              <Icon name="Trash2" className="size-3.5" />
              Delete
            </button>
            <button type="button" className={action} onClick={() => setConfirm(false)}>
              Cancel
            </button>
          </div>
        </fieldset>
      ) : (
        <div className="mt-2 flex flex-wrap gap-2">
          {r.state === "done" ? null : canResume ? (
            <button
              type="button"
              disabled={busy}
              className={action}
              onClick={() => void act("resume")}
            >
              <Icon name="Play" className="size-3.5" />
              {r.approved ? "Resume" : "Turn on"}
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              className={action}
              onClick={() => void act("pause")}
            >
              <Icon name="Pause" className="size-3.5" />
              Pause
            </button>
          )}
          {r.state === "done" ? null : (
            <button
              type="button"
              disabled={busy || r.running}
              title={r.running ? "A run is going now" : undefined}
              className={action}
              onClick={() => void act("run")}
            >
              <Icon name="Zap" className="size-3.5" />
              Run now
            </button>
          )}
          <button
            type="button"
            className={action}
            aria-expanded={showBrief}
            onClick={() => setShowBrief(!showBrief)}
          >
            <Icon name={showBrief ? "ChevronDown" : "ChevronRight"} className="size-3.5" />
            What it does
          </button>
          {r.recent.length > 1 ? (
            <button
              type="button"
              className={action}
              aria-expanded={history}
              onClick={() => setHistory(!history)}
            >
              <Icon name={history ? "ChevronDown" : "ChevronRight"} className="size-3.5" />
              Last runs
            </button>
          ) : null}
          <button
            type="button"
            disabled={busy}
            className={action}
            aria-label={`Delete ${r.title}`}
            onClick={() => {
              setMsg(null);
              setConfirm(true);
            }}
          >
            <Icon name="Trash2" className="size-3.5" />
            Delete
          </button>
        </div>
      )}
      {msg ? (
        <p
          className={`mt-1.5 break-words text-xs ${msg.error ? "text-destructive-text" : "text-muted-foreground"}`}
          role={msg.error ? "alert" : "status"}
        >
          {msg.text}
        </p>
      ) : null}
      {showBrief ? (
        <p className="mt-2 whitespace-pre-wrap break-words border-l border-border pl-3 text-xs text-muted-foreground">
          {r.brief}
        </p>
      ) : null}
      {history ? (
        <ul className="mt-2 space-y-1 border-l border-border pl-3">
          {r.recent.map((x) => (
            <li key={x.id}>
              <RunLine slug={slug} run={x} suffix={zoneNote} />
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export function RoutinesPart({ slug, name }: { slug: string; name: string }) {
  const q = useRpcQuery({ contract: rpcContract, method: "routines.list", input: { slug } });
  const data = q.data;
  return (
    <div>
      <h3 className="text-sm font-medium">Routines</h3>
      <p className="mt-0.5 text-xs text-muted-foreground">
        Work {name} does by itself: on a schedule, from the command line, or when a thread fails.
      </p>
      {q.error ? (
        <p className="mt-2 text-xs text-destructive-text" role="alert">
          {errorText(q.error)}
        </p>
      ) : null}
      {data ? (
        <p className="mt-2 text-xs text-muted-foreground">
          Runs in the last 24 h: {data.agent.used} of {data.agent.limit} for this agent,{" "}
          {data.all.used} of {data.all.limit} for all agents. Times in {data.zone}.
        </p>
      ) : null}
      {data && !data.routines.length ? (
        <div className="py-6 text-center">
          <p className="text-sm text-muted-foreground">No routines yet.</p>
          <p className="mx-auto mt-1 max-w-xs text-xs text-muted-foreground">
            Ask {name} in the chat to set one up, for example: «every weekday at 9:00 check my mail
            and tell me what is waiting for my answer».
          </p>
        </div>
      ) : (
        <ul className="mt-1 divide-y divide-border">
          {data?.routines.map((r) => (
            <RoutineRow key={r.id} slug={slug} r={r} zone={data.zone} />
          ))}
        </ul>
      )}
      {data?.routines.length ? (
        <p className="mt-2 text-xs text-muted-foreground/80">
          To create a routine or change its schedule, ask {name} in the chat.
        </p>
      ) : null}
    </div>
  );
}
