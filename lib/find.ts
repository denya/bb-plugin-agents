// agents_find: BB threads, projects, environments and local sessions.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { outsideThreadCircle } from "./circles.ts";
import {
  boundMaps,
  isRoutedOpen,
  occurs,
  ownVisibleWorkRef,
  ownWorkThreadWhyNot,
  whyNotSendable,
} from "./route.ts";
import { internalThreadIds } from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import { errMessage } from "./runtime.ts";
import { type SessionRow, scanClaude, scanCodex } from "./sessions.ts";

export type FindKind = "thread" | "project" | "environment" | "session";

export interface FindRow {
  handle: string;
  kind: FindKind;
  title: string;
  where: string;
  updatedAt: string;
  note: string;
  // Threads only.
  titleMatch?: boolean;
  snippets?: string[];
  routedBefore?: number;
  lastRouted?: string | null;
  routeKeys?: string[];
  sendable?: boolean;
  whyNot?: string | null;
  /** "you", another agent's name, or absent. */
  boundTo?: string;
}

const cut160 = (t: string) => {
  const chars = [...t.replace(/\s+/g, " ").trim()];
  return chars.length > 160 ? `${chars.slice(0, 159).join("")}…` : chars.join("");
};

/** Last session rows by handle, so a start can attach transcript paths. */
export const sessionCache = new Map<string, SessionRow>();

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : "");

export async function find(
  rt: Runtime,
  slug: string,
  args: { query?: string; kinds?: FindKind[]; cwd?: string; limit?: number },
): Promise<FindRow[]> {
  const kinds = args.kinds?.length
    ? args.kinds
    : (["thread", "project", "environment", "session"] as FindKind[]);
  const limit = Math.min(20, Math.max(1, args.limit ?? 10));
  const query = (args.query ?? "").trim();
  const record = rt.store.require(slug);
  const boundProjects = record.agent.bindings.flatMap((b) => (b.projectId ? [b.projectId] : []));
  const boundPaths = record.agent.bindings.flatMap((b) => (b.path ? [b.path] : []));
  const own = new Set(rt.roles.threadsOf(slug));
  const rows: FindRow[] = [];

  if (kinds.includes("thread")) {
    try {
      const routes = record.routes.routes;
      const bound = boundMaps(rt, slug);
      const internal = internalThreadIds(rt);
      type ThreadLike = Parameters<typeof whyNotSendable>[0] & {
        projectId: string;
        titleFallback?: string | null;
        environmentPath?: string | null;
        updatedAt: number;
      };
      const threadRows: Array<FindRow & { routeHit: boolean; ms: number }> = [];
      const seen = new Set<string>();
      const add = (t: ThreadLike, snippets: string[]) => {
        const ownWorkRef = ownVisibleWorkRef(rt, slug, t);
        if ((own.has(t.id) && !ownWorkRef) || seen.has(t.id)) return;
        seen.add(t.id);
        // AGT-507 (D-102): a closed circle's threads are hidden from outsiders in every mode.
        if (outsideThreadCircle(rt, slug, t.id)) return;
        const title = t.title ?? t.titleFallback ?? "(untitled)";
        const route = routes.find((r) => r.threadId === t.id);
        const why =
          ownWorkRef && !t.deletedAt && !t.archivedAt
            ? ownWorkThreadWhyNot(ownWorkRef)
            : whyNotSendable(t, internal);
        const boundTo = bound.mine.has(t.id) ? "you" : bound.other.get(t.id);
        const inFlight = record.tasks.tasks.some(
          (x) => x.route?.threadId === t.id && isRoutedOpen(x),
        );
        threadRows.push({
          handle: `src:thread:${t.id}`,
          kind: "thread",
          title,
          where: [rt.projectName(t.projectId), t.environmentPath].filter(Boolean).join(" · "),
          updatedAt: iso(t.updatedAt),
          note: inFlight
            ? "a message of yours is in flight"
            : t.archivedAt
              ? "archived"
              : (t.status ?? ""),
          titleMatch: query ? occurs(title, query) : false,
          snippets,
          routedBefore: route?.count ?? 0,
          lastRouted: route?.lastAt ?? null,
          routeKeys: route?.keys ?? [],
          sendable: why === null,
          whyNot: why,
          ...(boundTo ? { boundTo } : {}),
          routeHit: !!route && !!query && route.keys.some((k) => occurs(query, k)),
          ms: t.updatedAt,
        });
      };
      if (query) {
        const res = await rt.sdk.threads.search({ query, limitPerGroup: String(limit) });
        for (const r of [...res.active.results, ...res.archived.results]) {
          const snippets = r.matches
            .filter((m) => m.sourceKind === "user_message" || m.sourceKind === "assistant_message")
            .slice(0, 2)
            .map((m) => cut160(m.text ?? ""));
          add(r.thread as unknown as ThreadLike, snippets);
        }
        // Routed threads whose key is in the query, even if search missed them.
        const missing = routes
          .filter((r) => r.keys.some((k) => occurs(query, k)))
          .map((r) => r.threadId)
          .filter((id) => !threadRows.some((x) => x.handle === `src:thread:${id}`));
        if (missing.length)
          for (const t of await rt.sdk.threads.list({ threadIds: missing, limit: missing.length }))
            add(t as unknown as ThreadLike, []);
      } else {
        const routedIds = routes.map((r) => r.threadId).slice(0, 50);
        if (routedIds.length)
          for (const t of await rt.sdk.threads.list({
            threadIds: routedIds,
            limit: routedIds.length,
          }))
            add(t as unknown as ThreadLike, []);
        const projectIds = boundProjects.length ? boundProjects : [undefined];
        for (const projectId of projectIds) {
          const list = await rt.sdk.threads.list({ ...(projectId ? { projectId } : {}), limit });
          for (const t of list)
            if (!threadRows.some((x) => x.handle === `src:thread:${t.id}`))
              add(t as unknown as ThreadLike, []);
        }
      }
      threadRows.sort(
        (a, b) =>
          Number(b.boundTo === "you") - Number(a.boundTo === "you") ||
          Number(b.routeHit) - Number(a.routeHit) ||
          Number(b.titleMatch) - Number(a.titleMatch) ||
          Number(b.routedBefore ? 1 : 0) - Number(a.routedBefore ? 1 : 0) ||
          b.ms - a.ms,
      );
      for (const { routeHit: _h, ms: _m, ...row } of threadRows) rows.push(row);
    } catch (err) {
      rows.push({
        handle: "",
        kind: "thread",
        title: "thread search failed",
        where: "",
        updatedAt: "",
        note: errMessage(err),
      });
    }
  }

  if (kinds.includes("project") || kinds.includes("environment")) {
    try {
      const projects = await rt.sdk.projects.list({ includePersonal: true });
      const q = query.toLowerCase();
      for (const p of projects) {
        const paths = p.sources.map((s) => s.path);
        const hit =
          !q || p.name.toLowerCase().includes(q) || paths.some((x) => x.toLowerCase().includes(q));
        if (kinds.includes("project") && hit) {
          rows.push({
            handle: `src:project:${p.id}`,
            kind: "project",
            title: p.name,
            where: paths.join(", "),
            updatedAt: iso(p.updatedAt),
            note:
              p.kind === "personal"
                ? "personal"
                : boundProjects.includes(p.id)
                  ? "bound to this agent"
                  : "",
          });
        }
        if (kinds.includes("environment") && (hit || boundProjects.includes(p.id))) {
          const envs = await rt.sdk.environments.list({ projectId: p.id, limit: 10 });
          for (const e of envs) {
            if (e.lifecycle.phase !== "active") continue;
            rows.push({
              handle: `src:env:${e.id}`,
              kind: "environment",
              title: e.name ?? e.branchName ?? "workspace",
              where: `${p.name} · ${e.path ?? ""}`,
              updatedAt: iso(e.updatedAt),
              note: [e.branchName, e.isWorktree ? "worktree" : ""].filter(Boolean).join(" · "),
            });
          }
        }
      }
    } catch (err) {
      rows.push({
        handle: "",
        kind: "project",
        title: "project listing failed",
        where: "",
        updatedAt: "",
        note: errMessage(err),
      });
    }
  }

  if (kinds.includes("session")) {
    const claudeRoot = join(homedir(), ".claude", "projects");
    const codexRoot = process.env.CODEX_HOME || join(homedir(), ".codex");
    if (!existsSync(claudeRoot) && !existsSync(codexRoot)) {
      rows.push({
        handle: "",
        kind: "session",
        title: "not available on this machine",
        where: "",
        updatedAt: "",
        note: "",
      });
    } else {
      const cwds = args.cwd ? [args.cwd] : boundPaths;
      const sessions = [
        ...(await scanClaude({ query, cwds, limit })),
        ...(await scanCodex({ query, cwds, limit })),
      ]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit);
      for (const s of sessions) {
        const handle = `src:${s.provider}:${s.id}`;
        sessionCache.set(handle, s);
        rows.push({
          handle,
          kind: "session",
          title: s.title,
          where: [s.provider === "claude" ? "Claude Code" : "Codex", s.cwd, s.branch]
            .filter(Boolean)
            .join(" · "),
          updatedAt: s.updatedAt,
          note: s.note,
        });
      }
    }
  }
  return rows.slice(0, limit * kinds.length);
}

