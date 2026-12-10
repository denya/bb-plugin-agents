import { randomUUID } from "node:crypto";
import { sha256 } from "./ids.ts";
import { quietThread } from "./notifyLevel.ts";
import { pauseReason } from "./pause.ts";
import { sourceOfKey } from "./probeClassify.ts";
import { loadProbes, probeApprovalValid } from "./probes.ts";
import { scopeHashOf, unapproved } from "./routines.ts";
import { httpStatus, type Runtime } from "./runtime.ts";
import type { Task } from "./types.ts";

/** Inside the agent queue. The selected event must be part of this running worker's approval. */
export async function routineCaseThread(
  rt: Runtime,
  slug: string,
  task: Task,
  args: { caseKey: string; source: number; event: string },
) {
  const file = await loadProbes(rt, slug);
  const record = rt.store.require(slug);
  const routine = record.routines.routines.find((r) => r.id === task.routine?.id);
  const projectId = task.projectId;
  const allowed = () =>
    routine?.action.caseThreads &&
    !unapproved(routine) &&
    routine.rev === task.routine?.rev &&
    scopeHashOf(routine) === routine.scopeHash &&
    task.state === "running" &&
    task.routine?.probe === true &&
    routine.paused === null &&
    !record.agent.archivedAt &&
    !pauseReason(rt, slug) &&
    !rt.disposed &&
    probeApprovalValid(rt, slug, routine.id, null, task);
  if (!projectId || !routine || !allowed())
    throw new Error(
      "Case threads require an approved, running probe routine with case threads enabled.",
    );
  if (!/^[\w.:-]{8,100}$/.test(args.caseKey))
    throw new Error("Use a stable case identifier of 8 to 100 letters, digits or separators.");
  const probe = file.probes.find((p) => p.routineId === routine.id);
  const source = probe?.sources[args.source - 1];
  const event =
    source &&
    probe?.pending?.approval?.events.find((ref) => {
      const hash = ref.lastIndexOf("#");
      const version = ref.lastIndexOf("@");
      const id = ref.slice(hash + 1, version);
      return (
        (id === args.event || (source.kind === "gmail" && id === `gmail|${args.event}`)) &&
        sourceOfKey(probe, ref.slice(0, hash)) === source
      );
    });
  if (!source || !event)
    throw new Error("The selected source and event are not approved for this run.");
  const eventKey = sha256(event.slice(0, event.lastIndexOf("@")));
  const key = sha256(args.caseKey);
  routine.caseThreads ??= [];
  const cases = routine.caseThreads;
  const existing = cases.find((entry) => entry.key === key);
  if (existing) {
    const id = existing.threadId ?? (await rt.findOwnThreadByTicket(existing.ticket));
    if (!id)
      throw new Error(
        "Case thread creation is unconfirmed. This event will not create a second thread.",
      );
    const thread = await rt.sdk.threads.get({ threadId: id }).catch(() => null);
    if (
      !allowed() ||
      !thread ||
      thread.deletedAt ||
      thread.archivedAt ||
      thread.projectId !== projectId ||
      thread.originPluginId !== rt.bb.pluginId
    )
      throw new Error("The existing case thread is unavailable or no longer in scope.");
    if (!existing.threadId) {
      existing.threadId = id;
      await rt.store.saveRoutines(slug);
    }
    return { threadId: id, created: false };
  }
  if (cases.some((entry) => entry.event === eventKey))
    throw new Error("This event is already linked to a different case.");
  if (cases.length >= 1000) throw new Error("This routine's case thread limit has been reached.");
  const entry: (typeof cases)[number] = {
    key,
    event: eventKey,
    ticket: randomUUID(),
  };
  const rollback = async () => {
    const idx = cases.indexOf(entry);
    if (idx !== -1) {
      cases.splice(idx, 1);
      await rt.store.saveRoutines(slug);
    }
  };
  cases.push(entry);
  await rt.store.saveRoutines(slug);
  if (!allowed()) {
    await rollback();
    throw new Error("The routine's approval changed before the case thread could start.");
  }
  try {
    const thread = await rt.sdk.threads.spawn({
      projectId,
      environment: { type: "project-default" },
      providerId: task.provider || undefined,
      model: task.model || undefined,
      title: `Case review ${key.slice(0, 8)}`,
      visibility: "visible",
      senderThreadId: task.threadId ?? undefined,
      pluginMetadata: { ticket: entry.ticket, role: "routine-case" },
      input: [],
    });
    entry.threadId = thread.id;
    void quietThread(rt, thread.id, "routine-case");
  } catch (err) {
    const status = httpStatus(err);
    if (status !== null && status >= 400 && status < 500 && status !== 408) {
      await rollback();
      throw err;
    }
    throw new Error(
      "Case thread creation is unconfirmed. Retry the lookup with the same case key.",
    );
  }
  await rt.store.saveRoutines(slug);
  return { threadId: entry.threadId, created: true };
}
