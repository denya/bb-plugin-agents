import { outwardStep, stepLabel } from "./handover.ts";
import { readOnlyCommand, readOnlyTool } from "./readOnlyCommand.ts";
import { scrub } from "./scrub.ts";
import type { EventRowLike } from "./turns.ts";
import type { Task } from "./types.ts";
import type { Diagnosis } from "./watchdog.ts";

const MINUTE = 60_000;
const DETAIL_GAP = 5 * MINUTE;
const FILE_LIMIT = 200;
const OPEN_LIMIT = 128;

export interface LiveProgress {
  seq: number;
  commands: number;
  steps: number;
  files: Set<string>;
  last: string | null;
  open: Map<string, { label: string; at: number }>;
}

export function updateLiveProgress(
  previous: LiveProgress | undefined,
  rows: readonly EventRowLike[],
  now: number,
): LiveProgress {
  const next: LiveProgress = {
    seq: previous?.seq ?? 0,
    commands: previous?.commands ?? 0,
    steps: previous?.steps ?? 0,
    files: new Set(previous?.files),
    last: previous?.last ?? null,
    open: new Map(previous?.open),
  };
  for (const row of rows) {
    if (row.seq <= next.seq) continue;
    next.seq = row.seq;
    const item = outwardStep(row);
    if (!item?.id) continue;
    if (row.type === "item/completed") next.open.delete(item.id);
    const tool = item.tool ?? item.name;
    if (item.command && readOnlyCommand(item.command)) continue;
    if (tool && readOnlyTool(tool, null)) continue;
    const label = scrub(stepLabel(item));
    if (row.type === "item/started") {
      const t = typeof row.createdAt === "number" ? row.createdAt : Date.parse(row.createdAt ?? "");
      next.open.set(item.id, { label: label.replace(/^ran /, "running "), at: t || now });
      if (next.open.size > OPEN_LIMIT) {
        const first = next.open.keys().next().value;
        if (first) next.open.delete(first);
      }
    } else if (row.type === "item/completed") {
      next.steps += 1;
      if (item.type === "commandExecution") next.commands += 1;
      for (const change of item.changes ?? []) {
        if (change.path && next.files.size < FILE_LIMIT) next.files.add(change.path);
      }
      next.last = label;
    }
  }
  return next;
}

export type LiveStatus = {
  phase: "working" | "running" | "quiet" | "checking" | "retrying";
  label: string | null;
  sig: string;
  detail: string | null;
  shownAt: number;
};

export function liveStatus(
  task: Pick<Task, "computer" | "startedAt" | "progress" | "recovery" | "recoveryNote">,
  progress: LiveProgress,
  newestAt: number | null,
  diagnosis: Diagnosis,
  now: number,
  previous?: LiveStatus,
): LiveStatus {
  const started = Date.parse(task.startedAt ?? "");
  const sig = `${progress.steps}:${progress.files.size}:${task.progress?.lastAt ?? ""}:${task.recoveryNote ?? ""}`;
  let detail = previous?.detail ?? null;
  let shownAt = previous?.shownAt ?? 0;
  let shownSig = previous?.sig ?? "";
  if (now - started >= DETAIL_GAP && shownSig !== sig && now - shownAt >= DETAIL_GAP) {
    const n = progress.files.size;
    const commands = progress.commands;
    const last = task.recoveryNote ? scrub(task.recoveryNote) : progress.last;
    if (n || commands || last) {
      detail = [
        n ? `${n}${n === FILE_LIMIT ? "+" : ""} file${n === 1 ? "" : "s"}` : "",
        commands ? `${commands} command${commands === 1 ? "" : "s"}` : "",
      ]
        .filter(Boolean)
        .join(", ");
      if (last) detail = [detail, last].filter(Boolean).join(" · ");
      shownAt = now;
    }
    shownSig = sig;
  }
  const time = (since: number) => `${Math.max(1, Math.floor((now - since) / MINUTE))} min`;
  const step = [...progress.open.values()].at(-1);
  const base = { detail, shownAt, sig: shownSig };
  if (diagnosis?.w === "W2" || task.recovery?.cause === "error")
    return { ...base, phase: "retrying", label: "provider error · retrying" };
  if (diagnosis?.w === "W3" || task.recovery?.cause === "idle")
    return { ...base, phase: "checking", label: "checking: stopped without a result" };
  if (step) return { ...base, phase: "running", label: `${step.label} · ${time(step.at)}` };
  const last = newestAt ?? started;
  if (now - last >= (task.computer ? 30 : 15) * MINUTE)
    return { ...base, phase: "quiet", label: `quiet ${time(last)}` };
  return { ...base, phase: "working", label: null };
}

export function deskStatusLabel(input: {
  name: string;
  working: boolean;
  age: number | null;
  first: boolean;
  justSent: boolean;
}): string | null {
  const { name, working, age, first, justSent } = input;
  if (working) return `${name} is writing…`;
  if (!justSent && (age === null || age >= 2 * MINUTE)) return null;
  if (!first) return `${name} is on it…`;
  return age !== null && age >= MINUTE
    ? `${name} is still starting · 1 min`
    : `${name} is starting — the first answer can take a minute`;
}
