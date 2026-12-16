/**
 * A worker's progress line (`bb agents progress`): in long work that goes on
 * item after item, one line per finished item reaches the agent's chat, and
 * the asking agent's chat for work another agent asked for, without ending
 * the work and without a model turn.
 */
import { queueReturn } from "./exchange.ts";
import type { Runtime } from "./runtime.ts";
import { scrub } from "./scrub.ts";
import { questionChoices } from "./turns.ts";
import type { Task } from "./types.ts";

export const PROGRESS_MAX_CHARS = 300;
export const PROGRESS_MIN_GAP_MS = 60_000;
export const PROGRESS_MAX_PER_TASK = 60;

/** The worker task whose thread this is, or null. */
export function workerTaskOf(rt: Runtime, threadId: string | null | undefined) {
  if (!threadId) return null;
  const info = rt.roles.get(threadId);
  if (info?.role === "worker" && info.ref) {
    const task = rt.store.get(info.slug)?.tasks.tasks.find((t) => t.ref === info.ref);
    if (task) return { slug: info.slug, task };
  }
  for (const slug of rt.store.slugs()) {
    const task = rt.store.get(slug)?.tasks.tasks.find((t) => t.threadId === threadId);
    if (task && !task.route) return { slug, task };
  }
  return null;
}

/** Inside the owner's queue. Returns the line as posted, or throws a refusal. */
export async function reportProgress(
  rt: Runtime,
  slug: string,
  task: Task,
  raw: string,
  now = Date.now(),
): Promise<string> {
  if (!["running", "needs_you", "review"].includes(task.state))
    throw new Error("That work is not running; put this in its result instead.");
  const line = scrub(raw.replace(/\s+/g, " ").trim()).slice(0, PROGRESS_MAX_CHARS);
  if (!line) throw new Error("Write the line: what was finished, and its version or link.");
  const p = task.progress ?? { count: 0, lastAt: null };
  if (p.count >= PROGRESS_MAX_PER_TASK)
    throw new Error(`At most ${PROGRESS_MAX_PER_TASK} progress lines per piece of work.`);
  if (p.lastAt && now - Date.parse(p.lastAt) < PROGRESS_MIN_GAP_MS)
    throw new Error("One progress line a minute at most; put it in the next one.");
  task.progress = { count: p.count + 1, lastAt: new Date(now).toISOString() };
  await rt.store.saveTasks(slug);
  await rt.append(slug, {
    kind: "notice",
    level: "info",
    text: `«${task.title}»: ${line}`,
    eventKey: `${task.ref}:progress:${task.progress.count}`,
  });
  const x = task.exchange;
  if (x && x.asker !== slug)
    await queueReturn(rt, slug, {
      asker: x.asker,
      from: slug,
      exchange: x.id,
      kind: "progress",
      text: line,
      title: task.title,
      key: `${x.id}:progress:${task.ref}:${task.progress.count}`,
    });
  rt.signal(slug, "task");
  return line;
}

/** B-072 (AGT-68): `bb agents result` from a worker: the envelope, kept out of the text. */
export async function setCliEnvelope(
  rt: Runtime,
  slug: string,
  task: Task,
  args: {
    status: string;
    files: string[];
    sources: string[];
    kind?: string | undefined;
    options?: string | undefined;
    action?: string | undefined;
    blocked?: string | undefined;
  },
): Promise<void> {
  const status = args.status.toLowerCase();
  if (!["done", "question", "failed", "nothing", "step"].includes(status))
    throw new Error("The status is one of done, question, failed, nothing, step.");
  const kind = args.kind?.toLowerCase();
  if (kind && !["payment", "communicate", "physical", "other"].includes(kind))
    throw new Error("--kind is one of payment, communicate, physical, other.");
  const one = (v: string | undefined) => v?.replace(/\s+/g, " ").trim() ?? "";
  const asks = [args.options, args.action, args.blocked].some((v) => one(v));
  if (asks && status !== "question")
    throw new Error("--options, --action and --blocked belong to a question.");
  const choices = questionChoices(`OPTIONS: ${one(args.options)}\nACTION: ${one(args.action)}`);
  if (one(args.options) && !choices.options)
    throw new Error("--options takes 2 to 4 short answers: 'A | B'.");
  if (one(args.action) && !choices.options) throw new Error("--action needs --options.");
  task.cliEnvelope = {
    rev: task.revision,
    status: status as NonNullable<Task["cliEnvelope"]>["status"],
    files: args.files
      .map((f) => f.trim())
      .filter(Boolean)
      .slice(0, 50),
    sources: args.sources
      .map((x) => x.trim())
      .filter((x) => /^[^\s|]{1,200}\|[^\s|]{1,200}$/.test(x))
      .slice(0, 50),
    ...(kind ? { stepKind: kind as NonNullable<Task["cliEnvelope"]>["stepKind"] } : {}),
    ...(choices.options ? { options: choices.options } : {}),
    ...(choices.action ? { action: choices.action } : {}),
    ...(one(args.blocked) ? { blocked: one(args.blocked) } : {}),
  };
  await rt.store.saveTasks(slug);
}
