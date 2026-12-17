/**
 * AGT-207: what this agent handed to other agents, as it stands now. Lead
 * once told the user a matter waited for their approval while the user had
 * already approved it in the owner agent's own chat and the work was running:
 * its own history was stale. The state block carries this agent's recent
 * requests with the receiver's live state, so status comes from these lines.
 */
import { waitsForLine } from "./after.ts";
import { isLive } from "./requestLife.ts";
import type { Runtime } from "./runtime.ts";
import type { ExchangeItem } from "./types.ts";

const HANDED_OFF_SPAN = 6 * 3_600_000;
const MAX_ITEMS = 5;

const hhmm = (iso: string) => {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const short = (t: string, max: number) => {
  const s = t.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

const WORK: Record<string, string> = {
  queued: "queued",
  starting: "starting",
  running: "running",
  needs_you: "waiting on the user",
  review: "finished, to review",
  done: "done",
  failed: "failed",
  stopped: "stopped",
  closed: "closed",
};

function line(rt: Runtime, item: ExchangeItem): string {
  const rec = rt.store.get(item.to);
  const name = rec?.agent.name ?? item.to;
  const asked = item.askedAt;
  const parts: string[] = [];
  const after = isLive(item) ? item.deferred?.after : undefined;
  if (after) parts.push(`${waitsForLine(after)}, not sent yet (id ${item.id})`);
  else if (rec) {
    // The receiver's work since the ask: linked to it, or started from its own chat.
    const work = rec.tasks.tasks
      .filter((t) => t.exchange?.id === item.id || t.createdAt >= asked)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 2);
    for (const t of work) {
      const since = t.finishedAt ?? t.startedAt ?? t.createdAt;
      parts.push(`work «${short(t.title, 60)}» ${WORK[t.state] ?? t.state} since ${hhmm(since)}`);
    }
    // The user wrote to that agent directly after the ask.
    const direct = rt.store
      .view(item.to)
      .filter((e) => e.kind === "user" && e.sender.kind === "user" && e.ts >= asked)
      .at(-1);
    if (direct && direct.kind === "user")
      parts.push(
        `the user wrote to «${name}» directly at ${hhmm(direct.ts)}: «${short(direct.text, 80)}»`,
      );
  }
  if (!parts.length)
    parts.push(
      isLive(item) ? `no answer yet (asked ${hhmm(asked)})` : `closed (${item.resolution ?? "?"})`,
    );
  if (isLive(item) && !after) parts.push(`id ${item.id}`);
  return `- to «${name}», «${short(item.text, 70)}» (${hhmm(asked)}): ${parts.join("; ")}`;
}

/** Lines for the state block, or none when nothing was handed off lately. */
export function handedOffLines(rt: Runtime, slug: string, now = Date.now()): string[] {
  const items = (rt.store.get(slug)?.exchanges.items ?? [])
    .filter((i) => isLive(i) || now - Date.parse(i.askedAt) < HANDED_OFF_SPAN)
    .sort((a, b) => b.askedAt.localeCompare(a.askedAt))
    .slice(0, MAX_ITEMS);
  if (!items.length) return [];
  return [
    "Work you handed to other agents, as it stands now (report status from these lines, never from memory of the chat):",
    ...items.map((i) => line(rt, i)),
  ];
}
