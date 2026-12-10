/**
 * AGT-406 (SPEC v1 A, v1.1): BB's own push plugin pushes on every finished turn
 * of a visible thread with no parent (level "all"), which is how agent-to-agent
 * results reached the phone with "VERDICT: info" as their text. Agents sends
 * its pushes itself (Runtime.notify), so BB stays quiet on the plugin's threads:
 * a desk thread keeps BB's questions, approvals and errors ("input-only"), a
 * worker or any other agent thread gets nothing ("muted"). The level a thread
 * had before is kept and put back when the plugin unloads.
 */
import { z } from "zod";
import { PushKeys } from "./push.ts";
import type { Runtime } from "./runtime.ts";

export type PushLevel = "inherit" | "all" | "input-only" | "muted";

type Changed = { prev: PushLevel; set: PushLevel };

export type PushState = {
  threads: Record<string, Changed>;
  keys: PushKeys;
  /** The last refusal of the level RPC (doctor shows it). */
  error: string | null;
  loaded: boolean;
};

const errMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

const LEVELS = ["inherit", "all", "input-only", "muted"] as const;

const stateOf = new WeakMap<Runtime, PushState>();

export function pushState(rt: Runtime): PushState {
  let s = stateOf.get(rt);
  if (!s) {
    s = { threads: {}, keys: new PushKeys(), error: null, loaded: false };
    stateOf.set(rt, s);
  }
  return s;
}

export async function loadPushState(rt: Runtime): Promise<PushState> {
  const s = pushState(rt);
  if (s.loaded) return s;
  s.loaded = true;
  const raw = (await rt.store.readPushState().catch(() => null)) as {
    threads?: Record<string, Changed>;
    keys?: string[];
  } | null;
  if (raw?.threads)
    for (const [id, c] of Object.entries(raw.threads))
      if (LEVELS.includes(c?.prev) && LEVELS.includes(c?.set)) s.threads[id] = c;
  if (Array.isArray(raw?.keys))
    s.keys = new PushKeys(raw.keys.filter((k) => typeof k === "string"));
  return s;
}

export async function savePushState(rt: Runtime): Promise<void> {
  const s = pushState(rt);
  await rt.store
    .savePushState({ threads: s.threads, keys: s.keys.list() })
    .catch((err) => rt.bb.log.info(`push state not saved: ${errMessage(err)}`));
}

const ownLevel = z
  .object({
    threads: z.array(z.object({ threadId: z.string(), own: z.string().optional() }).passthrough()),
  })
  .passthrough();

async function readOwn(rt: Runtime, threadId: string): Promise<PushLevel> {
  const out = await rt.sdk.plugins.callRpc({
    pluginId: "push-notifications",
    method: "threadNotifications.list",
    input: { threadIds: [threadId] },
    outputSchema: z.unknown(),
  });
  const parsed = ownLevel.safeParse(out);
  const row = parsed.success ? parsed.data.threads.find((t) => t.threadId === threadId) : null;
  const own = (row?.own ?? (out as { own?: string } | null)?.own) as PushLevel | undefined;
  return own && LEVELS.includes(own) ? own : "inherit";
}

async function setLevel(rt: Runtime, threadId: string, level: PushLevel): Promise<void> {
  await rt.sdk.plugins.callRpc({
    pluginId: "push-notifications",
    method: "threadNotifications.set",
    input: { threadId, level },
    outputSchema: z.unknown(),
  });
}

/** The level of a thread of `role`: the desk keeps BB's questions, the rest is muted. */
export function levelFor(role: string): PushLevel {
  return role === "front-desk" ? "input-only" : "muted";
}

/**
 * Sets the plugin's level on a thread once. The level it had before is read
 * only when the plugin has not changed it yet, so a restart never records its
 * own "muted" as the user's.
 */
export async function quietThread(rt: Runtime, threadId: string, role: string): Promise<boolean> {
  if (rt.disposed) return false;
  const s = await loadPushState(rt);
  const want = levelFor(role);
  const had = s.threads[threadId];
  if (had?.set === want) return true;
  try {
    const prev = had ? had.prev : await readOwn(rt, threadId);
    await setLevel(rt, threadId, want);
    s.threads[threadId] = { prev, set: want };
    s.error = null;
    await savePushState(rt);
    return true;
  } catch (err) {
    s.error = errMessage(err);
    rt.bb.log.warn(`push level of ${threadId} not set: ${s.error}`);
    return false;
  }
}

/** Every thread the plugin runs, with its role (desks and task threads). */
export function pluginThreads(rt: Runtime): Array<{ threadId: string; role: string }> {
  const out: Array<{ threadId: string; role: string }> = [];
  for (const slug of rt.store.slugs()) {
    const rec = rt.store.get(slug);
    if (!rec) continue;
    if (rec.agent.frontDesk.threadId)
      out.push({ threadId: rec.agent.frontDesk.threadId, role: "front-desk" });
    for (const t of rec.tasks.tasks)
      if (t.threadId) out.push({ threadId: t.threadId, role: "worker" });
  }
  return out;
}

/** At start: every known thread of the plugin gets its level (backfill). */
export async function backfillLevels(rt: Runtime): Promise<number> {
  let n = 0;
  for (const { threadId, role } of pluginThreads(rt)) {
    if (rt.disposed) break;
    if (await quietThread(rt, threadId, role)) n++;
    else if (pushState(rt).error) break;
  }
  return n;
}

/** At unload: every thread gets back the level it had before the plugin. */
export async function restoreLevels(rt: Runtime): Promise<number> {
  const s = await loadPushState(rt);
  let n = 0;
  for (const [threadId, c] of Object.entries(s.threads)) {
    try {
      await setLevel(rt, threadId, c.prev);
      delete s.threads[threadId];
      n++;
    } catch (err) {
      rt.bb.log.info(`push level of ${threadId} not restored: ${errMessage(err)}`);
      if (/not.?found|unknown thread|deleted/i.test(errMessage(err))) delete s.threads[threadId];
    }
  }
  await savePushState(rt);
  return n;
}
