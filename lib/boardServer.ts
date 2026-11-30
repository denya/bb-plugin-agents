// Server side of the board: which board, its files, its agents' tasks and the
// live state of their threads; and the answer the user gives on a card.

import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  type AgentTasks,
  type BoardView,
  buildBoard,
  devDir,
  readBacklog,
  type ThreadInfo,
  threadIdsFor,
  withAnswer,
} from "./board.ts";
import {
  BOARDS_KEY,
  type BoardConfig,
  boardConfigsSchema,
  checkConfigs,
  defaultConfigs,
} from "./boardConfig.ts";
import { pluginSourceDir } from "./presets.ts";
import type { Runtime } from "./runtime.ts";
import { tellTask } from "./tasks.ts";

function liveAgents(rt: Runtime): AgentTasks[] {
  return rt.store
    .slugs()
    .map((s) => rt.store.require(s))
    .filter((r) => r.agent.archivedAt === null)
    .map((r) => ({ slug: r.agent.slug, name: r.agent.name, tasks: r.tasks.tasks }));
}

export async function boardConfigs(rt: Runtime): Promise<BoardConfig[]> {
  const saved = boardConfigsSchema.safeParse(await rt.bb.storage.kv.get(BOARDS_KEY));
  if (saved.success) return saved.data;
  return defaultConfigs(devDir(pluginSourceDir()), rt.store.slugs(), "Agents plugin");
}

export async function saveBoardConfigs(rt: Runtime, list: BoardConfig[]): Promise<BoardConfig[]> {
  const checked = checkConfigs(list);
  await rt.bb.storage.kv.set(BOARDS_KEY, checked);
  return checked;
}

async function threadInfos(rt: Runtime, ids: string[]): Promise<Map<string, ThreadInfo>> {
  const out = new Map<string, ThreadInfo>();
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const list = await rt.sdk.threads
      .list({ threadIds: chunk, limit: chunk.length, includeHidden: true })
      .catch(() => []);
    for (const t of list)
      out.set(t.id, {
        status: t.status,
        updatedAt: t.updatedAt,
        pending: t.hasPendingInteraction,
      });
  }
  return out;
}

export async function boardGet(rt: Runtime, id: string | null): Promise<BoardView> {
  const configs = await boardConfigs(rt);
  const config = configs.find((b) => b.id === id) ?? configs[0];
  if (!config) throw new Error("No board.");
  const all = liveAgents(rt);
  // Sandbox agents are tests: only a board that names them shows them.
  const agents = config.agents.length
    ? all.filter((a) => config.agents.includes(a.slug))
    : all.filter((a) => !a.slug.startsWith("sandbox"));
  const files = readBacklog(config.backlog);
  const threads = await threadInfos(rt, threadIdsFor(files.backlogMd, agents));
  return buildBoard({
    board: {
      id: config.id,
      name: config.name,
      backlogPath: config.backlog,
      lead: config.lead,
      builder: config.builder,
      designer: config.designer,
    },
    boards: configs.map((b) => ({ id: b.id, name: b.name })),
    ...files,
    agents,
    all: all.map(({ slug, name }) => ({ slug, name })),
    threads,
  });
}

/**
 * The user's answer on a card. The card is looked up again on the server; the
 * page sends only its key. A worker's question goes into the worker's thread
 * as a follow-up; a backlog decision goes to the waiting agent's chat as the
 * user's own message, and is noted under the entry.
 */
export async function boardAnswer(
  rt: Runtime,
  input: { board: string; key: string; text: string },
): Promise<{ sentTo: "thread" | "chat"; slug: string; threadId: string | null }> {
  const view = await boardGet(rt, input.board);
  const card = view.cards.find((c) => c.key === input.key);
  if (!card?.ask) throw new Error("That card no longer waits on you; reload the board.");
  const ask = card.ask;
  if (ask.target === "none" || !ask.whoSlug)
    throw new Error("Answer this one in its thread: it needs BB's own prompt.");
  const slug = ask.whoSlug;
  const all = liveAgents(rt);
  const findTask = (threadId: string | null) =>
    threadId
      ? all
          .find((a) => a.slug === slug)
          ?.tasks.find((t) => t.threadId === threadId && !["closed", "stopped"].includes(t.state))
      : undefined;
  if (ask.target === "thread") {
    const task = card.source === "task" ? findTask(card.openThread) : findTask(ask.threadId);
    if (task) {
      await rt.store.run(slug, () =>
        tellTask(rt, slug, { ref: task.ref, message: input.text, mode: "queue" }),
      );
      if (card.source === "backlog") noteAnswer(view, card.id, card.key, input.text);
      return { sentTo: "thread", slug, threadId: task.threadId };
    }
  }
  const lines = [`Board · ${card.id} «${card.title}»`];
  if (ask.question) lines.push(`Вопрос: ${ask.question}`);
  if (ask.threadId) lines.push(`Тред: ${ask.threadId}`);
  lines.push("", `Ответ: ${input.text}`);
  await rt.chatSend(slug, {
    clientKey: `ck_${randomBytes(8).toString("hex")}`,
    text: lines.join("\n"),
    attachments: [],
    replyTo: null,
    sender: { kind: "user" },
  });
  if (card.source === "backlog") noteAnswer(view, card.id, card.key, input.text);
  return { sentTo: "chat", slug, threadId: null };
}

/** «Answer (Board, …)» under the entry, so the card leaves «Waiting on you». */
function noteAnswer(view: BoardView, id: string, key: string, text: string): void {
  const path = view.board.backlogPath;
  if (!path) return;
  const index = Number(key.split("#")[1]);
  try {
    const md = readFileSync(path, "utf8");
    const next = withAnswer(md, id, index, text, new Date());
    if (next === null) return;
    const tmp = `${path}.board-${process.pid}.tmp`;
    writeFileSync(tmp, next);
    renameSync(tmp, path);
  } catch {
    // The answer itself went out; the note is a convenience.
  }
}
