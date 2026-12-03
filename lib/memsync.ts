// The note flusher: one for all agents. Network calls run
// outside the agents' queues; each result is written inside the queue.

import {
  type Hindsight,
  HindsightError,
  noteItem,
  RECALL_TIMEOUT_MS,
  recallBlock,
  retractionItem,
} from "./hindsight.ts";
import { alignSync } from "./notes.ts";
import type { Runtime } from "./runtime.ts";

const BATCH = 20;

interface Sent {
  slug: string;
  kind: "note" | "retraction";
  id: string;
  rev: number;
  text: string;
  item: Record<string, unknown>;
}

export interface MemoryStatus {
  state: "off" | "ok" | "down";
  downSince: string | null;
  reason: string | null;
  pending: number;
  failed: number;
}

export class MemorySync {
  private running: Promise<{ sent: number }> | null = null;

  constructor(
    private readonly rt: Runtime,
    readonly hs: Hindsight,
    private readonly writer: () => string,
  ) {}

  /** Agents whose notes are copied: configured, switch on. */
  private sendingSlugs(): string[] {
    if (!this.hs.configured()) return [];
    return this.rt.store.slugs().filter((s) => this.rt.hindsightSending(s));
  }

  /** Brings every agent's notes in line with whether it sends. */
  async align(): Promise<void> {
    const on = this.hs.configured();
    for (const slug of this.rt.store.slugs()) {
      await this.rt.store.run(slug, async () => {
        const record = this.rt.store.require(slug);
        if (alignSync(record.notes, on && this.rt.hindsightSending(slug)))
          await this.rt.store.saveNotes(slug);
      });
    }
  }

  status(): MemoryStatus {
    let pending = 0;
    let failed = 0;
    for (const slug of this.rt.store.slugs()) {
      const n = this.rt.store.require(slug).notes;
      pending += n.notes.filter((x) => x.sync.state === "pending").length;
      pending += n.retractions.filter((x) => x.sync.state === "pending").length;
      failed += n.notes.filter((x) => x.sync.state === "failed").length;
      failed += n.retractions.filter((x) => x.sync.state === "failed").length;
    }
    const configured = this.hs.configured();
    return {
      state: configured ? this.hs.state : "off",
      downSince: configured ? this.hs.downSince : null,
      reason: this.hs.reason,
      pending,
      failed,
    };
  }

  private collect(): Sent[] {
    const out: Sent[] = [];
    const writer = this.writer();
    for (const slug of this.sendingSlugs()) {
      const record = this.rt.store.require(slug);
      const agent = { slug, name: record.agent.name, tags: record.agent.hindsightTags };
      for (const n of record.notes.notes)
        if (n.sync.state === "pending")
          out.push({
            slug,
            kind: "note",
            id: n.id,
            rev: n.rev,
            text: n.text,
            item: noteItem(n, agent, writer),
          });
      for (const r of record.notes.retractions)
        if (r.sync.state === "pending")
          out.push({
            slug,
            kind: "retraction",
            id: r.id,
            rev: r.lastRev,
            text: r.text,
            item: retractionItem(r, agent, writer),
          });
    }
    return out.sort((a, b) =>
      String(a.item.timestamp ?? "").localeCompare(String(b.item.timestamp ?? "")),
    );
  }

  private async record(
    s: Sent,
    outcome: { ok: true } | { ok: false; reason: string },
  ): Promise<void> {
    await this.rt.store.run(s.slug, async () => {
      const file = this.rt.store.require(s.slug).notes;
      const now = new Date().toISOString();
      if (s.kind === "retraction") {
        const r = file.retractions.find((x) => x.id === s.id);
        if (!r) return;
        // A retraction leaves notes.json once it reached Hindsight.
        if (outcome.ok) file.retractions = file.retractions.filter((x) => x !== r);
        else r.sync = { state: "failed", at: r.sync.at, error: outcome.reason };
      } else {
        const n = file.notes.find((x) => x.id === s.id);
        if (!n) return;
        if (outcome.ok) {
          // The revision that reached Hindsight; an edit made meanwhile stays pending.
          n.sync = {
            state: n.rev === s.rev ? "synced" : n.sync.state,
            rev: s.rev,
            at: now,
            error: null,
            text: s.text,
          };
        } else if (n.rev === s.rev) {
          n.sync = { ...n.sync, state: "failed", error: outcome.reason };
        }
      }
      await this.rt.store.saveNotes(s.slug);
      this.rt.signal(s.slug, "notes");
    });
  }

  /** Sends pending notes, 20 per request; a 4xx batch is retried one by one. */
  flush(force = false): Promise<{ sent: number }> {
    if (this.running) return this.running;
    // The guard is cleared from a .finally callback, which always runs after
    // the assignment below. A try/finally inside the async body ran before it
    // whenever a flush finished without an await (off, or nothing pending),
    // and left a settled promise as the guard: every later flush sent nothing.
    const run = this.send(force).finally(() => {
      if (this.running === run) this.running = null;
    });
    this.running = run;
    return run;
  }

  private async send(force: boolean): Promise<{ sent: number }> {
    let sent = 0;
    if (!this.hs.configured()) return { sent };
    if (this.hs.state === "down" && !force) return { sent };
    const queue = this.collect();
    while (queue.length) {
      const batch = queue.splice(0, BATCH);
      try {
        await this.hs.retain(batch.map((b) => b.item));
        for (const b of batch) await this.record(b, { ok: true });
        sent += batch.length;
      } catch (err) {
        if (!(err instanceof HindsightError) || err.kind !== "refused") break; // down: keep pending
        for (const b of batch) {
          try {
            await this.hs.retain([b.item]);
            await this.record(b, { ok: true });
            sent += 1;
          } catch (one) {
            if (one instanceof HindsightError && one.kind === "refused")
              await this.record(b, { ok: false, reason: one.message });
            else return { sent };
          }
        }
      }
    }
    return { sent };
  }

  /** agents_recall: outside the agent's queue. */
  async recall(
    slug: string,
    query: string,
    scope: "all" | "topic",
  ): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
    if (!this.hs.configured()) return { ok: false, reason: "Shared memory is not set up." };
    const tags = scope === "topic" ? this.rt.store.require(slug).agent.hindsightTags : [];
    // A topic search without topic tags would search the whole bank: refuse instead of widening.
    if (scope === "topic" && tags.length === 0)
      return { ok: false, reason: "This agent has no topic tags; search with scope all." };
    try {
      return { ok: true, text: recallBlock(await this.hs.recall(query, tags)).slice(0, 4000) };
    } catch (err) {
      return { ok: false, reason: recallFailure(err) };
    }
  }
}

/** AGT-328: why recall failed, in words the user can act on; no URL, header or token. */
export function recallFailure(err: unknown): string {
  if (!(err instanceof HindsightError)) return "Shared memory can't be reached right now.";
  if (err.kind === "off") return "Shared memory is not set up.";
  const tried = err.tries > 1 ? " (tried twice)" : "";
  if (err.why === "timeout")
    return `Shared memory did not answer in ${RECALL_TIMEOUT_MS / 1000} s${tried}.`;
  if (err.why === "http") return `Shared memory answered HTTP ${err.status}${tried}.`;
  if (err.why === "redirect") return "Shared memory answered with a redirect.";
  return `Shared memory can't be reached: ${err.detail || "network error"}${tried}.`;
}
