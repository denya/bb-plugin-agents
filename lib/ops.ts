// Agent-level operations shared by RPC (page) and CLI (spec 7.10, 7.11).

import { chatNum, sha256, slugify } from "./ids.ts";
import { errMessage, type Runtime } from "./runtime.ts";
import { scrub } from "./scrub.ts";
import { newAgentJson } from "./store.ts";
import { archiveCheck } from "./tasks.ts";
import {
  type AgentFile,
  type AgentJson,
  type Binding,
  charCount,
  FILE_LIMITS,
  OPEN_STATES,
  type PublicEntry,
  type Task,
} from "./types.ts";
import { withoutVis } from "./vis.ts";

export interface AgentSummary {
  slug: string;
  name: string;
  lastLine: string;
  running: number;
  needsYou: number;
  unread: boolean;
  archived: boolean;
  working: boolean;
  hasFrontDesk: boolean;
  sectionId: string | null;
  order: number;
  avatar: AgentJson["avatar"];
  defaultModel: { providerId: string; model: string; reasoningLevel: string };
  role: string;
}

function lastPublicLine(entries: readonly PublicEntry[]): string {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (!e) continue;
    if (e.kind === "agent" || e.kind === "user")
      return withoutVis(e.text).split("\n")[0]?.slice(0, 120) ?? "";
    if (e.kind === "task") return `${e.title}`.slice(0, 120);
  }
  return "";
}

export function summarize(rt: Runtime, slug: string): AgentSummary {
  const record = rt.store.require(slug);
  const entries = rt.store.view(slug);
  const tasks = record.tasks.tasks;
  const newest = entries[entries.length - 1];
  const readNum = chatNum(record.agent.readCursor);
  const unread = entries.some(
    (e) =>
      chatNum(e.id) > readNum &&
      (e.kind === "agent" ||
        (e.kind === "task" &&
          (e.event === "result" || e.event === "review" || e.event === "needs_you"))),
  );
  return {
    slug,
    name: record.agent.name,
    lastLine: lastPublicLine(entries),
    running: tasks.filter(
      (t) => t.state === "running" || t.state === "starting" || t.state === "queued",
    ).length,
    needsYou: tasks.filter((t) => t.state === "needs_you").length,
    unread: unread && !!newest,
    archived: record.agent.archivedAt !== null,
    working: rt.working.has(slug),
    hasFrontDesk: record.agent.frontDesk.threadId !== null,
    sectionId: record.agent.sectionId ?? null,
    order: record.agent.order ?? 0,
    avatar: record.agent.avatar ?? null,
    defaultModel: {
      providerId: rt.settings.frontDeskProvider,
      model: rt.deskModel(slug, null).model,
      reasoningLevel: rt.deskModel(slug, null).reasoning,
    },
    role: rt.roleLine(slug),
  };
}

export function listAgents(rt: Runtime): AgentSummary[] {
  return rt.store.slugs().map((s) => summarize(rt, s));
}

export async function createAgent(
  rt: Runtime,
  input: { name: string; role: string; bindings: Binding[]; sectionId?: string | null },
): Promise<AgentSummary> {
  const name = input.name.trim();
  if (!name) throw new Error("An agent needs a name.");
  let slug = slugify(name);
  for (let i = 2; rt.store.get(slug); i++) slug = `${slugify(name)}-${i}`;
  const identity = input.role.trim() ? `${input.role.trim()}\n` : "";
  if (charCount(identity) > FILE_LIMITS.identity)
    throw new Error(
      `The instructions are too long: ${charCount(identity)} of ${FILE_LIMITS.identity} characters.`,
    );
  const agent: AgentJson = newAgentJson({
    slug,
    name,
    bindings: input.bindings.map((b) => ({ ...b, note: b.note ?? "" })),
    order: rt.store.slugs().length + 1,
    sectionId: input.sectionId ?? null,
  });

  await rt.store.create(agent, identity);
  await rt.rebuildSeed(slug);
  rt.signal(slug, "created");
  return summarize(rt, slug);
}

