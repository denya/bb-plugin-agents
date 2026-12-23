import { z } from "zod";
import { type CaseState, type Journal, keyFor, transaction } from "./caseJournal.ts";

import { sha256 } from "./ids.ts";
import { classifyFailure } from "./limits.ts";
import type { Runtime } from "./runtime.ts";
import { type EventRowLike, reduceTurns } from "./turns.ts";

const resources = z.object({
  resources: z.array(
    z.object({
      id: z.string(),
      providerId: z.string(),
      accountKey: z.string().nullish(),
      scope: z.object({ hostId: z.string().optional(), kind: z.string() }),
    }),
  ),
});
const report = z.object({
  accountKey: z.string().nullish(),
  observedAt: z.number().nullable(),
  usage: z.object({
    status: z.string(),
    accountKey: z.string().nullish(),
    windows: z
      .array(
        z.object({
          id: z.string(),
          model: z.string().nullish(),
          usedPercent: z.number().nullable(),
          resetsAt: z.string().nullish(),
        }),
      )
      .optional(),
  }),
});
export type Reading = z.infer<typeof report>;
export type Quota = {
  account: string;
  source: string;
  observed: number;
  until: number;
  blocked: boolean;
  accountBlocked: boolean;
  windows: string[];
};
export function measurement(
  raw: Reading,
  account: string,
  source: string,
  model: string,
  now: number,
  expected: string[] = [],
): Quota | null {
  const observed = raw.observedAt;
  if (raw.usage.status !== "ok" || !observed || observed > now || now - observed >= 60000)
    return null;
  const windows = raw.usage.windows?.filter(
    (w) => !w.model || model.toLowerCase().includes(w.model.toLowerCase()),
  );
  if (
    !windows?.length ||
    !windows.some((w) => !w.model) ||
    expected.some((id) => !windows.some((w) => w.id === id))
  )
    return null;
  const applicable = windows.filter((w) => w.usedPercent !== null && w.usedPercent >= 100);
  const ends = (applicable.length ? applicable : windows).map((w) => Date.parse(w.resetsAt ?? ""));
  if (
    !applicable.length &&
    (windows.some((w) => w.usedPercent === null || w.usedPercent < 0) ||
      ends.some((t) => !Number.isFinite(t) || t <= now))
  )
    return null;
  return {
    account,
    source,
    observed,
    windows: windows.map((w) => w.id),
    blocked: !!applicable.length,
    accountBlocked: applicable.some((w) => !w.model),
    until: applicable.length
      ? Math.max(...ends.map((t) => (t > now ? t : observed + 300000)))
      : Math.min(observed + 60000, ...ends),
  };
}

const method = "provider-usage.v1.listResources";
export async function lookupResource(rt: Runtime, hostId: string, provider: string) {
  const handlers = await rt.sdk.plugins.experimental_discoverRpc({ method });
  const sources = handlers.filter(
    (h) => h.pluginId === provider || h.pluginId === `provider-${provider}`,
  );
  if (sources.length !== 1) return null;
  const pluginId = sources[0]!.pluginId;
  const result = await rt.sdk.plugins.callRpc({
    pluginId,
    method,
    input: {},
    outputSchema: resources,
  });
  const matches = result.resources.filter(
    (x) => x.scope.kind === "host" && x.scope.hostId === hostId && x.providerId === provider,
  );
  const res = matches.length === 1 ? matches[0] : null;
  if (!res) return null;
  // Host inventory can omit the account until the provider reads usage.
  let key = res.accountKey;
  let seen: Reading | null = null;
  if (!key) {
    const raw = await rt.sdk.plugins.callRpc({
      pluginId,
      method: "provider-usage.v1.getResource",
      input: { resourceId: res.id, refresh: true },
      outputSchema: report,
    });
    key = raw.accountKey ?? raw.usage.accountKey;
    if (key == null && raw.usage.accountKey == null)
      return { pluginId, resourceId: res.id, provider, anonymous: raw };
    if (!key) return null;
    if (raw.usage.accountKey && raw.usage.accountKey !== key) return null;
    seen = raw;
  }
  return {
    pluginId,
    resourceId: res.id,
    provider,
    account: sha256(JSON.stringify([hostId, provider, key])),
    key: key as string | null,
    listed: !!res.accountKey,
    /** The usage read to learn the account, when the inventory did not name it. */
    seen,
    anonymous: false as const,
  };
}
export async function resource(
  rt: Runtime,
  hostId: string,
  provider: string,
  opts: { allowAnonymous?: boolean } = {},
) {
  const res = await lookupResource(rt, hostId, provider);
  if (!res) return null;
  if (res.anonymous) {
    if (!opts.allowAnonymous) return null;
    return {
      pluginId: res.pluginId,
      resourceId: res.resourceId,
      provider: res.provider,
      account: sha256(JSON.stringify([hostId, provider, "anonymous"])),
      key: null as string | null,
      listed: false,
      anonymous: true as const,
    };
  }
  return res;
}

