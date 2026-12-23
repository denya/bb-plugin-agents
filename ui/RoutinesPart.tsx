import { decisionApi } from "../lib/probe-queue.ts";
// The agent's Routines part: what each routine
// does and when, its last run, and pause/resume, Run now, Edit and delete.
// AGT-492: name, schedule and task are changed with Edit in the row (or in the
// chat); creating a routine stays in the chat with the agent.

import {
  experimental_useAppPanel as useAppPanel,
  useRpc,
  experimental_useRpcQuery as useRpcQuery,
  experimental_useSidebarThreads as useSidebarThreads,
} from "@get-bb/plugin-sdk/app";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { rpcContract } from "../contract.ts";
import { cronWords } from "../lib/cronWords.ts";
import {
  BRIEF_MAX,
  type ClockKind,
  type EditField,
  type EditForm,
  editPatch,
  formFrom,
  isClock,
  patchEmpty,
  switchKind,
} from "../lib/routineEditForm.ts";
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

/** B-185: rows also render on BB's Settings page, where there is no agent panel or chat. */
export const RoutinesInSettings = createContext(false);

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
  const bad = run.status === "failed" || run.status === "missed";
  const text = (
    <span className={bad ? "text-destructive-text" : ""}>
      {prefix ? `${prefix} ` : ""}
      {run.when}
      {suffix ?? ""} · {run.cause} · {run.outcome}
    </span>
  );
  if (useContext(RoutinesInSettings))
    return (
      <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">{text}</p>
    );
  return <LinkedRunLine slug={slug} run={run} text={text} />;
}

function LinkedRunLine({ slug, run, text }: { slug: string; run: RunView; text: React.ReactNode }) {
  const show = useShowInChat(slug);
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
      {text}
      {run.anchor ? (
        <button type="button" className={link} onClick={() => show(run.anchor as string)}>
          <Icon name="MessageSquare" className="size-3" />
          Show in chat
        </button>
      ) : null}
    </p>
  );
}

const CLASS_MODE_WORDS: Record<string, string> = {
  off: "off",
  shadow: "in shadow (records only)",
  on: "on",
};

const STATE_WORDS: Record<string, string> = {
  active: "active",
  paused: "paused by you",
  stopped: "stopped (all probes)",
  "routine-paused": "routine paused",
  "agent-paused": "agent paused",
  stale: "stale",
  failing: "failing",
  blocked: "blocked",
};