export async function updateAgent(
  rt: Runtime,
  input: { slug: string; name?: string | undefined; bindings?: Binding[] | undefined },
): Promise<AgentSummary> {
  return rt.store.run(input.slug, async () => {
    const record = rt.store.require(input.slug);
    if (input.name?.trim()) record.agent.name = input.name.trim();
    if (input.bindings) record.agent.bindings = input.bindings;
    await rt.store.saveAgent(input.slug);
    await rt.rebuildSeed(input.slug);
    rt.signal(input.slug, "updated");
    return summarize(rt, input.slug);
  });
}

export async function archiveAgent(
  rt: Runtime,
  slug: string,
): Promise<{ archived: boolean; kept: Array<{ title: string; path: string; reason: string }> }> {
  return rt.store.run(slug, async () => {
    const record = rt.store.require(slug);
    const live = record.tasks.tasks.filter(
      (t) =>
        t.state === "running" ||
        t.state === "starting" ||
        (t.state === "needs_you" && t.needsYou?.interactionId),
    );
    if (live.length) throw new Error("Some work is still running; stop it first.");
    // Queued work never started; it stops with the agent (no thread exists).
    for (const t of record.tasks.tasks.filter((x) => x.state === "queued" && !x.threadId)) {
      t.state = "stopped";
      t.finishedAt = new Date().toISOString();
      await rt.append(slug, {
        kind: "task",
        task: t.ref,
        thread: null,
        event: "stopped",
        title: t.title,
        model: t.modelLabel,
        eventKey: `${t.ref}:${t.revision}:stopped-archive`,
      });
    }
    // Mark archived before the cascade: children archived with the front desk
    // trigger onThreadGone → drain, which must not start anything.
    record.agent.archivedAt = new Date().toISOString();
    await rt.store.saveTasks(slug);
    await rt.store.saveAgent(slug);
    const kept: Array<{ title: string; path: string; reason: string }> = [];
    const fd = record.agent.frontDesk.threadId;
    if (fd) {
      const desc = await rt.sdk.threads.experimental_listDescendants({
        threadIds: [fd],
        includeHidden: true,
      });
      const ids = desc.threads.find((t) => t.threadId === fd)?.descendantIds ?? [];
      for (const id of ids) {
        const check = await archiveCheck(rt, id);
        if (!check.ok) {
          let title = "a workspace";
          try {
            title = (await rt.sdk.threads.get({ threadId: id })).title ?? title;
          } catch {
            // keep default
          }
          kept.push({ title, path: check.path ?? "", reason: check.reason });
        }
      }
      if (kept.length === 0) {
        try {
          await rt.sdk.threads.archive({ threadId: fd });
        } catch (err) {
          kept.push({
            title: "agent threads",
            path: "",
            reason: `could not archive: ${errMessage(err)}`,
          });
        }
      }
    }
    record.agent.archivedAt = new Date().toISOString();
    await rt.store.saveAgent(slug);
    await rt.store.appendLog(
      slug,
      `agent archived${kept.length ? ` (kept ${kept.length} workspace(s))` : ""}`,
    );
    rt.signal(slug, "archived");
    return { archived: true, kept };
  });
}

export async function unarchiveAgent(rt: Runtime, slug: string): Promise<AgentSummary> {
  return rt.store.run(slug, async () => {
    rt.store.require(slug).agent.archivedAt = null;
    await rt.store.saveAgent(slug);
    rt.signal(slug, "unarchived");
    return summarize(rt, slug);
  });
}

