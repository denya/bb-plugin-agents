import { z } from "zod";

export const PROBE_QUEUE_LIMIT = 500;
export const PROBE_GAP_MS = 60_000;
export const PROBE_QUIET_MS = 30_000;

export const queuedMessage = z.object({
  k: z.string(),
  key: z.string(),
  id: z.string(),
  v: z.number().int().nonnegative(),
  editOf: z.string().optional(),
  at: z.number().optional(),
  enq: z.number(),
  own: z.literal(true).optional(),
  live: z.literal(true).optional(),
  b: z.string().optional(),
  // Stored on the subscription's original reference. Never a decision or a receipt.
  deferred: z
    .object({
      mailbox: z.string(),
      reason: z.literal("notFound"),
      attempts: z.number().int().positive(),
      due: z.number(),
    })
    .optional(),
});

export type QueuedMessage = z.infer<typeof queuedMessage>;
export type ProbeMessage = Omit<QueuedMessage, "k" | "enq" | "b" | "v"> & {
  v?: number;
  mark?: string;
};

export function queueKey(m: ProbeMessage): string {
  return `${m.key}#${m.id}@${m.v ?? 0}`;
}

/** Send one version per message. The queue retains each version until the batch settles. */
export function latestVersions<T extends ProbeMessage>(items: readonly T[]): T[] {
  const versions = new Map<string, T>();
  for (const item of items) {
    const key = `${item.key}#${item.id}`;
    if ((versions.get(key)?.v ?? 0) <= (item.v ?? 0)) versions.set(key, item);
  }
  return [...versions.values()];
}

export function nextRunAt(
  items: readonly Pick<QueuedMessage, "enq">[],
  lastDispatch: number,
  capFreeAt: number,
  poke = false,
): number {
  return poke
    ? capFreeAt
    : Math.max(
        Math.max(0, ...items.map((item) => item.enq)) + PROBE_QUIET_MS,
        lastDispatch + PROBE_GAP_MS,
        capFreeAt,
      );
}

export function capFreeAt(
  charges: readonly number[],
  now: number,
  perHour: number,
  perDay: number,
  slots = 1,
): number {
  const hour = 3_600_000;
  const day = hour * 24;
  const when = (interval: number, limit: number) => {
    const live = charges.filter((at) => at > now - interval).sort((a, b) => a - b);
    const index = live.length - limit + slots - 1;
    return index >= 0 ? (live[index] ?? now) + interval : 0;
  };
  return Math.max(when(hour, perHour), when(day, perDay));
}

export function decisionApi(backend: string | undefined) {
  if (backend === "openai-decisions") return "OpenAI Decisions";
  if (backend === "jev") return "Jev (TypeSafe)";
  if (backend === "bb-thread") return "BB thread";
  return backend || "API not recorded";
}
