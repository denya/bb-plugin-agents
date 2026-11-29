// In-memory role map built from the plugin's own files (spec 3, role lookup),
// plus pending one-use spawn tickets for first-turn binding.

import type { AgentJson, Role, Task } from "./types.ts";

export interface RoleInfo {
  slug: string;
  role: Role;
  ref: string | null;
}

export class Roles {
  private readonly byThread = new Map<string, RoleInfo>();
  private readonly tickets = new Map<string, RoleInfo>();
  /** Threads of deleted agents: still the plugin's, but nothing handles them. */
  private readonly retired = new Set<string>();

  rebuild(agents: ReadonlyArray<{ agent: AgentJson; tasks: readonly Task[] }>): void {
    this.byThread.clear();
    this.tickets.clear();
    this.retired.clear();
    for (const { agent, tasks } of agents) this.addAgent(agent, tasks);
  }

  addAgent(agent: AgentJson, tasks: readonly Task[]): void {
    const fd = agent.frontDesk;
    if (fd.threadId)
      this.byThread.set(fd.threadId, { slug: agent.slug, role: "front-desk", ref: null });
    if (fd.spawnTicket)
      this.tickets.set(fd.spawnTicket, { slug: agent.slug, role: "front-desk", ref: null });
    for (const t of tasks) {
      if (t.threadId)
        this.byThread.set(t.threadId, { slug: agent.slug, role: "worker", ref: t.ref });
      if (t.spawnTicket)
        this.tickets.set(t.spawnTicket, { slug: agent.slug, role: "worker", ref: t.ref });
    }
  }

  get(threadId: string): RoleInfo | undefined {
    return this.byThread.get(threadId);
  }

  set(threadId: string, info: RoleInfo): void {
    this.byThread.set(threadId, info);
  }

  delete(threadId: string): void {
    this.byThread.delete(threadId);
  }

  addTicket(ticket: string, info: RoleInfo): void {
    this.tickets.set(ticket, info);
  }

  dropTicket(ticket: string): void {
    this.tickets.delete(ticket);
  }

  /**
   * First-turn binding: a thread not in the map is bound only when the
   * server-stamped origin is this plugin and its metadata carries a pending
   * ticket. The ticket is consumed.
   */
  bindFromTicket(
    threadId: string,
    originPluginId: string | null,
    pluginId: string,
    metadata: { readonly [k: string]: unknown },
  ): RoleInfo | undefined {
    const known = this.byThread.get(threadId);
    if (known) return known;
    if (originPluginId !== pluginId) return undefined;
    const ticket = metadata.ticket;
    if (typeof ticket !== "string") return undefined;
    const info = this.tickets.get(ticket);
    if (!info) return undefined;
    this.tickets.delete(ticket);
    this.byThread.set(threadId, info);
    return info;
  }

  /** Every thread this plugin created and still knows (v3 18.4). */
  allThreadIds(): string[] {
    return [...this.byThread.keys(), ...this.retired];
  }

  /** A deleted agent: its threads and tickets lead nowhere from now on. */
  retire(slug: string): void {
    for (const [id, info] of [...this.byThread]) {
      if (info.slug !== slug) continue;
      this.byThread.delete(id);
      this.retired.add(id);
    }
    for (const [t, info] of [...this.tickets]) if (info.slug === slug) this.tickets.delete(t);
  }

  threadsOf(slug: string): string[] {
    return [...this.byThread.entries()].filter(([, i]) => i.slug === slug).map(([id]) => id);
  }
}
