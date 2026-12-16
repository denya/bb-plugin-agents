// Display lineage is local to one chat. Never use it as evidence of consent.
import { answeredAsks } from "./peerLine.ts";
import { isLive } from "./requestLife.ts";
import type { AgentRecord } from "./store.ts";
import type { ExchangeItem, PublicEntry, Task } from "./types.ts";
import { wakeRefOf } from "./wakeRef.ts";

export function reportId(item: ExchangeItem): string {
  return item.reportRoot ?? (item.depth === 1 ? item.userSource?.entryId : undefined) ?? item.id;
}

export function taskRoot(record: AgentRecord, task: Task): string {
  const x = task.exchange;
  const item = x && record.exchanges.items.find((i) => i.id === x.id);
  return item ? reportId(item) : (x?.id ?? task.tellTurn ?? task.turn ?? task.ref);
}

export function exchangeRoot(record: AgentRecord, worker?: Task): string | undefined {
  const turn = record.agent.frontDesk.turnEntryId;
  const task = worker ?? record.tasks.tasks.find((t) => t.ref === wakeRefOf(turn));
  if (task) return taskRoot(record, task);
  const entry = turn ? record.chat.find((e) => e.id === turn) : undefined;
  if (entry?.kind !== "user") return undefined;
  const sender = entry.sender;
  if (sender.kind !== "agent") return entry.id;
  const parent = record.exchanges.items.find((i) => i.id === sender.exchange.id);
  return parent ? reportId(parent) : sender.exchange.id;
}

export function internalWork(task: Task, record?: AgentRecord): boolean {
  // Includes local checks started from the return of our own exchange.
  if (task.exchange || task.handoff) return true;
  if (!record) return false;
  // AGT-563: a client's update another agent's routine handed over, not the user's request.
  if (task.caseUpdate && task.caseUpdate.revision === task.revision) return true;
  const root = taskRoot(record, task);
  return record.exchanges.items.some((i) => reportId(i) === root && !i.forTask && i.wake);
}

export function reportState(record: AgentRecord, root: string) {
  const branches = record.exchanges.items.filter((i) => reportId(i) === root);
  const pending =
    branches.some(isLive) ||
    record.tasks.tasks.some(
      (t) =>
        (t.state === "running" || t.state === "starting" || t.state === "queued") &&
        taskRoot(record, t) === root,
    );
  return { branches, pending };
}

// Resolve legacy links before pagination. Never infer ownership from message text.
export function addressedHistory(
  entries: PublicEntry[],
  tasks: readonly Task[],
  exchanges: readonly ExchangeItem[] = [],
): PublicEntry[] {
  const answered = answeredAsks(entries);
  const internal = new Map(tasks.filter((t) => internalWork(t)).map((t) => [t.ref, t]));
  // A desk wake after returning a worker result used to have only "about".
  // A user turn breaks the link, even when it quotes that same work.
  const returned = new Set<string>();
  const linked = new Set<string>();
  const turns = new Map<string, string[]>();
  for (const task of internal.values()) {
    if (task.turn) turns.set(task.turn, [...(turns.get(task.turn) ?? []), task.ref]);
  }
  const byId = new Map(exchanges.map((x) => [x.id, x]));
  let onReturn = false;
  return entries.map((e, index) => {
    if (e.kind === "user") {
      onReturn = e.sender.kind === "agent" && !!e.sender.returnOf;
      if (e.sender.kind === "user") {
        returned.clear();
        linked.clear();
      } else if (e.sender.kind === "agent") {
        for (const ref of turns.get(e.id) ?? []) {
          if (internal.get(ref)?.exchange?.id === e.sender.exchange.id) linked.add(ref);
        }
      }
    }
    if (e.kind === "task" && e.returnedTo) returned.add(e.task);
    if (e.kind === "agent" && !e.audience) {
      // A linked local check was still an interim update when a sibling
      // request was open at publication. Later arrivals do not change this.
      const x = e.about ? internal.get(e.about)?.exchange : undefined;
      const item = x && byId.get(x.id);
      if (!e.choice && item && e.about && linked.has(e.about)) {
        const at = Date.parse(e.ts);
        if (
          exchanges.some(
            (b) =>
              reportId(b) === reportId(item) &&
              Date.parse(b.askedAt) <= at &&
              (b.resolvedAt ? b.resolvedAt > at : isLive(b)),
          )
        )
          return { ...e, audience: "internal" };
      }
      const previous = entries[index - 1];
      const dispatched =
        onReturn &&
        ((previous?.kind === "relay" && previous.dir === "out") ||
          (previous?.kind === "task" &&
            previous.event === "started" &&
            previous.task === e.about &&
            linked.has(e.about)));
      if (!e.choice && (dispatched || (e.about && returned.has(e.about))))
        return { ...e, audience: "internal" };
      const peer = answered.get(e.id);
      if (peer) return { ...e, answers: peer, audience: "internal" };
      return { ...e, audience: e.answers ? "internal" : "user" };
    }
    if (
      e.kind === "task" &&
      !e.audience &&
      (internal.get(e.task)?.revision === 1 || linked.has(e.task)) &&
      (e.event === "result" || e.event === "review" || e.event === "failed")
    )
      return { ...e, audience: "internal" };
    return e;
  });
}

export function deskAudience(
  record: AgentRecord,
  slug: string,
  turn: string | null | undefined,
  stepped: boolean,
) {
  const ref = wakeRefOf(turn);
  const task = ref && record.tasks.tasks.find((t) => t.ref === ref);
  const entry = turn ? record.chat.find((e) => e.id === turn) : undefined;
  const sender = entry && entry.kind === "user" ? entry.sender : undefined;
  const peer = sender?.kind === "agent" ? sender : undefined;
  const x = peer?.exchange ?? (task ? task.exchange : undefined);
  const item = x && record.exchanges.items.find((i) => i.id === x.id);
  const root = item ? reportId(item) : (x?.id ?? (task ? taskRoot(record, task) : turn));
  const action =
    !!turn &&
    record.tasks.tasks.some(
      (t) => t.needsYou?.viaAgent && t.needsYou.wakeKey === turn && !t.needsYou.askedAt,
    );
  if (action) return { audience: "action" as const };
  const owner = item?.forTask
    ? record.tasks.tasks.find((t) => t.ref === item.forTask)?.exchange?.asker
    : undefined;
  const foreign =
    x &&
    (x.asker !== slug || !!item?.parent || (peer && !peer.returnOf) || (owner && owner !== slug));
  if (foreign || peer?.returnOf?.kind === "verdict" || peer?.returnOf?.kind === "question")
    return { audience: "internal" as const, reportRoot: root ?? undefined };
  if (!root) return { audience: "user" as const };
  const { branches, pending } = reportState(record, root);
  if (!x && !branches.some((b) => !b.forTask && b.wake)) return { audience: "user" as const };
  // Once a report exists, an update of that same report is allowed even
  // when this turn also started a follow-up. Foreign turns exited above.
  const revising =
    !!x &&
    record.chat.some((e) => e.kind === "agent" && e.reportRoot === root && e.audience === "user");
  return {
    audience: !revising && (pending || stepped) ? ("internal" as const) : ("user" as const),
    reportRoot: root,
  };
}
