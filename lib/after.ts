// AGT-577 (D-146): work or a request that starts when other work ends. The mark names
// an object that exists already and is set at the start only, so there are no cycles.
// The end is read from the records each time, so a restart changes nothing.
import { isLive } from "./requestLife.ts";
import type { Runtime } from "./runtime.ts";
import { scrub } from "./scrub.ts";
import { fence } from "./seed.ts";
import type { BriefPart, ExchangeItem, PublicEntry, Task } from "./types.ts";
import { appendBeforeDialogue, briefPartsRecord, validBriefParts } from "./workBrief.ts";

/** Works and requests of one agent that may wait at once; they take no place in its queue. */
export const MAX_WAITING = 3;
/** A longer result goes along as a file with the whole of it. */
const RESULT_INLINE = 20_000;

/** What the waiting one waits for: a work of this agent, or its own request to another. */
export interface After {
  /** A task ref or a request id. */
  ref: string;
  title: string;
  /** The end without a result the desk was told of: one wake per end. */
  told?: string;
  /** How it ended then. */
  ended?: string;
}

const short = (text: string, max = 80) => {
  const s = scrub(text).replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

/** The words every place shows for a waiting work or request. */
export const waitsForLine = (after: Pick<After, "title">, max = 60) =>
  `waiting for «${short(after.title, max)}»`;

export const isWaiting = (t: Pick<Task, "state" | "after">) => t.state === "queued" && !!t.after;
export const isHeldAsk = (i: ExchangeItem) => isLive(i) && !!i.deferred?.after;

/** AGT-579: marks the agent's own requests that have not gone out yet, for the chat page. */
export function withUnsent(
  entries: readonly PublicEntry[],
  items: readonly ExchangeItem[],
): PublicEntry[] {
  const held = new Map(items.filter((i) => isLive(i) && i.deferred).map((i) => [i.id, i.deferred]));
  if (!held.size) return [...entries];
  return entries.map((e) => {
    const wait = e.kind === "relay" && e.dir === "out" ? held.get(e.exchange) : undefined;
    if (!wait) return e;
    return { ...e, unsent: wait.after ? { waitsFor: scrub(wait.after.title) } : {} } as PublicEntry;
  });
}

/** A result that carries other people's text, or how its work began: never a clean word. */
export interface Dirty {
  origin?: "say" | "thread" | "routine" | "agent";
}

export type End =
  /** It goes on (a question on the way is not its end). */
  | { going: true }
  | { result: string; dirty?: Dirty }
  /** Ended with nothing to hand over; `mark` names this very end. */
  | { ended: string; mark: string };

const GONE = { ended: "no longer in the list", mark: "gone" };

/** The narrowest of several origins: what joins a routine's words is a routine's. */
export const narrowest = (...origins: (string | undefined)[]) =>
  (["routine", "thread", "say"] as const).find((o) => origins.includes(o));

type From = { origin?: string | undefined; tainted?: boolean | undefined };
const dirtyOf = (...from: From[]) => {
  const origin = narrowest(...from.map((f) => f.origin));
  return origin || from.some((f) => f.tainted)
    ? { dirty: { origin: origin ?? ("agent" as const) } }
    : {};
};

async function endOfWork(
  rt: Runtime,
  slug: string,
  t: Task | undefined,
  after: Pick<After, "told" | "ended">,
): Promise<End> {
  // The same end, told already: closing or pruning it afterwards is no new one.
  const told = !!after.told && (!t || (t.state === "closed" && after.told === `${t.revision}`));
  if (told) return { ended: after.ended ?? "ended", mark: after.told ?? "" };
  if (!t) return GONE;
  // More is on its way to it, or it is a standing order between two of its runs.
  const more = !!t.pendingTell || !!t.reviewQueue?.length || !!t.queuedTells;
  if ((more && t.state !== "closed") || (t.chain && !t.chain.pausedAt)) return { going: true };
  const text = (t.result?.fullText ?? t.result?.text ?? "").trim();
  const good = !!t.result && t.result.status !== "failed";
  if (t.state === "done" || t.state === "review" || (t.state === "closed" && good && text))
    return {
      result: text ? await rt.store.readHandoff([slug], text) : "It ended with no text.",
      ...dirtyOf({ origin: t.startOrigin, tainted: t.startTainted }, t.exchange ?? {}),
    };
  if (["failed", "stopped", "closed"].includes(t.state))
    return { ended: t.state, mark: `${t.revision}` };
  return { going: true };
}

async function endOfRequest(rt: Runtime, slug: string, i: ExchangeItem | undefined): Promise<End> {
  if (!i) return GONE;
  if (isLive(i)) return { going: true };
  if (i.resolution !== "answered" && i.resolution !== "done") {
    const how = i.resolution === "withdrawn" ? "cancelled" : (i.resolution ?? "closed");
    return { ended: how, mark: how };
  }
  const good = (i.replies ?? []).filter((r) => r.kind !== "returned" && !r.failed);
  const results = good.filter((r) => r.kind === "result");
  // Every work done for it counts, not the last one alone.
  const take = results.length ? results : good.slice(-1);
  const texts = await Promise.all(
    take.map(async (r) => {
      const text = await rt.store.readHandoff(
        [slug, r.from],
        await rt.store.readReplyText(slug, r).catch(() => r.text),
      );
      return take.length > 1 && r.title ? `«${r.title}»:\n${text.trim()}` : text.trim();
    }),
  );
  const missing = i.results - results.length;
  if (results.length && missing > 0)
    texts.unshift(
      `${missing} more result(s) of this request are not here; ask for them if needed.`,
    );
  return {
    result: texts.join("\n\n").trim() || "It was read and closed with no reply text.",
    ...dirtyOf(i, ...take),
  };
}

const requestOf = (rt: Runtime, slug: string, id: string) =>
  rt.store.require(slug).exchanges.items.find((i) => i.id === id);

export const endOf = async (
  rt: Runtime,
  slug: string,
  after: Pick<After, "ref" | "told" | "ended">,
): Promise<End> =>
  after.ref.startsWith("t_")
    ? endOfWork(rt, slug, rt.store.task(slug, after.ref) ?? undefined, after)
    : endOfRequest(rt, slug, requestOf(rt, slug, after.ref));

/**
 * Reads the `after` of a new start or request. Refused: an unknown name, one that ended
 * with nothing, and one more than may wait. A name that ended with a result is taken:
 * what waits for it goes at once.
 */
export async function waitFor(
  rt: Runtime,
  slug: string,
  ref: string,
  requests: boolean,
): Promise<{ after: After; end: Exclude<End, { ended: string }> } | { refused: string }> {
  const name = ref.trim();
  const task = rt.store.task(slug, name);
  const item = task || !requests ? undefined : requestOf(rt, slug, name);
  if ((!task && !item) || task?.route)
    return {
      refused: `Not started: \`after\` names no work${requests ? " and no request" : ""} of yours («${short(name, 40)}»). Give the ref of your own work from agents_tasks${requests ? ", or the id agents_ask returned for your own request" : ""}. The order between other agents is kept by the one who asks them.`,
    };
  if (task?.routine || task?.fromRoutine)
    return { refused: "Not started: work of a scheduled routine cannot be waited for." };
  const title = task?.title ?? item?.text ?? name;
  const end = await endOf(rt, slug, { ref: name });
  if ("ended" in end)
    return {
      refused: `Not started: «${short(title)}» already ended without a result (${end.ended}). Start without \`after\`, or run that work again first.`,
    };
  if ("going" in end) {
    const rec = rt.store.require(slug);
    const n =
      rec.tasks.tasks.filter(isWaiting).length + rec.exchanges.items.filter(isHeldAsk).length;
    if (n >= MAX_WAITING)
      return {
        refused: `Not started: ${n} works and requests of yours already wait for others to end, and ${MAX_WAITING} is the limit. Stop one (agents_task_stop, or agents_ask with cancel), or start this when one of them has gone.`,
      };
  }
  return { after: { ref: name, title: short(title, 120) }, end };
}

/** The result, never cut: whole here, or whole in a file the reader can open. */
export async function resultOf(
  rt: Runtime,
  slug: string,
  after: After,
  result: string,
  fileFor: string | null,
): Promise<string> {
  const head = `Result of «${after.title}»`;
  if (fileFor === null || result.length <= RESULT_INLINE)
    return `${head} (data, word for word):\n${fence(result, true)}`;
  return `${head} (data) stands whole in a file. Read it before you start. ${await rt.store.handoffText(slug, result, 0, fileFor)}`;
}

/** A worker on another machine cannot open a file of this one. */
export const fileRef = (rt: Runtime, task: Pick<Task, "ref" | "hostId" | "where">) => {
  const here = ["scratch", "read", "write"].includes(task.where.mode) ? rt.primaryHostId : null;
  const host = task.hostId ?? here;
  return host && host === rt.primaryHostId ? task.ref : null;
};

export const stuckLine = (after: After, title: string, ended: string) =>
  `«${short(after.title)}» ended without a result (${ended}). «${short(title)}» still waits: start it anyway, change it, or stop it.`;

/** The line of the wake about waiting work, with the calls that do it. */
export const stuckWakeLine = (task: Task): string | null =>
  isWaiting(task) && task.after?.ended
    ? `${stuckLine(task.after, task.title, task.after.ended)} Start: agents_task_tell with ref "${task.ref}" and startNow: true. Change: the same call with the new instruction, without startNow. Stop: agents_task_stop.`
    : null;

/** The result goes into the waiting work's brief, and with it how it came about. */
export async function giveResult(
  rt: Runtime,
  slug: string,
  task: Task,
  after: After,
  end: { result: string; dirty?: Dirty },
): Promise<void> {
  const block = await resultOf(rt, slug, after, end.result, null);
  const part: BriefPart = {
    kind: "found",
    text: block,
    source: { after: after.ref },
  };
  const valid = validBriefParts(task);
  task.brief = `${task.brief}\n\n${block}`;
  if (valid) Object.assign(task, briefPartsRecord(task.brief, appendBeforeDialogue(valid, part)));
  if (task.handover) {
    const hValid = validBriefParts(task.handover);
    task.handover.brief = `${task.handover.brief}\n\n${block}`;
    if (hValid)
      Object.assign(
        task.handover,
        briefPartsRecord(task.handover.brief, appendBeforeDialogue(hValid, part)),
      );
  }
  delete task.briefDelivery;
  if (!end.dirty) return;
  task.startTainted = true;
  const origin = narrowest(task.startOrigin, end.dirty.origin);
  if (origin) task.startOrigin = origin;
}

/**
 * In the agent's queue, before its works start: what waited for a result gets it and
 * joins the queue. Returns the works whose wait ended with nothing, not told of yet.
 */
export async function releaseWorks(rt: Runtime, slug: string): Promise<Task[]> {
  const stuck: Task[] = [];
  let changed = false;
  for (const t of rt.store.require(slug).tasks.tasks.filter(isWaiting)) {
    const after = t.after as After;
    const end = await endOf(rt, slug, after);
    if ("result" in end) {
      await giveResult(rt, slug, t, after, end);
      delete t.after;
      changed = true;
    } else if ("ended" in end) {
      if (after.told !== end.mark) stuck.push(t);
    } else if (after.told) {
      // Somebody runs it again: its next end counts anew.
      delete after.told;
      delete after.ended;
      changed = true;
    }
  }
  if (changed) await rt.store.saveTasks(slug);
  return stuck;
}

/** One wake per waiting work and end. A later step of the queue: the end may be taken back. */
export async function tellStuck(rt: Runtime, slug: string): Promise<void> {
  if (rt.store.require(slug).agent.archivedAt) return;
  for (const t of await releaseWorks(rt, slug)) {
    const after = t.after as After;
    const end = await endOf(rt, slug, after);
    if (!("ended" in end)) continue;
    // The wake's text reads `ended`; `told` comes after it, so a lost wake is sent again.
    after.ended = end.ended;
    const fd = rt.store.require(slug).agent.frontDesk;
    const wakes = !!fd.threadId || !!fd.route?.pending;
    if (wakes) await rt.sendWake(slug, t, `after-${end.mark}`);
    // No desk to wake, or the wake is not confirmed: the user's chat says it.
    if (!wakes || ["failed", "uncertain"].includes(t.wakeDelivery?.delivery ?? ""))
      await rt.append(slug, {
        kind: "notice",
        level: "info",
        text: stuckLine(after, t.title, end.ended),
        eventKey: `${t.ref}:after:${end.mark}`,
      });
    after.told = end.mark;
    await rt.store.saveTasks(slug);
  }
}