/** AGT-360: which chats feed this routine, what the probe did last, and its pause. */
function ProbeBlock({
  slug,
  id,
  v,
  zone,
}: {
  slug: string;
  id: string;
  v: NonNullable<View["probeInfo"]>;
  zone: string;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [busy, setBusy] = useState(false);
  const [catchUp, setCatchUp] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const t = (s?: string) =>
    s
      ? new Date(s).toLocaleString(undefined, {
          timeZone: zone || undefined,
          day: "numeric",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        })
      : "—";
  const toggle = async (on: boolean, all = false) => {
    setBusy(true);
    setErr(null);
    try {
      if (all) await rpc.call("probes.stop", { on });
      else await rpc.call("routines.probe", { slug, id, on, ...(on ? {} : { catchUp }) });
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const paused = v.state === "paused";
  return (
    <div className="mt-1 w-full space-y-0.5 rounded-md border border-border px-2 py-1.5 text-xs text-muted-foreground">
      <p className="flex flex-wrap items-center gap-x-2">
        <span className="font-medium text-foreground">Probe</span>
        <span>
          {STATE_WORDS[v.state] ?? v.state}
          {v.pausedSince ? ` since ${t(v.pausedSince)}` : ""}
          {v.note ? ` · ${v.note}` : ""}
        </span>
        {v.live ? <span>· a probe run is live</span> : null}
      </p>
      {v.sources.map((s) => (
        <p key={`${s.kind}:${s.account}`} className="break-words">
          {s.kind} · {s.account} ·{" "}
          {s.delivery === "snapshot"
            ? "archive snapshot"
            : s.delivery === "poll"
              ? "polls up to every 2 min"
              : "live events"}
          {s.chats.length ? ` · ${s.chats.join(", ")}` : ""}
          {s.filters.length ? ` · ${s.filters.join(", ")}` : ""}
          {s.health && s.health.state !== "ok"
            ? ` · ${s.health.state === "down" ? "cannot read" : s.health.state === "waiting" ? "waiting" : "stale"} since ${t(s.health.at)}${s.health.why ? ` (${s.health.why})` : ""}`
            : s.health?.why
              ? ` · ${s.health.why}`
              : ""}
        </p>
      ))}
      <p className="break-words">
        Last check {t(v.last.checkAt)}
        {v.last.checkWhy ? ` (${v.last.checkWhy})` : ""}
        {v.last.batch ? ` · last batch ${t(v.last.batch.at)}: ${v.last.batch.n}` : ""}
        {v.last.fire ? ` · last run ${t(v.last.fire.at)}` : ""}
      </p>
      {v.last.verdict ? (
        <p className="break-words">
          Classifier ({decisionApi(v.last.verdict.backend)} · {v.last.verdict.model}):{" "}
          {v.last.verdict.decision}
          {v.last.verdict.fallback ? " · fallback" : ""}
          {v.last.verdict.probability !== undefined
            ? ` · ${v.last.verdict.probability.toFixed(2)}`
            : ""}{" "}
          · {t(v.last.verdict.at)} · classifier's reading: {v.last.verdict.why}
        </p>
      ) : null}
      {v.trigger ? (
        <p className="break-words">
          Classifier {CLASS_MODE_WORDS[v.trigger.mode] ?? v.trigger.mode} ·{" "}
          {v.trigger.api ?? "API not recorded"} · {v.trigger.model} · {v.trigger.rules} rule
          {v.trigger.rules === 1 ? "" : "s"}
          {v.trigger.ignore ? `, ${v.trigger.ignore} ignore` : ""} · approved {v.trigger.approved}{" "}
          of {v.trigger.sources} source{v.trigger.sources === 1 ? "" : "s"}
          {v.trigger.skill ? ` · skill ${v.trigger.skill}` : ""}
        </p>
      ) : null}
      {v.queue ? (
        <p className="break-words">
          Queue: {v.queue.count} waiting since {t(v.queue.since)}
          {v.queue.next ? ` · next ${t(v.queue.next)}` : ""} ({v.queue.wait})
        </p>
      ) : null}
      {v.stall ? (
        <p className="break-words text-destructive-text">
          Cannot start since {t(v.stall.since)}: {v.stall.why}. Next try {t(v.stall.next)}.
        </p>
      ) : null}
      {v.speed ? (
        <p>
          Event to decision request, 24 h: p50 {v.speed.p50} ms · p95 {v.speed.p95} ms ·{" "}
          {v.speed.samples} samples · {v.speed.inputTokens} input tokens
        </p>
      ) : null}
      {v.trigger && v.week.batches ? (
        <p className="break-words">
          7 days: {v.week.batches} batches · {v.week.skip} skipped
          {v.week.skipReported ? ` (${v.week.skipReported} of them a run reported)` : ""}
          {v.week.unavailable ? ` · ${v.week.unavailable} unavailable` : ""}
          {v.week.notRelevant ? ` · ${v.week.notRelevant} not relevant` : ""}
        </p>
      ) : null}
      <p>
        24 h: {v.day.checks} checks · {v.day.batches} batches · {v.day.runs} dispatches
        {v.day.muted ? ` · ${v.day.muted} poke${v.day.muted === 1 ? "" : "s"} muted` : ""}
      </p>
      {v.gap ? (
        <p className="break-words">
          Stopped {t(v.gap.from)}–{t(v.gap.to)} · {v.gap.count} message
          {v.gap.count === 1 ? "" : "s"} not read{v.gap.told ? " (passed to a run)" : ""}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        {v.state !== "stopped" ? (
          <button
            type="button"
            disabled={
              busy ||
              (!paused && v.state !== "active" && v.state !== "stale" && v.state !== "failing")
            }
            className={action}
            onClick={() => void toggle(!paused)}
          >
            {paused ? "Resume probe" : "Pause probe"}
          </button>
        ) : null}
        <button
          type="button"
          className={
            v.state === "stopped" ? action : `${action} border-destructive/50 text-destructive-text`
          }
          disabled={busy}
          onClick={() => void toggle(v.state !== "stopped", true)}
        >
          {v.state === "stopped" ? "Start probes" : "Stop all probes"}
        </button>
        {paused ? (
          <label className="flex items-center gap-1.5 max-md:pointer-coarse:min-h-10 max-md:pointer-coarse:text-sm">
            <input
              type="checkbox"
              checked={catchUp}
              onChange={(e) => setCatchUp(e.target.checked)}
            />
            and check what came meanwhile
          </label>
        ) : null}
        <span>The outside archivers keep running either way.</span>
      </div>
      {err ? <p className="text-destructive-text">{err}</p> : null}
    </div>
  );
}

export function RoutineRow({ slug, r, zone }: { slug: string; r: View; zone: string }) {
  const zoneNote = r.zone !== zone ? ` (${r.zone})` : "";
  const rpc = useRpc<typeof rpcContract>();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [history, setHistory] = useState(false);
  const [editing, setEditing] = useState(false);
  // A new routine shows what it does: turning it on is the user's approval.
  const [showBrief, setShowBrief] = useState(!r.approved);
  const [msg, setMsg] = useState<{ text: string; error: boolean } | null>(null);
  const look =
    r.kind === "hook" && r.state === "active" && r.probeInfo?.state === "stopped"
      ? { ...STATE_LOOK.paused, label: "Stopped" }
      : r.approved || r.state !== "paused"
        ? STATE_LOOK[r.state]
        : NEW_LOOK;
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
          {r.probeInfo ? (
            <ProbeBlock slug={slug} id={r.id} v={r.probeInfo} zone={zone} />
          ) : r.probe ? (
            <p className="break-words text-xs text-muted-foreground">{r.probe}</p>
          ) : null}
          {r.caseThreads ? <CaseThreadsLine /> : null}
          <SendRules r={r} />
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
      {editing ? (
        <RoutineEdit
          slug={slug}
          r={r}
          zone={zone}
          onDone={(text) => {
            setEditing(false);
            if (text) setMsg({ text, error: false });
          }}
        />
      ) : confirm ? (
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
          <button
            type="button"
            disabled={busy}
            className={action}
            aria-label={`Edit ${r.title}`}
            onClick={() => {
              setMsg(null);
              setConfirm(false);
              setEditing(true);
            }}
          >
            <Icon name="Edit" className="size-3.5" />
            Edit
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

// Inputs: full width, 16 px under a finger so iOS Safari does not zoom.
const input =
  "box-border w-full min-w-0 rounded-md border border-border bg-transparent px-2 py-1.5 font-sans text-sm text-foreground max-md:pointer-coarse:text-base";
const fieldLabel = "block text-xs font-medium text-foreground";

const KIND_WORDS: Record<ClockKind, string> = {
  cron: "Cron",
  interval: "Every N minutes",
  once: "Once at",
};

function FieldError({ id, text }: { id: string; text: string | undefined }) {
  return text ? (
    <p id={id} className="mt-1 break-words text-xs text-destructive-text" role="alert">
      {text}
    </p>
  ) : null;
}

/**
 * AGT-492 (D-096): the Edit form of a routine row. Filled once from the row;
 * a refresh of the row while it is open does not reset what was typed. Save
 * sends only the changed fields; an untouched schedule is not sent.
 */
function RoutineEdit({
  slug,
  r,
  zone,
  onDone,
}: {
  slug: string;
  r: View;
  zone: string;
  onDone: (text: string | null) => void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [start] = useState<EditForm>(() => formFrom({ ...r, zone }));
  const [form, setForm] = useState<EditForm>(start);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const top = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    top.current?.scrollIntoView?.({ block: "nearest" });
  }, []);
  const { patch, errors } = editPatch(form, start, zone);
  const empty = patchEmpty(patch);
  const bad = Object.keys(errors).length > 0;
  // A field's error shows once that field was changed, or after Save was pressed.
  const touched: Record<EditField, boolean> = {
    title: form.title !== start.title,
    brief: form.brief !== start.brief,
    cron: form.kind !== start.kind || form.cron !== start.cron,
    every: form.kind !== start.kind || form.every !== start.every,
    at: form.kind !== start.kind || form.at !== start.at,
  };
  const err = (f: EditField) => (tried || touched[f] ? errors[f] : undefined);
  const set = (patchForm: Partial<EditForm>) => {
    setRefusal(null);
    setForm((f) => ({ ...f, ...patchForm }));
  };
  const save = async () => {
    setTried(true);
    if (bad || empty) return;
    setBusy(true);
    setRefusal(null);
    try {
      const out = await rpc.call("routines.save", { slug, id: r.id, ...patch });
      if (!out.ok) setRefusal(out.text);
      else
        onDone(
          out.next.length ? `Saved. Next: ${out.next.join(", ")} (${out.timezone}).` : "Saved.",
        );
    } catch (e) {
      setRefusal(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const id = (f: string) => `rt-edit-${r.id}-${f}`;
  const words = form.kind === "cron" && form.cron.trim() ? cronWords(form.cron) : null;
  return (
    <form
      className="mt-2 min-w-0"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onDone(null);
        }
      }}
    >
      <fieldset
        ref={top}
        className="min-w-0 space-y-3 rounded-lg border border-border px-3 py-2.5"
        disabled={busy}
      >
        <legend className="sr-only">Edit routine</legend>
        <div>
          <label htmlFor={id("title")} className={fieldLabel}>
            Name
          </label>
          <input
            id={id("title")}
            className={`${input} mt-1`}
            value={form.title}
            maxLength={120}
            aria-invalid={!!err("title")}
            aria-describedby={err("title") ? id("title-err") : undefined}
            onChange={(e) => set({ title: e.target.value })}
          />
          <FieldError id={id("title-err")} text={err("title")} />
        </div>
        <div className="min-w-0">
          <p className={fieldLabel}>Schedule</p>
          {isClock(start.kind) ? (
            <div className="mt-1 space-y-2">
              <select
                aria-label="Kind of schedule"
                className={input}
                value={form.kind}
                onChange={(e) => {
                  setRefusal(null);
                  const k = e.target.value as ClockKind;
                  setForm((f) =>
                    k === start.kind
                      ? { ...f, ...start, title: f.title, brief: f.brief }
                      : switchKind(f, k, zone),
                  );
                }}
              >
                {(Object.keys(KIND_WORDS) as ClockKind[]).map((k) => (
                  <option key={k} value={k}>
                    {KIND_WORDS[k]}
                  </option>
                ))}
              </select>
              {form.kind === "cron" ? (
                <>
                  <div>
                    <label htmlFor={id("cron")} className="block text-xs text-muted-foreground">
                      Cron expression (minute hour day month weekday)
                    </label>
                    <input
                      id={id("cron")}
                      className={`${input} mt-1 font-mono`}
                      value={form.cron}
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      placeholder="0 9 * * 1-5"
                      aria-invalid={!!err("cron")}
                      onChange={(e) => set({ cron: e.target.value })}
                    />
                    {form.cron.trim() ? (
                      <p className="mt-1 break-words text-xs text-muted-foreground">
                        {words ??
                          "Not a schedule I can read in words; the server checks it on Save."}
                      </p>
                    ) : null}
                    <FieldError id={id("cron-err")} text={err("cron")} />
                  </div>
                  <div>
                    <label htmlFor={id("tz")} className="block text-xs text-muted-foreground">
                      Time zone
                    </label>
                    <input
                      id={id("tz")}
                      className={`${input} mt-1`}
                      value={form.timezone}
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      onChange={(e) => set({ timezone: e.target.value })}
                    />
                  </div>
                </>
              ) : form.kind === "interval" ? (
                <div>
                  <label htmlFor={id("every")} className="block text-xs text-muted-foreground">
                    Minutes between runs (15 or more)
                  </label>
                  <input
                    id={id("every")}
                    type="number"
                    inputMode="numeric"
                    min={15}
                    step={1}
                    className={`${input} mt-1`}
                    value={form.every}
                    aria-invalid={!!err("every")}
                    onChange={(e) => set({ every: e.target.value })}
                  />
                  <FieldError id={id("every-err")} text={err("every")} />
                </div>
              ) : (
                <div>
                  <label htmlFor={id("at")} className="block text-xs text-muted-foreground">
                    Date and time ({zone})
                  </label>
                  <input
                    id={id("at")}
                    type="datetime-local"
                    className={`${input} mt-1`}
                    value={form.at}
                    aria-invalid={!!err("at")}
                    onChange={(e) => set({ at: e.target.value })}
                  />
                  <FieldError id={id("at-err")} text={err("at")} />
                </div>
              )}
            </div>
          ) : (
            <p className="mt-1 break-words text-xs text-muted-foreground">
              {r.schedule.type === "thread"
                ? `Runs when the thread «${r.schedule.thread}» fails. Change this in the chat.`
                : "Runs when fired from the command line."}
            </p>
          )}
        </div>
        <div>
          <label htmlFor={id("brief")} className={fieldLabel}>
            Task
          </label>
          <textarea
            id={id("brief")}
            rows={8}
            className={`${input} mt-1 max-h-[60vh] resize-y overflow-auto whitespace-pre-wrap`}
            value={form.brief}
            aria-invalid={!!err("brief")}
            aria-describedby={id("brief-count")}
            onChange={(e) => set({ brief: e.target.value })}
          />
          <p
            id={id("brief-count")}
            className={`mt-0.5 text-right text-xs ${form.brief.trim().length > BRIEF_MAX ? "text-destructive-text" : "text-muted-foreground"}`}
          >
            {form.brief.trim().length} / {BRIEF_MAX}
          </p>
          <FieldError id={id("brief-err")} text={err("brief")} />
          {r.running ? (
            <p className="mt-1 break-words text-xs text-muted-foreground">
              A run is going now; it finishes with the old text. The next run uses the new one.
            </p>
          ) : null}
        </div>
        {refusal ? (
          <p className="break-words text-xs text-destructive-text" role="alert">
            {refusal}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <button
            type="submit"
            disabled={busy || empty || (tried && bad)}
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground disabled:opacity-50 max-md:pointer-coarse:h-10 max-md:pointer-coarse:px-4 max-md:pointer-coarse:text-sm"
          >
            {busy ? "Saving…" : "Save"}
          </button>
          <button type="button" className={action} onClick={() => onDone(null)}>
            Cancel
          </button>
        </div>
      </fieldset>
    </form>
  );
}

export function RoutinesPart({ slug, name }: { slug: string; name: string }) {
  const q = useRpcQuery({ contract: rpcContract, method: "routines.list", input: { slug } });
  const others = useRpcQuery({ contract: rpcContract, method: "routines.others", input: { slug } });
  const data = q.data;
  const o = others.data;
  return (
    <div>
      <PendingRoutines slug={slug} />
      <h3 className="text-sm font-medium">Routines</h3>
      <p className="mt-0.5 text-xs text-muted-foreground">
        Work {name} does by itself: on a schedule, from the command line, or when a thread fails.
      </p>
      {q.error ? (
        <p className="mt-2 text-xs text-destructive-text" role="alert">
          {errorText(q.error)}
        </p>
      ) : null}
      {data?.routines.length ? (
        <p className="mt-2 text-xs text-muted-foreground">
          Runs in the last 24 h: {data.agent.used} of {data.agent.limit} for this agent,{" "}
          {data.all.used} of {data.all.limit} for all agents. Times in {data.zone}.
        </p>
      ) : null}
      {data && !data.routines.length ? (
        <div className="py-6 text-center">
          <span className="mx-auto mb-2 grid size-9 place-items-center rounded-full bg-muted text-muted-foreground">
            <Icon name="Clock" className="size-4" />
          </span>
          <p className="break-words text-sm text-muted-foreground">{name} has no routines yet.</p>
          <p className="mx-auto mt-1 max-w-xs break-words text-xs text-muted-foreground">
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
          To create a routine, ask {name} in the chat.
        </p>
      ) : null}
      {o && o.others > 0 ? (
        <p className="mt-3 break-words border-t border-border pt-2.5 text-xs text-muted-foreground">
          Other agents have {o.others} routine{o.others === 1 ? "" : "s"}
          {o.waiting ? `; ${o.waiting} wait${o.waiting === 1 ? "s" : ""} for approval` : ""}. All
          routines: Settings → Plugins → Agents, or the overview of all agents.
        </p>
      ) : null}
    </div>
  );
}

/**
 * B-171: every routine added from the command line and never turned on, for
 * all agents, in one block. Each selected row goes through the panel's own
 * resume (the click is the approval) with its budget check.
 */
const LATER_KEY = "agents.pendingRoutines.later";

export function PendingRoutines({ slug }: { slug?: string } = {}) {
  const rpc = useRpc<typeof rpcContract>();
  // B-185: in an agent's tab only its own; without a slug, every agent's.
  const q = useRpcQuery({
    contract: rpcContract,
    method: "routines.pending",
    input: slug ? { slug } : {},
  });
  const items = q.data?.items ?? [];
  const [off, setOff] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [notes, setNotes] = useState<string[]>([]);
  // B-178: a row can be deleted here (two taps), and the block folded away.
  const [arming, setArming] = useState<string | null>(null);
  const [laterKey, setLaterKey] = useState<string | null>(() => {
    try {
      return localStorage.getItem(LATER_KEY);
    } catch {
      return null;
    }
  });
  if (!items.length) return null;
  const key = (i: { slug: string; id: string }) => `${i.slug}/${i.id}`;
  // Folded until the set of waiting routines changes.
  const setKey = items.map(key).sort().join(",");
  const later = laterKey === setKey;
  const fold = (on: boolean) => {
    const v = on ? setKey : null;
    setLaterKey(v);
    try {
      if (v) localStorage.setItem(LATER_KEY, v);
      else localStorage.removeItem(LATER_KEY);
    } catch {
      // per-viewer convenience only
    }
  };
  const remove = async (i: { slug: string; id: string; title: string; agent: string }) => {
    setArming(null);
    try {
      const r = await rpc.call("routines.do", { slug: i.slug, id: i.id, action: "delete" });
      if (!r.ok) setNotes([`${i.agent} · «${i.title}»: ${r.text}`]);
      void q.refetch?.();
    } catch (e) {
      setNotes([errorText(e)]);
    }
  };
  if (later)
    return (
      <section className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md border border-border px-3 py-2 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1">
          {items.length} new {items.length === 1 ? "routine waits" : "routines wait"} for you
        </span>
        <button
          type="button"
          className="rounded px-2 py-1 font-medium text-foreground hover:bg-state-hover"
          onClick={() => fold(false)}
        >
          Show
        </button>
      </section>
    );
  const chosen = items.filter((i) => !off.has(key(i)));
  const turnOn = async () => {
    setBusy(true);
    setNotes([]);
    try {
      const { results } = await rpc.call("routines.turnOnMany", {
        items: chosen.map((i) => ({ slug: i.slug, id: i.id })),
      });
      const failed = results.filter((r) => !r.ok);
      setNotes(
        failed.map((r) => {
          const it = items.find((i) => i.slug === r.slug && i.id === r.id);
          return `${it?.agent ?? r.slug} · «${it?.title ?? r.id}»: ${r.text}`;
        }),
      );
      void q.refetch?.();
    } catch (e) {
      setNotes([errorText(e)]);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="mb-3 rounded-md border border-border p-3">
      <div className="flex items-start gap-2">
        <h3 className="min-w-0 flex-1 text-sm font-medium">New routines wait for you</h3>
        <button
          type="button"
          className="-my-1 shrink-0 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground"
          onClick={() => fold(true)}
        >
          Later
        </button>
      </div>
      <p className="mt-0.5 text-xs text-muted-foreground">
        Added from the command line and never turned on. Turning them on is your approval.
      </p>
      <ul className="mt-2 flex flex-col gap-1.5">
        {items.map((i) => (
          <li key={key(i)} className="flex items-start gap-1">
            <label className="flex min-w-0 flex-1 items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1 size-4 shrink-0"
                checked={!off.has(key(i))}
                onChange={(e) =>
                  setOff((s) => {
                    const n = new Set(s);
                    if (e.target.checked) n.delete(key(i));
                    else n.add(key(i));
                    return n;
                  })
                }
              />
              <span className="min-w-0 break-words">
                <span className="text-muted-foreground">{i.agent} · </span>
                {i.title}
                <span className="text-xs text-muted-foreground">
                  {" "}
                  · {i.label}
                  {i.frequent ? " · more often than hourly" : ""}
                </span>
                <SendRules r={i} />
              </span>
            </label>
            <button
              type="button"
              className={`shrink-0 rounded px-2 py-0.5 text-xs hover:bg-state-hover ${arming === key(i) ? "font-medium text-destructive-text" : "text-muted-foreground hover:text-foreground"}`}
              aria-label={`Delete «${i.title}»`}
              onClick={() => (arming === key(i) ? void remove(i) : setArming(key(i)))}
              onBlur={() => setArming((a) => (a === key(i) ? null : a))}
            >
              {arming === key(i) ? "Delete?" : "Delete"}
            </button>
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="mt-2 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50"
        disabled={busy || chosen.length === 0}
        onClick={() => void turnOn()}
      >
        {busy ? "Turning on…" : `Turn on selected (${chosen.length})`}
      </button>
      {notes.length ? (
        <ul className="mt-2 text-xs text-destructive-text" role="alert">
          {notes.map((n) => (
            <li key={n} className="break-words">
              Stayed off: {n}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

type Rules = Pick<View, "sendSections" | "threadSendTargets" | "requireEventOutcomes">;

/**
 * AGT-606: where a routine's runs may send and what they must record, read-only: the
 * owner changes them in the agent's chat. Shown wherever a routine is turned on or moved.
 */
export function SendRules({ r }: { r: Rules }) {
  return r.sendSections?.length || r.threadSendTargets?.length || r.requireEventOutcomes ? (
    <SendRuleLines r={r} />
  ) : null;
}

/**
 * Where the runs may write, every thread named: the click approves them all. With both lists
 * set both must hold; a thread list alone limits probe reports only (routineSendTarget).
 */
function whereWords(sections: string[], threads: string[]): string | null {
  const list = threads.join(", ");
  if (!sections.length)
    return threads.length
      ? `Probe reports may go only to ${list}. Scheduled results may go to any of your eligible threads.`
      : null;
  const of = sections.join(", ");
  return threads.length
    ? `May write into threads of ${of}, only these: ${list}`
    : `May write into threads of: ${of}`;
}

/** Apart from SendRules, so that only a routine with rules reads BB's section and thread names. */
function SendRuleLines({ r }: { r: Rules }) {
  const known = useSidebarThreads();
  const name = (id: string) => known.sections.find((s) => s.id === id)?.name || id;
  const title = (id: string) => known.threads.find((t) => t.id === id)?.displayTitle || id;
  const sections = r.sendSections ?? [];
  const threads = r.threadSendTargets ?? [];
  const where = whereWords(
    sections.map((s) => name(s.section)),
    threads.map(title),
  );
  const line = "block break-words text-xs text-warning-text";
  return (
    <>
      {where ? <span className={line}>{where}</span> : null}
      {/* A thread list cancels the right to open: a new thread is never on it. */}
      {sections.map((s) =>
        s.mayOpen && !threads.length ? (
          <span key={s.section} className={line}>
            {`May open new threads in: ${name(s.section)}`}
          </span>
        ) : null,
      )}
      {r.requireEventOutcomes ? (
        <span className={line}>Every message of a batch needs a recorded outcome</span>
      ) : null}
    </>
  );
}

/** AGT-445: a routine that opens a visible BB thread per case says so before Turn on. */
export function CaseThreadsLine() {
  return (
    <p className="break-words text-xs text-warning-text">
      Opens a new BB thread for each case it finds
    </p>
  );
}
