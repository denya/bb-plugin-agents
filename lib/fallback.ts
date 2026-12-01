// The fallback chain (B-147): when work stops on a model's limit, it goes on
// on the next model of a chain row from the plugin settings. Pure; the runtime
// resolves the chosen link against BB's catalog and runs it.

import type { Task } from "./types.ts";

export interface Link {
  provider: string;
  /** null: the provider's default model. */
  model: string | null;
  reasoning: string | null;
}

/** The setting's rows: "row; row; …" (B-169), each parsed by parseChain; empty rows dropped. */
export function parseRows(...settings: Array<string | null | undefined>): Link[][] {
  return settings
    .flatMap((s) => (s ?? "").split(";"))
    .map((row) => parseChain(row))
    .filter((r) => r.length > 0);
}

/** "provider/model:reasoning, provider, …" → links; malformed parts are dropped. */
export function parseChain(row: string | null | undefined): Link[] {
  const out: Link[] = [];
  for (const raw of (row ?? "").split(/[,\n→>]+/)) {
    const part = raw.trim();
    if (!part) continue;
    const m = /^([a-z0-9][\w.-]*)(?:\/([^:\s]+))?(?::([\w-]+))?$/i.exec(part);
    if (!m?.[1]) continue;
    out.push({ provider: m[1], model: m[2] ?? null, reasoning: m[3] ?? null });
  }
  return out;
}

export const linkKey = (l: { provider: string; model: string | null }) =>
  l.model ? `${l.provider}/${l.model}` : `${l.provider}/*`;

const matches = (l: Link, provider: string, model: string) =>
  l.provider === provider && (l.model === null || l.model === model);

/**
 * The links to try after the model the work ran on, in order. The first row
 * that holds that model wins (the default row is searched first, so Opus
 * falls to Codex and not back to Fable); its later links come first, then its
 * earlier ones. A model no row holds takes the default row from the top.
 */
export function chainAfter(rows: readonly Link[][], provider: string, model: string): Link[] {
  for (const row of rows) {
    const at = row.findIndex((l) => matches(l, provider, model));
    if (at >= 0) return [...row.slice(at + 1), ...row.slice(0, at)];
  }
  return [...(rows[0] ?? [])];
}

export interface NextInput {
  task: Pick<Task, "provider" | "model" | "kind"> & {
    attempts?: Task["attempts"];
    avoid?: Task["avoid"];
    strictModel?: Task["strictModel"];
  };
  rows: readonly Link[][];
  scope: "model" | "account";
  isBooked: (provider: string, model: string | null) => boolean;
}

export interface NextChoice {
  link: Link | null;
  /** Why each skipped link was skipped, for the log. */
  skipped: string[];
  /** No fallback at all for this work (an image task). */
  never?: string;
}

/**
 * The next link: not already tried for this work, not booked as at its limit,
 * not the same provider when the whole account is at its limit.
 */
export function nextLink(input: NextInput): NextChoice {
  const { task, rows, scope } = input;
  if (task.kind === "image")
    return { link: null, skipped: [], never: "image work never changes model" };
  if (task.strictModel)
    return { link: null, skipped: [], never: "this work keeps its model (strictModel)" };
  const avoid = task.avoid ?? [];
  const tried = new Set<string>([`${task.provider}/${task.model}`]);
  for (const a of task.attempts ?? []) tried.add(`${a.provider}/${a.model}`);
  const skipped: string[] = [];
  for (const l of chainAfter(rows, task.provider, task.model)) {
    const key = linkKey(l);
    // A provider-only link counts as tried once any model of that provider ran the work.
    if (l.model ? tried.has(key) : [...tried].some((t) => t.startsWith(`${l.provider}/`))) {
      skipped.push(`${key}: already tried`);
      continue;
    }
    if (avoid.some((a) => (a.includes("/") ? a === key : a === l.provider))) {
      skipped.push(`${key}: avoided for this work`);
      continue;
    }
    if (scope === "account" && l.provider === task.provider) {
      skipped.push(`${key}: same provider, its account is at its limit`);
      continue;
    }
    if (input.isBooked(l.provider, l.model)) {
      skipped.push(`${key}: at its limit`);
      continue;
    }
    return { link: l, skipped };
  }
  return { link: null, skipped };
}