function filterWindows(raw: Reading, provider: string, model: string): Reading {
  if (provider === "antigravity-plus" && /^gemini/i.test(model)) {
    // The adapter puts the group in the window id and leaves model null.
    const windows = raw.usage.windows?.filter((w) => !/^\d+:(Claude\/GPT|Argon)\b/i.test(w.id));
    return { ...raw, usage: { ...raw.usage, windows } };
  }
  return raw;
}

// Anonymous readings can guide a first start, never account reservations or recovery.
export function anonymousAvailability(raw: Reading, provider: string, model: string) {
  const q = measurement(filterWindows(raw, provider, model), "", provider, model, Date.now());
  return !q ? "unknown" : q.blocked ? "limit" : "free";
}

export type Resource = NonNullable<Awaited<ReturnType<typeof resource>>>;
export async function readQuota(
  rt: Runtime,
  res: Resource,
  model: string,
  expected: string[],
  after: number,
  forceRefresh = false,
) {
  for (const refresh of forceRefresh ? [true] : [false, true]) {
    const raw = await rt.sdk.plugins.callRpc({
      pluginId: res.pluginId,
      method: "provider-usage.v1.getResource",
      input: { resourceId: res.resourceId, refresh },
      outputSchema: report,
    });
    if (res.anonymous) {
      if (raw.accountKey || raw.usage.accountKey) return null;
    } else {
      if (raw.accountKey && raw.accountKey !== res.key) return null;
      if (raw.usage.accountKey && raw.usage.accountKey !== res.key) return null;
      if (!res.listed && !raw.accountKey && !raw.usage.accountKey) return null;
    }
    const q = measurement(
      filterWindows(raw, res.provider, model),
      res.account,
      res.pluginId,
      model,
      Date.now(),
      expected,
    );
    if (q && q.observed >= after) return q;
  }
  return null;
}

// A dated provider denial is stronger than a later positive cache read.
// Resolve the provider's local reset using its IANA zone, including DST.
export function resetDate(message: string, at: number) {
  const m =
    /resets ([A-Z][a-z]{2}) (\d{1,2}) at (\d{1,2})(?::(\d{2}))?(am|pm) \(([\w/+-]+)\)/i.exec(
      message,
    );
  if (!m) return null;
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: m[6],
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    for (const year of [new Date(at).getUTCFullYear(), new Date(at).getUTCFullYear() + 1]) {
      const desired =
        Date.parse(`${m[1]} ${m[2]}, ${year} UTC`) +
        (((Number(m[3]) % 12) + (m[5]?.toLowerCase() === "pm" ? 12 : 0)) * 60 + Number(m[4] ?? 0)) *
          60000;
      let time = desired;
      for (let i = 0; i < 2; i++) {
        const v = Object.fromEntries(fmt.formatToParts(time).map((p) => [p.type, Number(p.value)]));
        time += desired - Date.UTC(v.year!, v.month! - 1, v.day!, v.hour!, v.minute!);
      }
      if (time > at && time - at < 40 * 86400000) return time;
    }
  } catch {}
  return null;
}
export function denial(rows: EventRowLike[], now: number) {
  const turns = reduceTurns(rows);
  for (const o of turns.reverse()) {
    if (o.status !== "failed") continue;
    const cls = classifyFailure(o);
    if (cls.kind !== "limit") continue;
    const stamp = rows.find((r) => r.seq === o.seq)?.createdAt;
    const at = typeof stamp === "number" ? stamp : Date.parse(stamp ?? "");
    const observed = Number.isFinite(at) && at <= now ? at : now;
    const until =
      cls.resetsAtMs ?? resetDate(o.error ?? o.lastText ?? "", observed) ?? observed + 300000;
    return { until, observed, scope: cls.scope };
  }
  return null;
}

