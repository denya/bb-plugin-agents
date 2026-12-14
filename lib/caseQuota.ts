import { z } from "zod";
import { creditLimit } from "./credits.ts";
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
export async function resource(rt: Runtime, hostId: string, provider: string) {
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
  if (!res?.accountKey) return null;
  return {
    pluginId,
    resourceId: res.id,
    account: sha256(JSON.stringify([hostId, provider, res.accountKey])),
    key: res.accountKey,
  };
}
export type Resource = NonNullable<Awaited<ReturnType<typeof resource>>>;
export async function readQuota(
  rt: Runtime,
  res: Resource,
  model: string,
  expected: string[],
  after: number,
) {
  for (const refresh of [false, true]) {
    const raw = await rt.sdk.plugins.callRpc({
      pluginId: res.pluginId,
      method: "provider-usage.v1.getResource",
      input: { resourceId: res.resourceId, refresh },
      outputSchema: report,
    });
    if (raw.usage.accountKey && raw.usage.accountKey !== res.key) return null;
    const q = measurement(raw, res.account, res.pluginId, model, Date.now(), expected);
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
    if (cls.kind !== "limit" && !creditLimit(o.errorCategory, o.error, o.lastText)) continue;
    const stamp = rows.find((r) => r.seq === o.seq)?.createdAt;
    const at = typeof stamp === "number" ? stamp : Date.parse(stamp ?? "");
    const observed = Number.isFinite(at) && at <= now ? at : now;
    const until =
      cls.resetsAtMs ?? resetDate(o.error ?? o.lastText ?? "", observed) ?? observed + 300000;
    return { until, observed, scope: cls.scope };
  }
  return null;
}
