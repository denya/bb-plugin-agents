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

const loading = new WeakMap<Runtime, Promise<PushState>>();

/** Read once per runtime; concurrent first callers share the same read. */
export function loadPushState(rt: Runtime): Promise<PushState> {
  let p = loading.get(rt);
  if (!p) {
    p = (async () => {
      const s = pushState(rt);
      const raw = (await rt.store.readPushState().catch(() => null)) as {
        threads?: Record<string, Changed>;
        keys?: string[];
      } | null;
      if (raw?.threads)
        for (const [id, c] of Object.entries(raw.threads))
          if (LEVELS.includes(c?.prev) && LEVELS.includes(c?.set)) s.threads[id] = c;
      if (Array.isArray(raw?.keys))
        s.keys = new PushKeys(raw.keys.filter((k) => typeof k === "string"));
      s.loaded = true;
      return s;
    })();
    loading.set(rt, p);
  }
  return p;
}

export async function savePushState(rt: Runtime): Promise<void> {
  const s = pushState(rt);
  await rt.store
    .savePushState({ threads: s.threads, keys: s.keys.list() })
    .catch((err) => rt.bb.log.info(`push state not saved: ${errMessage(err)}`));
}

// BB 0.51: `{ threads: { [threadId]: { own, ancestorCap } } }`; a thread
// without its own level is missing from the map ("inherit").
const listed = z
  .object({ threads: z.record(z.string(), z.object({ own: z.string() }).passthrough()) })
  .passthrough();

/** Each thread's own level (missing: inherit), up to 200 per call. */
async function readOwn(rt: Runtime, threadIds: readonly string[]): Promise<Map<string, PushLevel>> {
  const out = new Map<string, PushLevel>();
  for (let i = 0; i < threadIds.length; i += 200) {
    const ids = threadIds.slice(i, i + 200);
    const res = await rt.sdk.plugins.callRpc({
      pluginId: "push-notifications",
      method: "threadNotifications.list",
      input: { threadIds: ids },
      outputSchema: listed,
    });
    for (const id of ids) {
      const own = res.threads[id]?.own as PushLevel | undefined;
      out.set(id, own && LEVELS.includes(own) ? own : "inherit");
    }
  }
  return out;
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
    const prev = had ? had.prev : ((await readOwn(rt, [threadId])).get(threadId) ?? "inherit");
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

/**
 * At start: every known thread of the plugin gets its level (backfill). The
 * real level is read, so a thread an interrupted restore gave back is set again.
 */
export async function backfillLevels(rt: Runtime): Promise<number> {
  const s = await loadPushState(rt);
  const all = pluginThreads(rt);
  let own: Map<string, PushLevel>;
  try {
    own = await readOwn(
      rt,
      all.map((t) => t.threadId),
    );
  } catch (err) {
    s.error = errMessage(err);
    rt.bb.log.warn(`push levels not read: ${s.error}`);
    return 0;
  }
  let n = 0;
  for (const { threadId, role } of all) {
    if (rt.disposed) break;
    const want = levelFor(role);
    const now = own.get(threadId) ?? "inherit";
    if (now === want) {
      if (!s.threads[threadId]) s.threads[threadId] = { prev: now, set: want };
      n++;
      continue;
    }
    try {
      await setLevel(rt, threadId, want);
      // The level before the plugin: kept from the first change, else what BB had.
      s.threads[threadId] = { prev: s.threads[threadId]?.prev ?? now, set: want };
      s.error = null;
      n++;
    } catch (err) {
      s.error = errMessage(err);
      rt.bb.log.warn(`push level of ${threadId} not set: ${s.error}`);
      break;
    }
  }
  await savePushState(rt);
  return n;
}

/** At unload: every thread gets back the level it had before the plugin (20 at a time). */
export async function restoreLevels(rt: Runtime): Promise<number> {
  const s = await loadPushState(rt);
  let n = 0;
  const all = Object.entries(s.threads);
  for (let i = 0; i < all.length; i += 20) {
    await Promise.all(
      all.slice(i, i + 20).map(async ([threadId, c]) => {
        try {
          await setLevel(rt, threadId, c.prev);
          delete s.threads[threadId];
          n++;
        } catch (err) {
          rt.bb.log.info(`push level of ${threadId} not restored: ${errMessage(err)}`);
          if (/not.?found|unknown thread|deleted/i.test(errMessage(err)))
            delete s.threads[threadId];
        }
      }),
    );
    // What is restored is written at once: a cut-off unload leaves the rest recorded.
    await savePushState(rt);
  }
  return n;
}