export async function timed<T>(call: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      call,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
/** Recheck an active journal.book entry against live provider-usage after this TTL. */
export const BOOK_RECHECK_TTL_MS = 60_000;

export async function observe(rt: Runtime, res: Resource, model: string, recheck = false) {
  const root = rt.store.root;
  const k = keyFor(res.account, model);
  const now = Date.now();
  const found = transaction(root, (j) => {
    const q = j.cache[k];
    const accBook = j.book[res.account];
    const modBook = j.book[k];
    const after = Math.max(accBook?.until ?? 0, modBook?.until ?? 0);
    const booked = after > now;
    const bookedObserved = Math.max(
      accBook && accBook.until > now ? accBook.observed : 0,
      modBook && modBook.until > now ? modBook.observed : 0,
    );
    const staleBook =
      (!!accBook && accBook.until > now && now - accBook.observed >= BOOK_RECHECK_TTL_MS) ||
      (!!modBook && modBook.until > now && now - modBook.observed >= BOOK_RECHECK_TTL_MS);
    if (booked && !recheck && !staleBook) return { reset: after };
    const freshAfter = Math.max(booked ? bookedObserved : after, (j.auth?.[res.account] ?? -1) + 1);
    if (!booked && !recheck && q && q.until > now && q.observed >= freshAfter && q.observed <= now)
      return { q };
    if ((j.refresh[res.account] ?? 0) > now) return booked ? { reset: after } : null;
    j.refresh[res.account] = now + 5000;
    return {
      expected: booked ? [] : (q?.windows ?? []),
      after: freshAfter,
      forceRefresh: booked,
      bookedReset: booked ? after : 0,
    };
  });
  if (!found?.expected) return found;
  const key = flightKey(rt, res, model);
  const flight = { shared: false, done: settleRead(rt, res, model, now, found) };
  flights.set(key, flight);
  try {
    return (await flight.done).reading;
  } finally {
    if (flights.get(key) === flight) flights.delete(key);
  }
}

/**
 * AGT-610: the reads under way in this process. `observe` only lists its read here and never
 * waits for another caller's; `observeShared` does.
 */
const flights = new Map<string, { shared: boolean; done: ReturnType<typeof settleRead> }>();
const flightKey = (rt: Runtime, res: Resource, model: string) =>
  JSON.stringify([rt.store.root, res.account, model]);

/**
 * AGT-610: `observe` for a worker start. A start that finds a read of the same account and
 * model under way waits for it and takes its answer (`joined`). A shared answer is never
 * «free» over a booked limit: one that joined gives way to any limit booked when the answer
 * came, the one that made the read to a limit newer than its reading. Nor does it outweigh
 * `seen`, the usage this start read itself to learn the account: a limit there is the answer,
 * and one that cannot be measured stays unknown.
 */
export async function observeShared(
  rt: Runtime,
  res: Resource & { seen?: Reading | null },
  model: string,
) {
  const key = flightKey(rt, res, model);
  const running = flights.get(key);
  if (running) running.shared = true;
  const seen =
    res.seen &&
    measurement(
      filterWindows(res.seen, res.provider, model),
      res.account,
      res.pluginId,
      model,
      Date.now(),
    );
  if (seen?.blocked && bookSeen(rt, seen, model, !!running))
    return { joined: true, shared: true, reading: { reset: seen.until } };
  if (running) {
    const { reading, held } = await running.done;
    if (held) return { joined: true, shared: true, reading: { reset: held } };
    return { joined: true, shared: true, reading: res.seen && !seen ? null : reading };
  }
  const own = observe(rt, res, model, true);
  const flight = flights.get(key);
  const reading = await own;
  if (!flight?.shared) return { joined: false, shared: false, reading };
  const { left } = await flight.done;
  return { joined: false, shared: true, reading: left ? { reset: left } : reading };
}

/**
 * Books the limit a start saw itself, if it cannot make a read of its own now: one of the same
 * account is under way, maybe for another model. False: nothing is booked, the start goes on.
 */
function bookSeen(rt: Runtime, q: Quota, model: string, running: boolean) {
  return transaction(rt.store.root, (j) => {
    if (!running && (j.refresh[q.account] ?? 0) <= Date.now()) return false;
    if (q.observed <= (j.auth?.[q.account] ?? -1)) return false;
    bookLimit(j, q, model);
    return true;
  });
}

function bookLimit(j: Pick<Journal, "book">, q: Quota, model: string) {
  const scope = q.accountBlocked ? q.account : keyFor(q.account, model);
  const prev = j.book[scope];
  j.book[scope] = {
    until: Math.max(prev?.until ?? 0, q.until),
    observed: Math.max(prev?.observed ?? 0, q.observed),
    source: (prev?.until ?? 0) > q.until ? prev!.source : q.source,
  };
}

/**
 * Makes the read and saves it. `held`: the limit booked when the answer came; `left`: the one
 * still booked after a free reading was saved.
 */
async function settleRead(
  rt: Runtime,
  res: Resource,
  model: string,
  now: number,
  found: { expected: string[]; after: number; forceRefresh: boolean; bookedReset: number },
) {
  const root = rt.store.root;
  const k = keyFor(res.account, model);
  const q = await timed(
    readQuota(rt, res, model, found.expected, found.after, found.forceRefresh),
  ).catch(() => null);
  let held = 0;
  let left = 0;
  const reading = transaction(root, (j) => {
    const limit = () => {
      const until = Math.max(j.book[res.account]?.until ?? 0, j.book[k]?.until ?? 0);
      return until > Date.now() ? until : 0;
    };
    held = limit();
    if (j.refresh[res.account] !== now + 5000) return null;
    if (!q || q.observed <= (j.auth?.[res.account] ?? -1)) {
      return found.bookedReset ? { reset: found.bookedReset } : null;
    }
    delete j.refresh[res.account];
    j.cache[k] = q;
    const accEntry = j.book[res.account];
    const modEntry = j.book[k];
    if (!q.accountBlocked && accEntry && accEntry.observed <= q.observed)
      delete j.book[res.account];
    if (!q.blocked && modEntry && modEntry.observed <= q.observed) delete j.book[k];
    if (q.blocked) bookLimit(j, q, model);
    else left = limit();
    return { q };
  });
  return { reading, held, left };
}

export async function caseCandidate(
  rt: Runtime,
  host: string,
  mode: CaseState["mode"],
  providers: Awaited<ReturnType<Runtime["sdk"]["providers"]["list"]>>,
  link: import("./fallback.ts").Link,
) {
  const provider = providers.find((p) => p.id === link.provider && p.available);
  if (!provider?.capabilities.permissionModes?.includes(mode)) return null;
  const cat = await rt.sdk.providers
    .models({ providerId: link.provider, hostId: host, preferCached: true })
    .catch(() => null);
  if (!cat || cat.modelLoadError) return null;
  const choice = cat.models.find((m) =>
    link.model ? m.model === link.model || m.id === link.model : m.isDefault,
  );
  if (!choice) return null;
  const model = choice.model;
  const reasoning = link.reasoning ?? rt.settings.defaultWorkerReasoning;
  if (
    reasoning &&
    choice.supportedReasoningEfforts?.length &&
    !choice.supportedReasoningEfforts.some((x) => x.reasoningEffort === reasoning)
  )
    return null;
  return { model, reasoning };
}
