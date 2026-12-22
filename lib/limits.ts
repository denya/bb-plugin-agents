// Why a worker's turn failed (B-147): a model or account limit, a transient
// provider error, or something else. And the limit book: which provider or
// provider/model is at its limit until when (<agentsRoot>/limits.json).

import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { authFailure, creditLimit } from "./credits.ts";

const LIMIT =
  /\b(usage|rate)[ -]?limits?\b|\bhit your [^.\n]{0,40}\blimit\b|\bquota\b|\bresource[_ ]exhausted\b/i;

// Overload and 429 are the provider's short waits (provider-retry retries them),
// not a quota: the work stays on its model.
const TRANSIENT =
  /\boverloaded\b|\btoo many requests\b|\b429\b|\b50[0234]\b|stream[- ]disconnected|exited unexpectedly|daemon disconnected|\btimed? ?out\b|\bECONNRESET\b|\bunavailable\b|Please retry/i;

const TRANSIENT_CATEGORIES = new Set([
  "overloaded",
  "stream-disconnected",
  "unavailable",
  "network",
  "timeout",
  "server-error",
  "thread-error",
]);

/** Limit words that name a window of the whole account, not a model. */
const ACCOUNT_WINDOWS =
  /^(weekly|daily|monthly|hourly|session|usage|rate|5[- ]hour|five[- ]hour|weekly included overage|opus weekly|current session)$/i;

/** True when a failed turn's error text says the model ran into a limit. */
export function isLimitError(text: string | null | undefined): boolean {
  return typeof text === "string" && (creditLimit(null, text) || LIMIT.test(text));
}

export interface FailureFacts {
  error: string | null | undefined;
  errorCategory?: string | null;
  blocked?: { resetsAtMs: number | null } | null;
  /** The turn's last agent message (claude-code writes the limit text there too). */
  lastText?: string | null;
}

export interface FailureClass {
  kind: "auth" | "limit" | "transient" | "other";
  /** model: only this model is at its limit (a Fable limit); account: the provider is. */
  scope: "model" | "account";
  resetsAtMs: number | null;
}

/** The model a limit text names: «You've hit your Fable limit» → "Fable"; null for a window. */
export function limitModelName(text: string | null | undefined): string | null {
  if (!text) return null;
  const m = /\bhit your ([^.·\n]{1,30}?) limit\b/i.exec(text);
  const name = m?.[1]?.trim();
  if (!name || ACCOUNT_WINDOWS.test(name)) return null;
  return name;
}

/**
 * First match wins: BB's errorInfo category «rate-limit» › a `blocked` rate
 * report › the text. The scope is the model when the text names one (a Fable
 * limit comes with a blocked overage window while Opus still runs), else the
 * account. Never throws.
 */
export function classifyFailure(f: FailureFacts): FailureClass {
  const cat = (f.errorCategory ?? "").toLowerCase();
  // The worker's own last message counts only when the failure has no error
  // and no category, and only as the provider's «hit your … limit» line: a
  // worker that wrote «quota» about its work is no limit.
  const fromText =
    !f.error && !cat && f.lastText && /\bhit your [^.\n]{0,40}\blimit\b/i.test(f.lastText)
      ? f.lastText
      : "";
  const text = f.error ?? fromText;
  const resetsAtMs = f.blocked?.resetsAtMs ?? null;
  if (authFailure(cat, f.error)) return { kind: "auth", scope: "account", resetsAtMs: null };
  if (creditLimit(cat, f.error, f.lastText)) return { kind: "limit", scope: "account", resetsAtMs };
  const scope = limitModelName(text) ? "model" : "account";
  if (cat === "rate-limit" && !/\boverloaded\b/i.test(text))
    return { kind: "limit", scope, resetsAtMs };
  if (f.blocked) return { kind: "limit", scope, resetsAtMs };
  if (LIMIT.test(text)) return { kind: "limit", scope, resetsAtMs };
  if (TRANSIENT_CATEGORIES.has(cat) || TRANSIENT.test(text))
    return { kind: "transient", scope: "account", resetsAtMs: null };
  return { kind: "other", scope: "account", resetsAtMs: null };
}

/** At most this many limit wakes per agent per hour, so a retry cannot loop. */
export const LIMIT_WAKES_PER_HOUR = 3;

export class LimitWakes {
  private readonly bySlug = new Map<string, number[]>();

  /** Records a wake and says whether it is allowed. */
  take(slug: string, now = Date.now()): boolean {
    const recent = (this.bySlug.get(slug) ?? []).filter((t) => now - t < 3_600_000);
    if (recent.length >= LIMIT_WAKES_PER_HOUR) {
      this.bySlug.set(slug, recent);
      return false;
    }
    recent.push(now);
    this.bySlug.set(slug, recent);
    return true;
  }
}

// ----- the limit book ---------------------------------------------------

/** "provider" or "provider/model" → epoch ms until which it is at its limit. */
export type LimitBook = Record<string, number>;

/** An unknown reset counts as one hour. */
export const UNKNOWN_RESET_MS = 3_600_000;

export function bookLimit(
  book: LimitBook,
  provider: string,
  model: string | null,
  resetsAtMs: number | null,
  now = Date.now(),
): void {
  const until = resetsAtMs && resetsAtMs > now ? resetsAtMs : now + UNKNOWN_RESET_MS;
  const key = model ? `${provider}/${model}` : provider;
  book[key] = Math.max(book[key] ?? 0, until);
}

/** True when the provider, or this model of it, is booked as at its limit now. */
export function isBooked(
  book: LimitBook,
  provider: string,
  model: string | null,
  now = Date.now(),
): boolean {
  if ((book[provider] ?? 0) > now) return true;
  return !!model && (book[`${provider}/${model}`] ?? 0) > now;
}

/** Removes active limit bookings for a provider or provider/model. Returns true if changed. */
export function clearLimit(
  book: LimitBook,
  provider: string,
  model: string | null,
  opts: { clearAccount?: boolean } = {},
): boolean {
  let changed = false;
  if (opts.clearAccount && provider in book) {
    delete book[provider];
    changed = true;
  }
  if (model) {
    const key = `${provider}/${model}`;
    if (key in book) {
      delete book[key];
      changed = true;
    }
  } else if (provider in book) {
    delete book[provider];
    changed = true;
  }
  return changed;
}

/** Drops expired rows. */
export function pruneBook(book: LimitBook, now = Date.now()): LimitBook {
  const out: LimitBook = {};
  for (const [k, v] of Object.entries(book)) if (v > now) out[k] = v;
  return out;
}

export async function readLimitBook(root: string): Promise<LimitBook> {
  try {
    const raw = JSON.parse(await readFile(join(root, "limits.json"), "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return {};
    const out: LimitBook = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>))
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    return out;
  } catch {
    return {};
  }
}

export async function writeLimitBook(root: string, book: LimitBook): Promise<void> {
  const path = join(root, "limits.json");
  const tmp = `${path}.tmp`;
  await writeFile(tmp, `${JSON.stringify(pruneBook(book), null, 2)}\n`);
  await rename(tmp, path);
}
