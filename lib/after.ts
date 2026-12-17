// AGT-577 (D-146): work or a request that starts when other work ends. The mark names
// an object that exists already and is set at the start only, so there are no cycles.
// The end is read from the records each time, so a restart changes nothing.
import { isLive } from "./requestLife.ts";
import type { Runtime } from "./runtime.ts";
import { scrub } from "./scrub.ts";
import { fence } from "./seed.ts";
import type { ExchangeItem, Task } from "./types.ts";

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

export type End =
  /** It goes on (a question on the way is not its end). */
  | { going: true }
  | { result: string; tainted?: true }
  /** Ended with nothing to hand over; `mark` names this very end. */
  | { ended: string; mark: string };

function endOfWork(t: Task | undefined): End {
  if (!t) return { ended: "no longer in the list", mark: "gone" };
  const text = (t.result?.fullText ?? t.result?.text ?? "").trim();
  const good = !!t.result && t.result.status !== "failed";
  // A standing order between two of its runs is not at its end.
  if ((t.state === "done" || t.state === "review") && !t.chain)
    return { result: text || "It ended with no text." };
  if (t.state === "closed" && good && text) return { result: text };
  if (["failed", "stopped", "closed"].includes(t.state))
    return { ended: t.state, mark: `${t.state}:${t.revision}` };
  return { going: true };
}

async function endOfRequest(rt: Runtime, slug: string, i: ExchangeItem | undefined): Promise<End> {
  if (!i) return { ended: "no longer in the list", mark: "gone" };
  if (isLive(i)) return { going: true };
  const reply = i.replies?.filter((r) => r.kind !== "returned" && !r.failed).at(-1);
  if (i.resolution !== "answered" && i.resolution !== "done")
    return { ended: i.resolution ?? "closed", mark: i.resolution ?? "closed" };
  const text = reply ? await rt.store.readReplyText(slug, reply).catch(() => reply.text) : "";
  return {
    result: text.trim() || "It was read and closed with no reply text.",
    ...(i.tainted ? { tainted: true as const } : {}),
  };
}

const requestOf = (rt: Runtime, slug: string, id: string) =>
  rt.store.require(slug).exchanges.items.find((i) => i.id === id);

export const endOf = async (rt: Runtime, slug: string, ref: string): Promise<End> =>
  ref.startsWith("t_")
    ? endOfWork(rt.store.task(slug, ref) ?? undefined)
    : endOfRequest(rt, slug, requestOf(rt, slug, ref));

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
  const end = await endOf(rt, slug, name);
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
        refused: `Not started: ${n} works and requests of yours already wait for others to end, and ${MAX_WAITING} is the limit. Stop one with agents_task_stop, or start this when one of them has gone.`,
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

/**
 * In the agent's queue, before its works start: what waited for a result gets it and
 * joins the queue. Returns the works whose wait ended with nothing, not told of yet.
 */
export async function releaseWorks(rt: Runtime, slug: string): Promise<Task[]> {
  const stuck: Task[] = [];
  let changed = false;
  for (const t of rt.store.require(slug).tasks.tasks.filter(isWaiting)) {
    const after = t.after as After;
    const end = await endOf(rt, slug, after.ref);
    if ("result" in end) {
      t.brief = `${t.brief}\n\n${await resultOf(rt, slug, after, end.result, fileRef(rt, t))}`;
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
    const end = await endOf(rt, slug, after.ref);
    if (!("ended" in end)) continue;
    after.told = end.mark;
    after.ended = end.ended;
    await rt.store.saveTasks(slug);
    const fd = rt.store.require(slug).agent.frontDesk;
    if (fd.threadId || fd.route?.pending)
      await rt.sendWake(slug, t, `after-${end.mark.replace(/\W/g, "-")}`);
    // No desk to wake: the user's chat says it.
    else
      await rt.append(slug, {
        kind: "notice",
        level: "info",
        text: stuckLine(after, t.title, end.ended),
        eventKey: `${t.ref}:after:${end.mark}`,
      });
  }
}