export function chatList(
  rt: Runtime,
  input: {
    slug: string;
    before?: string | undefined;
    around?: string | undefined;
    after?: string | undefined;
    limit: number;
  },
): {
  entries: PublicEntry[];
  hasMore: boolean;
  hasNewer: boolean;
  working: boolean;
  starred: string[];
} {
  const all = rt.store.view(input.slug);
  let start: number;
  let stop: number;
  const at = (id: string | undefined) => (id ? all.findIndex((e) => e.id === id) : -1);
  if (input.around && at(input.around) >= 0) {
    // v3 10.3: a window centred on an older entry.
    const i = at(input.around);
    start = Math.max(0, i - Math.floor(input.limit / 2));
    stop = Math.min(all.length, start + input.limit);
    start = Math.max(0, stop - input.limit);
  } else if (input.after && at(input.after) >= 0) {
    start = at(input.after) + 1;
    stop = Math.min(all.length, start + input.limit);
  } else {
    const end = input.before ? at(input.before) : all.length;
    stop = end < 0 ? all.length : end;
    start = Math.max(0, stop - input.limit);
  }
  return {
    entries: all.slice(start, stop),
    hasMore: start > 0,
    hasNewer: stop < all.length,
    working: rt.working.has(input.slug),
    starred: rt.store.require(input.slug).starred.items.map((i) => i.key),
  };
}

export interface TaskView {
  ref: string;
  title: string;
  state: Task["state"];
  kind: Task["kind"];
  modelLabel: string;
  whereLabel: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  needsType: string | null;
  needsText: string | null;
  threadId: string | null;
  interactionId: string | null;
  open: boolean;
}

export function whereLabel(t: Task, projectName: (id: string) => string | null): string {
  switch (t.where.mode) {
    case "scratch":
      return "scratch workspace";
    case "read":
      return `reads ${scrub(t.where.path)}`;
    case "edit":
      return `edits ${projectName(t.where.projectId) ?? "a project"}${t.where.branch ? ` (${t.where.branch})` : ""}`;
    case "reuse":
      return "continues an existing workspace";
  }
}

export function tasksList(rt: Runtime, slug: string): TaskView[] {
  return rt.store.require(slug).tasks.tasks.map((t) => ({
    ref: t.ref,
    title: t.title,
    state: t.state,
    kind: t.kind,
    modelLabel: t.modelLabel,
    whereLabel: whereLabel(t, (id) => rt.projectName(id)),
    createdAt: t.createdAt,
    startedAt: t.startedAt,
    finishedAt: t.finishedAt,
    needsType: t.needsYou?.type ?? null,
    needsText: t.needsYou?.text ?? null,
    threadId: t.threadId,
    interactionId: t.needsYou?.interactionId ?? null,
    open: OPEN_STATES.includes(t.state),
  }));
}

export async function filesRead(
  rt: Runtime,
  slug: string,
  file: AgentFile,
): Promise<{ content: string; sha256: string }> {
  const content = await rt.store.readFileText(slug, file);
  return { content, sha256: sha256(content) };
}

export async function filesWrite(
  rt: Runtime,
  input: { slug: string; file: AgentFile; content: string; expectedSha256: string },
): Promise<{ sha256: string } | { conflict: true; currentSha256: string }> {
  return rt.store.run(input.slug, async () => {
    const current = await rt.store.readFileText(input.slug, input.file);
    const currentSha = sha256(current);
    if (currentSha !== input.expectedSha256)
      return { conflict: true as const, currentSha256: currentSha };
    const sha = await rt.store.writeFileText(input.slug, input.file, input.content);
    await rt.rebuildSeed(input.slug);
    rt.signal(input.slug, "files");
    return { sha256: sha };
  });
}

export async function markRead(rt: Runtime, slug: string, entryId: string): Promise<void> {
  await rt.store.run(slug, async () => {
    const agent = rt.store.require(slug).agent;
    if (chatNum(entryId) > chatNum(agent.readCursor)) {
      agent.readCursor = entryId;
      await rt.store.saveAgent(slug);
      rt.signal(slug, "read");
    }
  });
}

export async function frontDeskRetry(rt: Runtime, slug: string): Promise<void> {
  await rt.retryFrontDesk(slug);
}

export function openTaskCount(rt: Runtime, slug: string): number {
  return rt.store.require(slug).tasks.tasks.filter((t) => OPEN_STATES.includes(t.state)).length;
}
