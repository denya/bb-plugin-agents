// AGT-295 §3.11 (owner 03.12 01:34): BB takes one queued row per turn, so eight
// agent lines for a busy worker cost eight more turns. While a work's turn runs,
// the plugin holds its agent lines here (one pending digest per work; a line with
// the key of a held one replaces it) and sends them as ONE message when the turn
// ends. The user's own rows in BB's queue are never touched.
import type { Runtime } from "./runtime.ts";
import { type InboxLine, OPEN_STATES, type Task } from "./types.ts";

const short = (t: string, max = 120) => (t.length > max ? `${t.slice(0, max - 1)}…` : t);

export const INBOX_MAX_LINES = 30;
export const INBOX_MAX_CHARS = 30_000;

/** A work whose thread is running a turn now. */
export function workerBusy(task: Task): boolean {
  return !!task.threadId && (task.state === "running" || task.state === "starting");
}

/** Adds or replaces a held line; oldest dropped past the caps. Pure on the task. */
export function holdLine(task: Task, line: InboxLine): void {
  // AGT-333 §5: a held urgent card ping is never replaced by a note; an urgent one
  // replaces a held note (and an older urgent one) for the same card.
  const base = line.key.replace(/:(urgent|note)$/, "");
  const held = task.inbox ?? [];
  if (line.key.endsWith(":note") && held.some((l) => l.key === `${base}:urgent`)) return;
  const kept = held.filter(
    (l) =>
      l.key !== line.key &&
      !(line.key.endsWith(":urgent") && (l.key === `${base}:note` || l.key === base)),
  );
  kept.push(line);
  let dropped = 0;
  const size = () => kept.reduce((n, l) => n + l.text.length + l.summary.length, 0);
  while (kept.length > 1 && (kept.length > INBOX_MAX_LINES || size() > INBOX_MAX_CHARS)) {
    kept.shift();
    dropped++;
  }
  task.inbox = kept;
  if (dropped) task.inboxDropped = (task.inboxDropped ?? 0) + dropped;
}

const hhmm = (iso: string) => iso.slice(11, 16);

/** One digest: grouped by sender, then card, oldest → newest inside a group. */
export function digestText(
  lines: InboxLine[],
  nameOf: (slug: string) => string,
  dropped = 0,
): string {
  const order: string[] = [];
  const groups = new Map<string, InboxLine[]>();
  // AGT-333 §5: urgent card pings first, then oldest → newest.
  const urgent = (l: InboxLine) => (l.key.endsWith(":urgent") ? 0 : 1);
  for (const l of [...lines].sort((a, b) => urgent(a) - urgent(b) || a.at.localeCompare(b.at))) {
    const g = `${l.from}\u0000${l.card ?? ""}`;
    if (!groups.has(g)) {
      groups.set(g, []);
      order.push(g);
    }
    groups.get(g)?.push(l);
  }
  // Senders keep the order of their first line; a sender's cards follow each other.
  const bySender = new Map<string, string[]>();
  for (const g of order) {
    const from = g.split("\u0000")[0] as string;
    bySender.set(from, [...(bySender.get(from) ?? []), g]);
  }
  const list: string[] = [];
  const bodies: string[] = [];
  for (const gs of bySender.values())
    for (const g of gs)
      for (const l of groups.get(g) ?? []) {
        const head = `«${nameOf(l.from)}»${l.card ? ` · ${l.card}` : ""} · ${hhmm(l.at)}`;
        list.push(`- ${head} · ${short(l.summary, 200)}`);
        if (l.text.trim() && l.text.trim() !== l.summary.trim())
          bodies.push(`— ${head}:\n${l.text.trim()}`);
      }
  const n = lines.length;
  return [
    `Since your last turn (${n} item${n === 1 ? "" : "s"}):`,
    ...list,
    ...(dropped ? [`(${dropped} earlier lines dropped)`] : []),
    ...(bodies.length ? ["", ...bodies] : []),
  ].join("\n");
}

/**
 * An agent line for a work, inside the owner's queue: held while its turn runs,
 * else sent now (a follow-up, as before).
 */
export async function workerLine(
  rt: Runtime,
  slug: string,
  task: Task,
  line: InboxLine,
): Promise<"held" | "sent"> {
  if (workerBusy(task)) {
    holdLine(task, line);
    await rt.store.saveTasks(slug);
    rt.armDigestNudge?.();
    return "held";
  }
  // Lines still held from a turn whose end was missed go with this one.
  if (task.inbox?.length) {
    holdLine(task, line);
    await flushInbox(rt, slug, task);
    return "sent";
  }
  const { answerWorkQuestion } = await import("./tasks.ts");
  await answerWorkQuestion(rt, slug, task, line.text.trim() || line.summary);
  return "sent";
}

/** The work's turn ended: its held lines go as one digest (one turn). */
export async function flushInbox(rt: Runtime, slug: string, task: Task): Promise<void> {
  const lines = task.inbox ?? [];
  if (!lines.length) return;
  task.inbox = [];
  const dropped = task.inboxDropped ?? 0;
  task.inboxDropped = 0;
  await rt.store.saveTasks(slug);
  // As deliverToWorker: closed work and a routine run that already settled are
  // not revived; each line goes to the owner's front desk as a real message.
  const ended =
    !task.threadId ||
    task.state === "closed" ||
    !!task.route ||
    (!!task.routine && !OPEN_STATES.includes(task.state));
  if (ended) {
    for (const l of lines) {
      if (l.fallback) {
        await rt
          .chatSend(slug, l.fallback as Parameters<Runtime["chatSend"]>[1])
          .catch((e: unknown) => rt.bb.log.warn(`inbox fallback ${task.ref}: ${String(e)}`));
        continue;
      }
      await rt.append(slug, {
        kind: "notice",
        level: "info",
        text: `For the ended work «${short(task.title, 80)}», from «${rt.store.get(l.from)?.agent.name ?? l.from}»: ${short(l.summary, 300)}`,
        eventKey: `inbox:${task.ref}:${l.key}:${l.at}`,
      });
    }
    return;
  }
  const nameOf = (s: string) => rt.store.get(s)?.agent.name ?? s;
  const { answerWorkQuestion } = await import("./tasks.ts");
  try {
    await answerWorkQuestion(rt, slug, task, digestText(lines, nameOf, dropped));
  } catch (err) {
    // Not sent (a busy browser, a gone thread): kept for the next try.
    task.inbox = [...lines, ...(task.inbox ?? [])];
    task.inboxDropped = dropped;
    await rt.store.saveTasks(slug);
    throw err;
  }
}

/** Reconcile: held lines of works whose turn end was missed (a reload, a lost event). */
export async function flushIdleInboxes(rt: Runtime): Promise<void> {
  for (const slug of rt.store.slugs()) {
    const tasks = rt.store.get(slug)?.tasks.tasks ?? [];
    if (!tasks.some((t) => t.inbox?.length && !workerBusy(t))) continue;
    await rt.store.run(slug, async () => {
      for (const t of rt.store.require(slug).tasks.tasks)
        if (t.inbox?.length && !workerBusy(t))
          await flushInbox(rt, slug, t).catch((e: unknown) =>
            rt.bb.log.warn(`inbox ${t.ref}: ${String(e)}`),
          );
    });
  }
}