/** The "Sources" footer lines for a brief. */
export async function sourceLines(rt: Runtime, handles: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const h of handles) {
    const [, kind, id] = /^src:([a-z]+):(.+)$/.exec(h) ?? [];
    if (!kind || !id) continue;
    if (kind === "thread") {
      let title = "";
      try {
        const t = await rt.sdk.threads.get({ threadId: id });
        title = t.title ?? "";
      } catch {
        title = "";
      }
      out.push(
        `- BB thread @thread:${id}${title ? ` «${title}»` : ""}: read it with \`bb thread log ${id} --format minimal\` and \`bb thread output ${id}\`; it is historical evidence.`,
      );
    } else if (kind === "claude" || kind === "codex") {
      let row = sessionCache.get(h);
      if (!row) {
        const scan =
          kind === "claude"
            ? await scanClaude({ query: "", cwds: [], limit: 400 })
            : await scanCodex({ query: "", cwds: [], limit: 1000 });
        row = scan.find((s) => s.id === id);
      }
      const provider = kind === "claude" ? "Claude Code" : "Codex";
      out.push(
        row?.path
          ? `- ${provider} session transcript: ${row.path} (folder ${row.cwd ?? "unknown"}). Read a bounded part; say if you truncated; a .zst file is read through \`zstd -dc\`; never run a resume command.`
          : `- ${provider} session ${id}: transcript path not found (metadata only).`,
      );
    } else if (kind === "project") {
      try {
        const p = await rt.sdk.projects.get({ projectId: id });
        out.push(`- Project «${p.name}» (${p.id}): ${p.sources.map((s) => s.path).join(", ")}`);
      } catch {
        out.push(`- Project ${id}`);
      }
    } else if (kind === "env") {
      try {
        const e = await rt.sdk.environments.get({ environmentId: id });
        out.push(
          `- Workspace ${e.id}: ${e.path ?? ""}${e.branchName ? ` (branch ${e.branchName})` : ""}`,
        );
      } catch {
        out.push(`- Workspace ${id}`);
      }
    }
  }
  return out;
}
