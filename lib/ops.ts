// Agent-level operations shared by RPC (page) and CLI.

import { randomBytes } from "node:crypto";
import { withUnsent } from "./after.ts";
import { buildAgentCard } from "./agentCard.ts";
import { readSkillRef, refreshSkillRefs, withoutSkill, withSkill } from "./agentSkills.ts";
import { markMissing } from "./artifacts.ts";
import { clearAvatar, decodeDataUrl, isSingleEmoji, writeAvatar } from "./avatar.ts";
import { type Activity, activityOf } from "./bindings.ts";
import { markCarried } from "./chatReturn.ts";
import { circleDecision, reachable } from "./circles.ts";
import { delegatesOf, superDelegatesOf } from "./delegate.ts";
import { type HouseWorks, houseWorks } from "./houseWorks.ts";
import { sha256, slugify } from "./ids.ts";
import { CHAT_LABELS } from "./language.ts";
import { alignSync } from "./notes.ts";
import { answerLink, answerPage } from "./oneAnswer.ts";
import { answeredAsks, cardResult, markSuperseded } from "./peerLine.ts";
import { plainLine } from "./plainLine.ts";
import { findPreset, isOwnCheckout, pluginSourceDir } from "./presets.ts";
import { hasDecision } from "./probeClassify.ts";
import { cachedProbes } from "./probes.ts";
import { isProgress } from "./reply.ts";
import { withReplyChain } from "./replyChain.ts";
import { takeBack } from "./route.ts";
import { AGENTS_ROOT_DENY, errMessage, isSandbox, type Runtime } from "./runtime.ts";
import { saysNothing } from "./saysNothing.ts";
import { scrub } from "./scrub.ts";
import { newAgentJson } from "./store.ts";
import { stopUnstarted } from "./taskLife.ts";
import { APPROVAL_WAIT_MS, archiveCheck, resolveModel } from "./tasks.ts";
import { splitResultDetails } from "./turns.ts";
import {
  type AgentFile,
  type AgentJson,
  type AgentSkill,
  type Binding,
  charCount,
  type ExchangeItem,
  FILE_LIMITS,
  NOTES_LIMIT_RANGE,
  OPEN_STATES,
  type PublicEntry,
  SECTION_NAME_MAX,
  type Section,
  type Task,
  type TaskEntry,
  type WorkerModel,
} from "./types.ts";
import {
  advanceRead,
  type ReadState,
  readAll,
  type UnreadSummary,
  unreadSummary,
} from "./unread.ts";
import { shownResult } from "./verdictLine.ts";
import { withoutVis } from "./vis.ts";
import { asksOfAgent, type WaitingItem, waitingOfAgent } from "./waiting.ts";

export interface AgentSummary {
  slug: string;
  name: string;
  lastLine: string;
  /** AGT-636: who wrote lastLine; null when it is no message (nothing yet, or «Working on …»). */
  previewFrom: "user" | "agent" | null;
  /** When the entry behind lastLine was written; null for an empty chat. */
  lastAt: string | null;
  /** When the agent last returned substantive completed work to another agent. */
  lastWorkCompletedAt: string | null;
  running: number;
  /** What waits on the user (lib/waiting.ts); needsYou is its length. */
  needsYou: number;
  waiting: WaitingItem[];
  /** Plain questions of the work not answered yet (lib/waiting.ts asksOfAgent). */
  asks: number;
  /** The newest such question, one line; null when none. */
  askLine: string | null;
  unread: boolean;
  /** Unread entries in the agent's chat (lib/unread.ts); 0 when unread is false. */
  unreadCount: number;
  archived: boolean;
  /** AGT-133: the emergency pause is on for this agent (its own switch). */
  paused: boolean;
  working: boolean;
  hasFrontDesk: boolean;
  sectionId: string | null;
  order: number;
  avatar: AgentJson["avatar"];
  defaultModel: { providerId: string; model: string; reasoningLevel: string };
  /** The agent has its own model (agent.json model), not the plugin default. */
  ownModel: boolean;
  defaultModelWhy: string | null;
  /** AGT-310: the model its workers run on: its own, or the plugin default worker model. */
  workerModel: { providerId: string; model: string; reasoningLevel: string };
  /** AGT-308: the agent's own parallel-worker limit (null = plugin default) and the one in force. */
  maxWorkers: number | null;
  workerLimit: number;
  /** AGT-310: the agent has its own worker model (agent.json workerModel). */
  ownWorkerModel: boolean;
  hindsightSync: boolean;
  hindsightTags: string[];
  /** What the avatar shows. */
  activity: Activity;
  mayAsk: boolean;
  mayBeAsked: boolean;
  /** A test agent: a `sandbox…` slug or the quiet-test flag (AGT-37). */
  testAgent: boolean;
  /** Agents whose requests count as the user's for technical work (lib/delegate.ts). */
  delegates: string[];
  /** The delegates with super-rights (owner 02.12; lib/delegate.ts). */
  superDelegates: string[];
  role: string;
  bindings: Array<{
    projectId?: string;
    path?: string;
    note: string;
    write?: boolean;
    label: string;
  }>;
  /** Routines that are on (not paused, blocked or spent), for the header button. */
  routines: number;
  /** Skills of this agent (lib/agentSkills.ts). */
  skills: AgentSkill[];
}

function shownText(text: string): string {
  // AGT-564: «VERDICT: question» is protocol between agents, as in the chat.
  return withoutVis(shownResult(text).text).replace(
    /^[ \t]*(?:\[\[silent\]\]|::task\{[^\n]*\})[ \t]*$/gim,
    "",
  );
}

export interface Preview {
  line: string;
  at: string | null;
  /** Who wrote it; null when the line is not a message of the chat. */
  from: "user" | "agent" | null;
}

/** The first line as shown that is not only a word for «nothing» (`**null**`, a lone dash). */
function spokenLine(text: string): string {
  for (const l of text.split("\n")) {
    const line = plainLine(l);
    if (!saysNothing(line)) return line;
  }
  return "";
}

/**
 * AGT-636 (the owner, 23.12): the line of an entry an agent's row may show: the user's
 * own message, or a message to the user (a reply, how a work ended). Never a card, a
 * status line, talk between agents, the copy of a routed message's answer (`link`) or a
 * word that only says «nothing».
 */
function messageLine(e: PublicEntry): string {
  if (e.kind === "user") {
    if (e.sender.kind !== "user") return "";
    const text = spokenLine(withoutVis(e.workPick?.text ?? e.text ?? ""));
    return text || (e.attachments ?? []).map((a) => a.name).join(", ");
  }
  if ((e.kind !== "agent" && e.kind !== "task") || e.audience === "internal" || e.choice) return "";
  if (e.kind === "agent") {
    // A line about an approval card is out of date once the card is settled.
    if (e.answers || isProgress(e) || (e.aboutCard && e.cardOutcome)) return "";
  } else if (
    !["result", "review", "failed"].includes(e.event) ||
    e.cardId ||
    e.link ||
    e.returnedTo ||
    e.compact
  )
    return "";
  const text = shownText(splitResultDetails(e.text ?? "").text);
  if (e.kind === "task") return spokenLine(text);
  // The plugin's own progress lines beside a finding: the finding is the message.
  const said = text.split("\n").filter((l) => !isProgress({ text: l }));
  return spokenLine(said.join("\n"));
}

/** The newest message the user wrote or got in this chat, as one line. */
export function lastPublic(
  entries: readonly PublicEntry[],
  workingTitle = "",
  started = true,
): Preview {
  const foldedReplies = answeredAsks(entries);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (!e || foldedReplies.has(e.id)) continue;
    const line = messageLine(e);
    if (line) return { line, at: e.ts, from: e.kind === "user" ? "user" : "agent" };
  }
  if (!workingTitle) return { line: "", at: null, from: null };
  const label = started ? CHAT_LABELS.workingOn : CHAT_LABELS.waitingToStart;
  return { line: plainLine(label(workingTitle)), at: null, from: null };
}

function lastWorkCompleted(entries: readonly PublicEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (
      entry?.kind === "task" &&
      (entry.event === "result" || entry.event === "review") &&
      entry.returnedTo &&
      !entry.cardId &&
      plainLine(shownText(splitResultDetails(entry.text ?? "").text))
    )
      return entry.ts;
  }
  return null;
}

export function summarize(rt: Runtime, slug: string): AgentSummary {
  const record = rt.store.require(slug);
  const entries = rt.store.view(slug);
  const tasks = record.tasks.tasks;
  const newest = entries[entries.length - 1];
  const read = readStateOf(record.agent);
  const unreadCount = newest ? unreadSummary(entries, read).count : 0;
  const waiting = waitingOfAgent(record.agent, tasks, entries);
  const asks = asksOfAgent(tasks);
  const running = tasks.filter(
    (t) => t.state === "running" || t.state === "starting" || t.state === "queued",
  );
  // AGT-579: work that only waits is not what the agent works on.
  const started = running.filter((t) => t.state !== "queued").at(-1);
  const last = lastPublic(entries, plainLine((started ?? running.at(-1))?.title ?? ""), !!started);
  return {
    slug,
    name: record.agent.name,
    lastLine: last.line,
    previewFrom: last.from,
    lastAt: last.at,
    lastWorkCompletedAt: lastWorkCompleted(entries),
    running: running.length,
    needsYou: waiting.length,
    waiting,
    asks: asks.length,
    askLine: asks.at(-1)?.text ? plainLine(shownText(asks.at(-1)?.text ?? "")) : null,
    unread: unreadCount > 0,
    unreadCount,
    archived: record.agent.archivedAt !== null,
    paused: !!record.agent.pausedAt,
    working: rt.working.has(slug),
    hasFrontDesk: record.agent.frontDesk.threadId !== null,
    sectionId: record.agent.sectionId ?? null,
    order: record.agent.order ?? 0,
    avatar: record.agent.avatar ?? null,
    defaultModel: defaultModelOf(rt, record.agent),
    role: rt.roleLine(slug),
    ownModel: record.agent.model !== null,
    defaultModelWhy:
      record.agent.model || rt.deskError || rt.deskFromSettings
        ? null
        : rt.settings.frontDeskProvider === "codex"
          ? "Claude Code was unavailable when BB chose this default."
          : "BB chose the default model of the first available provider.",
    workerModel: workerModelOf(rt, record.agent),
    ownWorkerModel: !!record.agent.workerModel,
    maxWorkers: record.agent.maxWorkers ?? null,
    workerLimit: rt.maxWorkersFor(slug),
    hindsightSync: record.agent.hindsightSync,
    activity: activityOf(rt, slug),
    mayAsk: record.agent.mayAsk !== false,
    mayBeAsked: record.agent.mayBeAsked !== false,
    testAgent: isSandbox(slug, record),
    delegates: delegatesOf(rt, slug),
    superDelegates: superDelegatesOf(rt, slug),
    hindsightTags: record.agent.hindsightTags,
    bindings: record.agent.bindings.map((b) => ({
      ...b,
      label: b.projectId ? (rt.projectName(b.projectId) ?? "A project") : (b.path ?? ""),
    })),
    routines: record.routines.routines.filter((r) => r.paused === null).length,
    skills: record.agent.skills ?? [],
  };
}

export function listAgents(rt: Runtime): AgentSummary[] {
  return rt.store.slugs().map((s) => summarize(rt, s));
}

/** AGT-611: the overview's list of work across agents. A read. */
export async function houseRead(rt: Runtime, now = Date.now()): Promise<HouseWorks> {
  const agents = await Promise.all(
    rt.store.slugs().map(async (slug) => {
      const rec = rt.store.require(slug);
      const archived = !!rec.agent.archivedAt;
      const sandbox = isSandbox(slug, rec);
      return {
        slug,
        name: rec.agent.name,
        archived,
        sandbox,
        tasks: rec.tasks.tasks,
        entries: rt.store.view(slug),
        choices: rec.exchanges.choices ?? [],
        runCauses: new Map(rec.routines.runs.map((r) => [r.id, r.cause])),
        slotsFull: rt.liveCount(slug) >= rt.maxWorkersFor(slug),
        activity: archived || sandbox ? new Map<string, number>() : await rt.lastActivity(slug),
      };
    }),
  );
  return houseWorks(agents, now, { approvalMs: APPROVAL_WAIT_MS });
}

/** works.list for its caller: the page (a client of BB), never another plugin. */
export function worksList(
  rt: Runtime,
  caller: { readonly kind: "client" | "plugin"; readonly pluginId?: string },
): Promise<HouseWorks> {
  if (caller.kind !== "client") throw new Error("The list of work is for the Agents page only.");
  return houseRead(rt);
}

/** The owner can open About; an agent can only read a card it can reach. */
export function agentCard(rt: Runtime, target: string, from?: string) {
  const record = rt.store.get(target);
  const caller = from ? rt.store.get(from)?.agent : undefined;
  if (
    !record ||
    record.agent.archivedAt ||
    (from &&
      (!caller ||
        isSandbox(from, rt.store.get(from)) !== isSandbox(target, record) ||
        (from !== target && !reachable(circleDecision(rt, caller, record.agent)))))
  )
    return null;
  return buildAgentCard(
    {
      who: rt.roleLine(target),
      routines: record.routines.routines,
      tasks: record.tasks.tasks,
      requests: rt.store.slugs().flatMap((asker) =>
        rt.store
          .require(asker)
          .exchanges.items.filter((item) => item.to === target)
          .map((item) => ({ asker, item })),
      ),
    },
    (slug) => rt.store.get(slug)?.agent.name ?? slug,
  );
}

export async function createAgent(
  rt: Runtime,
  input: {
    name: string;
    role: string;
    bindings: Binding[];
    sectionId?: string | null;
    preset?: string | null;
  },
  pluginSourceFrom?: string,
): Promise<AgentSummary> {
  const preset = input.preset ? findPreset(input.preset) : undefined;
  if (input.preset && !preset) throw new Error(`No preset "${input.preset}".`);
  const name = input.name.trim() || preset?.name || "";
  if (!name) throw new Error("An agent needs a name.");
  let slug = slugify(name);
  for (let i = 2; rt.store.taken(slug); i++) slug = `${slugify(name)}-${i}`;
  rt.store.reserved.add(slug);
  try {
    return await createReserved(rt, input, preset, name, slug, pluginSourceFrom);
  } finally {
    rt.store.reserved.delete(slug);
  }
}

async function createReserved(
  rt: Runtime,
  input: Parameters<typeof createAgent>[1],
  preset: ReturnType<typeof findPreset>,
  name: string,
  slug: string,
  pluginSourceFrom?: string,
): Promise<AgentSummary> {
  const role = input.role.trim() || preset?.identity.trim() || "";
  const identity = role ? `${role}\n` : "";
  const bindings = input.bindings.map((b) => ({ ...b, note: b.note ?? "" }));
  const found = preset?.bindPluginSource ? pluginSourceDir(pluginSourceFrom) : null;
  const source = found && isOwnCheckout(found) ? found : null;
  if (source && !bindings.some((b) => b.path === source))
    bindings.push({ path: source, note: "The plugin's source checkout" });
  if (charCount(identity) > FILE_LIMITS.identity)
    throw new Error(
      `The instructions are too long: ${charCount(identity)} of ${FILE_LIMITS.identity} characters.`,
    );
  const agent: AgentJson = newAgentJson({
    slug,
    name,
    bindings,
    order: rt.store.slugs().length + 1,
    sectionId:
      input.sectionId && rt.store.sections.sections.some((x) => x.id === input.sectionId)
        ? input.sectionId
        : null,
  });

  // Shared memory on by default when it is configured; sandbox agents never.
  agent.hindsightSync = rt.memoryOn(slug);
  // Owner 02.12: the user's standing super delegates for new agents (setting).
  const supers = superDelegatesForNew(rt, slug);
  if (supers.length) {
    agent.delegates = supers;
    agent.superDelegates = supers;
  }
  if (preset && isSingleEmoji(preset.emoji)) agent.avatar = { kind: "emoji", value: preset.emoji };
  await rt.store.create(agent, identity);
  await rt.rebuildSeed(slug);
  rt.signal(slug, "created");
  return summarize(rt, slug);
}

/**
 * Owner 02.12: the agents named in the superDelegatesForNew setting that exist
 * and are not archived, as slugs (at most 10); never the new agent itself.
 */
export function superDelegatesForNew(rt: Runtime, slug: string): string[] {
  const out: string[] = [];
  for (const name of (rt.settings.superDelegatesForNew ?? "").split(",")) {
    const q = name.trim().toLowerCase();
    if (!q) continue;
    const hit = rt.store
      .slugs()
      .find((s) => s === q || rt.store.get(s)?.agent.name.trim().toLowerCase() === q);
    if (!hit || hit === slug || rt.store.get(hit)?.agent.archivedAt || out.includes(hit)) continue;
    out.push(hit);
  }
  return out.slice(0, 10);
}

export interface AgentUpdate {
  slug: string;
  name?: string | undefined;
  bindings?: Binding[] | undefined;
  sectionId?: string | null | undefined;
  emoji?: string | null | undefined;
  model?: { provider?: string; model: string; reasoning: string } | null | undefined;
  /** AGT-310: the agent's worker model; null = the plugin default. */
  workerModel?: { provider?: string; model: string; reasoning?: string } | null | undefined;
  /** AGT-308: parallel workers 1–10; null = the plugin default. */
  maxWorkers?: number | null | undefined;
  hindsightTags?: string[] | undefined;
  hindsightSync?: boolean | undefined;
  mayAsk?: boolean | undefined;
  mayBeAsked?: boolean | undefined;
  /** AGT-37: a quiet test agent (no pushes, no shared memory, asks test agents only). */
  quietTest?: boolean | undefined;
  /** Delegate agents (slugs); [] clears. */
  delegates?: string[] | undefined;
  /**
   * Owner 02.12: super delegates (slugs); [] clears. Each is also made a
   * delegate; a delegate dropped from `delegates` loses super-rights too.
   */
  superDelegates?: string[] | undefined;
  /** B-221: area keys this agent owns; [] clears. One owner per key. */
  /** B-207: the notes limit in characters; null goes back to the default. */
  notesLimit?: number | null | undefined;
  /** Stored, no longer read: every agent may keep health facts (lib/sensitive.ts). */
}

/** The agent's front-desk model: its own, else the plugin setting. */
function defaultModelOf(
  rt: Runtime,
  a: AgentJson,
): { providerId: string; model: string; reasoningLevel: string } {
  if (a.model)
    return {
      providerId: a.model.provider || rt.settings.frontDeskProvider,
      model: a.model.model,
      reasoningLevel: a.model.reasoning,
    };
  return {
    providerId: rt.settings.frontDeskProvider,
    model: rt.settings.frontDeskModel,
    reasoningLevel: rt.settings.frontDeskReasoning,
  };
}

/** AGT-310: the model the agent's workers run on, without routing rows or picks. */
export function workerModelOf(
  rt: Runtime,
  a: AgentJson,
): { providerId: string; model: string; reasoningLevel: string } {
  if (a.workerModel)
    return {
      providerId: a.workerModel.provider,
      model: a.workerModel.model,
      reasoningLevel: a.workerModel.reasoning,
    };
  return {
    providerId: rt.settings.defaultWorkerProvider,
    model: rt.settings.defaultWorkerModel,
    reasoningLevel: rt.settings.defaultWorkerReasoning,
  };
}

/**
 * AGT-310 (R17): a worker model is checked as a start would resolve it (catalog
 * and reasoning level); an unknown one is an error, never saved. A model-only
 * value finds its provider in the catalogs.
 */
export async function checkWorkerModel(
  rt: Runtime,
  wm: { provider?: string; model: string; reasoning?: string },
): Promise<WorkerModel> {
  if (!wm.model.trim()) throw new Error("Name a worker model.");
  const choice = await resolveModel(rt, {
    kind: "text",
    provider: wm.provider?.trim() || undefined,
    model: wm.model.trim(),
    reasoning: wm.reasoning?.trim() || undefined,
    where: { mode: "scratch" },
  });
  if ("error" in choice) throw new Error(choice.error);
  return {
    provider: choice.provider,
    model: choice.model,
    reasoning: wm.reasoning?.trim() || choice.defaultReasoning || "",
  };
}

/**
 * B-222: the agent named in the sinkAgent setting gets the outcomes of
 * requests whose asker is gone; while it is the sink it stays askable and
 * cannot be archived (spec agent-request-fsm §4).
 */
export function sinkRefusal(rt: Runtime, slug: string): string | null {
  const sink = rt.settings.sinkAgent?.trim().toLowerCase();
  if (!sink) return null;
  const a = rt.store.get(slug)?.agent;
  if (!a || (slug !== sink && a.name.toLowerCase() !== sink)) return null;
  return `«${a.name}» gets the outcomes of requests whose asker is gone (the setting «Agent for orphaned request outcomes»). Name another agent there, or clear it, first.`;
}

export async function updateAgent(rt: Runtime, input: AgentUpdate): Promise<AgentSummary> {
  return rt.store.run(input.slug, async () => {
    const record = rt.store.require(input.slug);
    const a = record.agent;
    // Every check comes before the first change, so a refused update changes nothing.
    if (
      input.sectionId !== undefined &&
      input.sectionId !== null &&
      !rt.store.sections.sections.some((x) => x.id === input.sectionId)
    )
      throw new Error("No such section.");
    if (input.emoji && !isSingleEmoji(input.emoji)) throw new Error("Choose one emoji.");
    if (
      input.notesLimit !== undefined &&
      input.notesLimit !== null &&
      (!Number.isInteger(input.notesLimit) ||
        input.notesLimit < NOTES_LIMIT_RANGE.min ||
        input.notesLimit > NOTES_LIMIT_RANGE.max)
    )
      throw new Error(
        `The notes limit is a whole number of characters from ${NOTES_LIMIT_RANGE.min} to ${NOTES_LIMIT_RANGE.max}.`,
      );
    if (input.mayBeAsked === false) {
      const sink = sinkRefusal(rt, input.slug);
      if (sink) throw new Error(sink);
    }
    const badTag = input.hindsightTags?.find((t) => !/^[a-z-]+:[a-z0-9-]+$/.test(t));
    if (badTag) throw new Error(`Tag "${badTag}" must look like topic:name.`);
    // PRINCIPLES 15: the agent's front-desk model is checked against BB's catalog.
    const model = input.model
      ? await rt.validatePick({
          providerId: input.model.provider || rt.settings.frontDeskProvider,
          model: input.model.model,
          reasoningLevel: input.model.reasoning,
        })
      : input.model;
    const workerModel = input.workerModel
      ? await checkWorkerModel(rt, input.workerModel)
      : input.workerModel;
    let seedChanged = false;
    if (input.name?.trim() && input.name.trim() !== a.name) {
      a.name = input.name.trim();
      seedChanged = true;
    }
    if (input.bindings) {
      a.bindings = input.bindings;
      seedChanged = true;
    }
    if (input.sectionId !== undefined) a.sectionId = input.sectionId;
    if (input.emoji !== undefined) {
      if (input.emoji === null) {
        if (a.avatar?.kind === "emoji") a.avatar = null;
      } else {
        if (a.avatar?.kind === "image") await clearAvatar(rt.store.dir(input.slug), a);
        a.avatar = { kind: "emoji", value: input.emoji };
      }
    }
    if (model !== undefined)
      a.model = model
        ? { provider: model.provider, model: model.model, reasoning: model.reasoning }
        : null;
    if (
      workerModel !== undefined &&
      JSON.stringify(workerModel) !== JSON.stringify(a.workerModel)
    ) {
      // AGT-437: the per-turn state names it; the seed does not, so no context reset.
      a.workerModel = workerModel;
    }
    if (input.hindsightTags !== undefined) {
      a.hindsightTags = input.hindsightTags.slice(0, 5);
    }
    let limitChanged = false;
    if (input.maxWorkers !== undefined && input.maxWorkers !== (a.maxWorkers ?? null)) {
      a.maxWorkers = input.maxWorkers;
      limitChanged = true;
    }
    if (input.mayAsk !== undefined) a.mayAsk = input.mayAsk;
    if (input.mayBeAsked !== undefined) a.mayBeAsked = input.mayBeAsked;
    if (input.quietTest === true) a.quietTest = true;
    else if (input.quietTest === false) delete a.quietTest;
    if (input.notesLimit !== undefined) {
      if (input.notesLimit === null) delete a.notesLimit;
      else a.notesLimit = input.notesLimit;
      seedChanged = true;
    }
    if (input.delegates !== undefined) {
      const list = [...new Set(input.delegates.map((d) => d.trim()).filter(Boolean))];
      const bad = list.filter((d) => d === input.slug || !rt.store.get(d));
      if (bad.length)
        throw new Error(
          `Not a delegate: ${bad.join(", ")} (an agent cannot be its own delegate; name existing agents).`,
        );
      if (list.length > 10) throw new Error("At most 10 delegates.");
      if (list.length) a.delegates = list;
      else delete a.delegates;
      const kept = (a.superDelegates ?? []).filter((d) => list.includes(d));
      if (kept.length) a.superDelegates = kept;
      else delete a.superDelegates;
    }
    if (input.superDelegates !== undefined) {
      const list = [...new Set(input.superDelegates.map((d) => d.trim()).filter(Boolean))];
      const bad = list.filter((d) => d === input.slug || !rt.store.get(d));
      if (bad.length)
        throw new Error(
          `Not a super delegate: ${bad.join(", ")} (an agent cannot be its own delegate; name existing agents).`,
        );
      const all = [...new Set([...(a.delegates ?? []), ...list])];
      if (all.length > 10) throw new Error("At most 10 delegates.");
      if (all.length) a.delegates = all;
      if (list.length) a.superDelegates = list;
      else delete a.superDelegates;
    }
    if (input.hindsightSync !== undefined && input.hindsightSync !== a.hindsightSync) {
      a.hindsightSync = input.hindsightSync;
      // On marks existing notes pending; off stops sending, retracts nothing.
      if (alignSync(record.notes, rt.hindsightSending(input.slug)))
        await rt.store.saveNotes(input.slug);
      rt.notesChanged();
    }
    if (seedChanged) a.seedDirty = a.frontDesk.threadId !== null;
    await rt.store.saveAgent(input.slug);
    if (seedChanged) await rt.rebuildSeed(input.slug);
    // AGT-308: a raised limit starts waiting work now.
    if (limitChanged) await rt.drain(input.slug);
    rt.signal(input.slug, "updated");
    return summarize(rt, input.slug);
  });
}

// ----- per-agent skills ----------------------------------------------------------

/** Attaches a skill folder by reference; the same path again refreshes it. */
export async function addAgentSkill(
  rt: Runtime,
  slug: string,
  path: string,
  selfThread?: string,
): Promise<AgentSkill> {
  rt.store.require(slug);
  const ref = await readSkillRef(
    path,
    AGENTS_ROOT_DENY(rt.store.root),
    new Date().toISOString(),
    slug,
  );
  return rt.store.run(slug, async () => {
    const a = rt.store.require(slug).agent;
    const skills = a.skills ?? [];
    a.skills = withSkill(
      selfThread ? skills.filter((skill) => skill.name !== ref.name) : skills,
      ref,
    );
    await skillsChanged(rt, slug);
    if (selfThread) await logSelfSkill(rt, slug, selfThread, "attached", ref.name);
    return ref;
  });
}

export async function removeAgentSkill(
  rt: Runtime,
  slug: string,
  name: string,
  selfThread?: string,
): Promise<void> {
  await rt.store.run(slug, async () => {
    const a = rt.store.require(slug).agent;
    a.skills = withoutSkill(a.skills ?? [], name);
    await skillsChanged(rt, slug);
    if (selfThread) await logSelfSkill(rt, slug, selfThread, "detached", name);
  });
}

async function logSelfSkill(
  rt: Runtime,
  slug: string,
  thread: string,
  action: string,
  name: string,
) {
  const agent = rt.store.require(slug);
  const task = agent.tasks.tasks.find((task) => task.threadId === thread);
  const origin = task?.startOrigin ?? (task?.exchange ? "ask" : task ? "worker" : "front desk");
  await rt.store.appendLog(slug, `self skill ${action}: ${name} (thread ${thread}, ${origin})`);
}

/** At start: each agent's skills re-read from their SKILL.md files, in memory. */
export async function refreshAllSkills(rt: Runtime): Promise<void> {
  for (const slug of rt.store.slugs()) {
    const a = rt.store.require(slug).agent;
    if (!a.skills?.length) continue;
    const next = await refreshSkillRefs(a.skills, AGENTS_ROOT_DENY(rt.store.root), slug);
    if (JSON.stringify(next) === JSON.stringify(a.skills)) continue;
    a.skills = next;
    a.seedDirty = a.frontDesk.threadId !== null;
    await rt.store.saveAgent(slug);
  }
}

/** Workers pick the list up at their next start; the front desk's seed is rebuilt and reset. */
async function skillsChanged(rt: Runtime, slug: string): Promise<void> {
  const a = rt.store.require(slug).agent;
  a.seedDirty = a.frontDesk.threadId !== null;
  await rt.store.saveAgent(slug);
  await rt.rebuildSeed(slug);
  rt.signal(slug, "updated");
}

// ----- sections ------------------------------------------------------

let sectionsQueue: Promise<unknown> = Promise.resolve();
export const inSections = <T>(work: () => Promise<T>): Promise<T> => {
  const next = sectionsQueue.then(work, work);
  sectionsQueue = next.catch(() => undefined);
  return next;
};

const newSectionId = () =>
  `s_${Array.from(randomBytes(6), (x) => "abcdefghijklmnopqrstuvwxyz0123456789"[x % 36]).join("")}`;

export function saveSections(
  rt: Runtime,
  list: Array<{ id?: string | undefined; name: string; collapsed: boolean }>,
): Promise<Section[]> {
  return inSections(async () => {
    const names = new Set<string>();
    const next: Section[] = [];
    for (const item of list) {
      const name = item.name.trim();
      if (!name || charCount(name) > SECTION_NAME_MAX)
        throw new Error(`A section name has 1 to ${SECTION_NAME_MAX} characters.`);
      if (names.has(name.toLocaleLowerCase()))
        throw new Error(`There is already a section "${name}".`);
      names.add(name.toLocaleLowerCase());
      const known = item.id ? rt.store.sections.sections.find((x) => x.id === item.id) : undefined;
      next.push({
        ...known,
        id: known?.id ?? newSectionId(),
        name,
        collapsed: known?.collapsed ?? item.collapsed,
      });
    }
    const kept = new Set(next.map((x) => x.id));
    await writeSections(rt, next);
    // Agents of a deleted section become unassigned; nothing else changes.
    for (const slug of rt.store.slugs()) {
      const a = rt.store.require(slug).agent;
      if (a.sectionId && !kept.has(a.sectionId)) {
        await rt.store.run(slug, async () => {
          a.sectionId = null;
          await rt.store.saveAgent(slug);
        });
      }
    }
    rt.signal("", "sections");
    return next;
  });
}

async function writeSections(rt: Runtime, sections: Section[]) {
  const prior = rt.store.sections;
  rt.store.sections = { ...prior, sections };
  try {
    await rt.store.saveSections();
  } catch (error) {
    rt.store.sections = prior;
    throw error;
  }
}

export function collapseSection(rt: Runtime, id: string, collapsed: boolean): Promise<void> {
  return inSections(async () => {
    const sections = rt.store.sections.sections;
    const section = sections.find((entry) => entry.id === id);
    if (!section) throw new Error("No such section.");
    if (section.collapsed === collapsed) return;
    await writeSections(
      rt,
      sections.map((entry) => (entry === section ? { ...section, collapsed } : entry)),
    );
    rt.signal("", "sections");
  });
}

export function saveCircle(
  rt: Runtime,
  patch: {
    circle: string;
    communicator?: string | null | undefined;
    link?: { circle: string; on: boolean } | undefined;
    noLinks?: boolean | undefined;
  },
): Promise<void> {
  return inSections(async () => {
    if (patch.communicator === undefined && !patch.link && !patch.noLinks)
      throw new Error("Choose a communicator or change a link.");
    const file = rt.store.sections;
    const find = (name: string) =>
      file.sections.find(
        (section) =>
          section.id === name || section.name.toLowerCase() === name.trim().toLowerCase(),
      );
    const section = find(patch.circle);
    if (!section) throw new Error("No circle by that name.");
    const next = { ...section };
    if (patch.communicator !== undefined) {
      if (patch.communicator === null) next.communicator = null;
      else {
        const name = patch.communicator.trim().toLowerCase();
        const agent = rt.store
          .slugs()
          .map((slug) => rt.store.require(slug).agent)
          .find((entry) => entry.slug === name || entry.name.toLowerCase() === name);
        if (
          !agent ||
          agent.archivedAt ||
          agent.sectionId !== section.id ||
          agent.slug === rt.settings.personalBot ||
          isSandbox(agent.slug, rt.store.get(agent.slug))
        )
          throw new Error("Choose a member of this circle as communicator.");
        next.communicator = agent.slug;
      }
    }
    if (patch.noLinks) next.writesTo = [];
    if (patch.link) {
      const target = find(patch.link.circle);
      if (!target || target.id === section.id)
        throw new Error("Choose another circle for the link.");
      const links = new Set(next.writesTo ?? []);
      if (patch.link.on) links.add(target.id);
      else links.delete(target.id);
      next.writesTo = [...links];
    }
    await writeSections(
      rt,
      file.sections.map((entry) => (entry === section ? next : entry)),
    );
    rt.signal("", "sections");
  });
}

/** Moves an agent into a section before another agent (or to the end). */
export function moveAgent(
  rt: Runtime,
  input: { slug: string; sectionId: string | null; before: string | null },
): Promise<void> {
  return inSections(async () => {
    if (
      input.sectionId !== null &&
      !rt.store.sections.sections.some((x) => x.id === input.sectionId)
    )
      throw new Error("No such section.");
    rt.store.require(input.slug);
    const members = rt.store
      .slugs()
      .map((s) => rt.store.require(s).agent)
      .filter(
        (a) => (a.sectionId ?? null) === input.sectionId && a.slug !== input.slug && !a.archivedAt,
      )
      .sort((x, y) => x.order - y.order)
      .map((a) => a.slug);
    const at = input.before ? members.indexOf(input.before) : -1;
    members.splice(at < 0 ? members.length : at, 0, input.slug);
    for (const [i, slug] of members.entries()) {
      await rt.store.run(slug, async () => {
        const a = rt.store.require(slug).agent;
        a.sectionId = input.sectionId;
        a.order = i + 1;
        await rt.store.saveAgent(slug);
      });
    }
    rt.signal(input.slug, "moved");
  });
}

export async function setAvatar(rt: Runtime, slug: string, dataUrl: string): Promise<number> {
  return rt.store.run(slug, async () => {
    const a = rt.store.require(slug).agent;
    const v = await writeAvatar(rt.store.dir(slug), a, decodeDataUrl(dataUrl));
    await rt.store.saveAgent(slug);
    rt.signal(slug, "avatar");
    return v;
  });
}

export async function removeAvatar(rt: Runtime, slug: string): Promise<void> {
  await rt.store.run(slug, async () => {
    const a = rt.store.require(slug).agent;
    await clearAvatar(rt.store.dir(slug), a);
    await rt.store.saveAgent(slug);
    rt.signal(slug, "avatar");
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
    const sink = sinkRefusal(rt, slug);
    if (sink) throw new Error(sink);
    // A routed message still waiting is taken back (its own queue row only).
    for (const t of record.tasks.tasks.filter((x) => x.route && x.state === "queued")) {
      await takeBack(rt, slug, t.ref).catch(() => undefined);
    }
    // Queued work never started; it stops with the agent (no thread exists).
    for (const t of record.tasks.tasks.filter(
      (x) => x.state === "queued" && !x.threadId && !x.route,
    )) {
      stopUnstarted(t);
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
    // The agent's workspaces retire with it; uncopied files go missing.
    if (markMissing(record.artifacts, null)) await rt.store.saveArtifacts(slug);
    await rt.store.saveTasks(slug);
    await rt.store.saveAgent(slug);
    const kept: Array<{ title: string; path: string; reason: string }> = [];
    // AGT-51: the current front desk and those a provider switch left behind.
    const desks = [
      ...new Set(
        [record.agent.frontDesk.threadId, ...(record.agent.retiredDesks ?? [])].filter(
          (x): x is string => !!x,
        ),
      ),
    ];
    const archivedDesks: string[] = [];
    for (const fd of desks) {
      const keptBefore = kept.length;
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
      if (kept.length === keptBefore) {
        try {
          await rt.sdk.threads.archive({ threadId: fd });
          archivedDesks.push(fd);
        } catch (err) {
          kept.push({
            title: "agent threads",
            path: "",
            reason: `could not archive: ${errMessage(err)}`,
          });
        }
      }
    }
    const left = (record.agent.retiredDesks ?? []).filter((id) => !archivedDesks.includes(id));
    if (left.length) record.agent.retiredDesks = left;
    else delete record.agent.retiredDesks;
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

// A result could already be delivered when an old card request timed out.
function withoutFalseReturns(
  rt: Runtime,
  owner: string,
  entries: readonly PublicEntry[],
): readonly PublicEntry[] {
  const reported = new Map<string, { peer: string; card: string }>();
  const hidden = new Set<string>();
  for (const e of entries) {
    if (e.kind === "user" && e.sender.kind === "agent" && e.sender.returnOf?.kind === "result") {
      const result = cardResult(e);
      if (result?.verdict === "ok" || result?.verdict === "info")
        reported.set(e.sender.exchange.id, { peer: e.sender.slug, card: result.card });
    }
    const id =
      e.kind === "notice" && e.eventKey?.endsWith(":returned")
        ? e.eventKey.slice(0, -":returned".length)
        : e.kind === "user" && e.sender.kind === "agent" && e.sender.returnOf?.kind === "returned"
          ? e.sender.exchange.id
          : null;
    if (!id || !("text" in e) || !e.text?.includes("its work has run 24 h; the request is closed"))
      continue;
    const result = reported.get(id);
    if (!result) continue;
    const at = Date.parse(e.ts);
    const work = rt.store
      .get(result.peer)
      ?.tasks.tasks.filter(
        (task) =>
          task.exchange?.id === id &&
          task.exchange.asker === owner &&
          task.boardCard === result.card &&
          Date.parse(task.createdAt) <= at,
      );
    if (
      work?.length &&
      work.every(
        (task) => task.state === "done" && !!task.finishedAt && Date.parse(task.finishedAt) <= at,
      )
    )
      hidden.add(e.id);
  }
  return hidden.size ? entries.filter((entry) => !hidden.has(entry.id)) : entries;
}

/**
 * AGT-647 (SPEC v2): read-model enrichment for exchange blocks (page's copy
 * only, never persisted). Attaches live `exchangeMeta` from `exchanges.json`
 * and links historical receiver responses (`TaskEntry.returnedTo` and
 * `AgentEntry.answers` / `answeredAsks`) to their exchange id.
 */
export function withExchangeMeta(
  entries: readonly PublicEntry[],
  ctx: {
    selfSlug: string;
    ownExchanges: readonly ExchangeItem[];
    peerExchanges: (slug: string) => readonly ExchangeItem[] | undefined;
    peerName?: (slug: string) => string | undefined;
    tasks: readonly Task[];
  },
): PublicEntry[] {
  const ownById = new Map(ctx.ownExchanges.map((x) => [x.id, x]));
  const peerBySlug = new Map<string, Map<string, ExchangeItem>>();
  const findPeerItem = (asker: string, id: string): ExchangeItem | undefined => {
    if (asker === ctx.selfSlug) return ownById.get(id);
    let map = peerBySlug.get(asker);
    if (!map) {
      const list = ctx.peerExchanges(asker) ?? [];
      map = new Map(list.map((x) => [x.id, x]));
      peerBySlug.set(asker, map);
    }
    return map.get(id);
  };
  const taskByRef = new Map(ctx.tasks.map((t) => [t.ref, t]));
  const answered = answeredAsks(entries);
  const lastAskByPeer = new Map<string, { id: string; slug: string }>();
  const lastAskByPeerName = new Map<string, { id: string; slug: string }>();
  let lastDay = "";

  return entries.map((e) => {
    const day = e.ts.slice(0, 10);
    if (lastDay && day !== lastDay) {
      lastAskByPeer.clear();
      lastAskByPeerName.clear();
    }
    lastDay = day;

    if (e.kind === "user" && e.sender.kind === "user") {
      lastAskByPeer.clear();
      lastAskByPeerName.clear();
      return e;
    }
    if (e.kind === "user" && e.sender.kind === "agent" && !e.sender.returnOf) {
      const askInfo = { id: e.sender.exchange.id, slug: e.sender.slug };
      lastAskByPeer.set(e.sender.slug, askInfo);
      const name = ctx.peerName?.(e.sender.slug);
      if (name) lastAskByPeerName.set(name, askInfo);
    }

    let linkedExchange: string | undefined;
    let exchangeId: string | undefined;
    let asker: string | undefined;

    if (e.kind === "relay") {
      exchangeId = e.exchange;
      asker = ctx.selfSlug;
    } else if (e.kind === "user" && e.sender.kind === "agent") {
      exchangeId = e.sender.exchange.id;
      asker = e.sender.exchange.asker;
    } else if (e.kind === "notice" && e.eventKey) {
      if (e.eventKey.endsWith(":returned")) {
        exchangeId = e.eventKey.slice(0, -":returned".length);
        asker = ctx.selfSlug;
      } else {
        const silentRead = /^([^:\s]+):answer(?::|$)/.exec(e.eventKey);
        if (silentRead?.[1] && /read «.*» and did not reply\.?$/.test(e.text)) {
          exchangeId = silentRead[1];
          asker = ctx.selfSlug;
        }
      }
    } else if (e.kind === "task") {
      if (e.exchange) {
        exchangeId = e.exchange;
        asker = taskByRef.get(e.task)?.exchange?.asker;
      } else if (e.returnedTo) {
        // AGT-647 r1: never use task.exchange.id for historical TaskEntry without
        // stored `exchange`, because tasks are reused across requests. Match only
        // the latest preceding incoming ask from the same peer in this segment.
        const matched = lastAskByPeer.get(e.returnedTo) ?? lastAskByPeerName.get(e.returnedTo);
        if (matched) {
          linkedExchange = matched.id;
          exchangeId = matched.id;
          asker = matched.slug;
        }
      }
    } else if (e.kind === "agent") {
      const peer = e.answers ?? answered.get(e.id);
      const matched = peer ? lastAskByPeer.get(peer) : undefined;
      const ex = e.exchange ?? matched?.id;
      if (ex) {
        if (!e.exchange) linkedExchange = ex;
        exchangeId = ex;
        asker = peer;
      }
    }

    const item = exchangeId && asker ? findPeerItem(asker, exchangeId) : undefined;
    const exchangeMeta = item
      ? { state: item.state, ...(item.resolution ? { resolution: item.resolution } : {}) }
      : undefined;

    if (!linkedExchange && !exchangeMeta) return e;
    return {
      ...e,
      ...(linkedExchange ? { exchange: linkedExchange } : {}),
      ...(exchangeMeta ? { exchangeMeta } : {}),
    };
  });
}

/**
 * AGT-628: the failure card of work that has its result since leaves the page; the log
 * keeps it. `moved`: the result that stands for it, by the failure's id. Told by the
 * records' keys only, so a failure of another revision, or with no result, stays.
 */
function withoutHealedFailures(entries: PublicEntry[], tasks: readonly Task[]) {
  const moved = new Map<string, string>();
  const files = new Map<string, NonNullable<TaskEntry["files"]>>();
  const cards = entries.filter((e): e is TaskEntry => e.kind === "task");
  for (const t of tasks) {
    if ((t.state !== "done" && t.state !== "closed") || t.result?.status !== "done") continue;
    const stale = t.failureDelivery;
    if (stale?.revision !== t.revision) continue;
    const card = t.resultCard?.revision === t.revision ? t.resultCard.entryId : null;
    const key = t.result.turnId ? `${t.threadId}:${t.result.turnId}:result` : null;
    const own = cards.filter((e) => e.task === t.ref);
    const result = own.find(
      (e) => e.event === "result" && (e.id === card || (!!key && e.eventKey === key)),
    );
    if (!result) continue;
    for (const e of own)
      if (e.event === "failed" && e.eventKey === stale.key) {
        moved.set(e.id, result.id);
        if (e.files?.length)
          files.set(result.id, [...(files.get(result.id) ?? result.files ?? []), ...e.files]);
      }
  }
  if (!moved.size) return { entries, moved };
  // An answer block whose first part left is led by the next one; a part left alone is no block.
  const blocks = new Map<string, string[]>();
  const shown = entries.filter((e) => !moved.has(e.id));
  for (const e of shown)
    if (e.answerAnchor && moved.has(e.answerAnchor))
      blocks.set(e.answerAnchor, [...(blocks.get(e.answerAnchor) ?? []), e.id]);
  const out = shown.map((e): PublicEntry => {
    const base = { ...e };
    const block = blocks.get(e.answerAnchor ?? "");
    if (block?.[1]) base.answerAnchor = block[0] as string;
    else if (block) delete base.answerAnchor;
    if (base.kind === "user" && base.replyEntry && moved.has(base.replyEntry))
      return { ...base, replyEntry: moved.get(base.replyEntry) ?? null };
    if (base.kind === "task") base.files = files.get(e.id) ?? base.files;
    return base;
  });
  return { entries: out, moved };
}

/** The most entries a window grows by to reach `keep`. */
const KEEP_MAX = 1000;

export function chatList(
  rt: Runtime,
  input: {
    slug: string;
    before?: string | undefined;
    around?: string | undefined;
    after?: string | undefined;
    keep?: string | undefined;
    limit: number;
  },
): {
  entries: PublicEntry[];
  hasMore: boolean;
  hasNewer: boolean;
  working: boolean;
  deskPending: { at: string; first: boolean } | null;
  starred: string[];
  read: ReadState;
  unread: UnreadSummary;
} {
  // AGT-556 (D8): after the earlier results of one work are marked, so only
  // the newest return of a work can still need the agent's answer.
  const record = rt.store.require(input.slug);
  const { items } = record.exchanges;
  const healed = withoutHealedFailures(rt.store.view(input.slug), record.tasks.tasks);
  const raw = withExchangeMeta(
    withUnsent(
      markCarried(markSuperseded(withoutFalseReturns(rt, input.slug, healed.entries)), items),
      items,
    ),
    {
      selfSlug: input.slug,
      ownExchanges: items,
      peerExchanges: (slug) => rt.store.get(slug)?.exchanges.items,
      peerName: (slug) => rt.store.get(slug)?.agent.name,
      tasks: record.tasks.tasks,
    },
  );
  const all = withReplyChain(answerPage(raw));
  let start: number;
  let stop: number;
  const at = (ref: string | undefined, id = healed.moved.get(ref ?? "") ?? ref) =>
    id ? all.findIndex((e) => e.id === id || e.parts?.some((p) => p.id === id)) : -1;
  if (input.around && at(input.around) >= 0) {
    // A window centred on an older entry.
    const i = at(input.around);
    start = Math.max(0, i - Math.floor(input.limit / 2));
    stop = Math.min(all.length, start + input.limit);
    start = Math.max(0, stop - input.limit);
    // Most entries draw little or nothing, so half a window can be less than a
    // screen: it reaches on to the entry at the far edge of what they see.
    const keep = at(input.keep);
    if (keep >= 0) {
      start = Math.max(Math.min(start, keep), start - KEEP_MAX);
      stop = Math.min(Math.max(stop, keep + 1), stop + KEEP_MAX);
    }
  } else if (input.after && at(input.after) >= 0) {
    start = at(input.after) + 1;
    stop = Math.min(all.length, start + input.limit);
  } else {
    const end = input.before ? at(input.before) : all.length;
    stop = end < 0 ? all.length : end;
    start = Math.max(0, stop - input.limit);
  }
  const read = readStateOf(record.agent);
  const pending = all.find((entry) => entry.id === record.agent.frontDesk.turnEntryId);
  let deskPending: { at: string; first: boolean } | null = null;
  if (
    pending?.kind === "user" &&
    pending.sender.kind === "user" &&
    pending.delivery !== "failed" &&
    pending.delivery !== "queued"
  ) {
    const at = pending.sentAt ?? pending.ts;
    if (!all.some((e) => e.kind === "notice" && e.retryEntry === pending.id && e.ts >= at))
      deskPending = {
        at,
        first: all.find((e) => e.kind === "user" && e.sender.kind === "user") === pending,
      };
  }
  return {
    entries: all.slice(start, stop),
    hasMore: start > 0,
    hasNewer: stop < all.length,
    working: rt.working.has(input.slug),
    deskPending,
    starred: record.starred.items.map((i) => i.key),
    read,
    unread: unreadSummary(all, read),
  };
}

export interface TaskView {
  answerRoot?: string;
  ref: string;
  title: string;
  state: Task["state"];
  kind: Task["kind"];
  modelLabel: string;
  /** AGT-310: the layer that chose the model. */
  modelSource?: string | null;
  /** B-146/B-147: the one line about a recovery or a model change. */
  recoveryNote: string | null;
  whereLabel: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  needsType: string | null;
  needsText: string | null;
  /** The user dismissed the current mark (lib/waiting.ts). */
  needsDismissed: boolean;
  threadId: string | null;
  interactionId: string | null;
  open: boolean;
  /** B-168: the matter this work is about, and whether its thread is in the sidebar. */
  matter?: { title: string; shown: boolean } | null;
  /** AGT-353: a probe run the classifier decided: its card offers «Not relevant». */
  probeRun?: boolean;
  /** AGT-448: the BB Tasks card this work belongs to, shown on its compact result line. */
  boardCard?: string;
  /** AGT-370: follow-ups waiting in BB's queue behind the running turn. */
  queued?: { count: number; since: string; text: string } | null;
  /** AGT-577: the title of the work this queued one starts after. */
  waitsFor?: string;
  /** AGT-579: that work ended without a result: the agent decides what happens to this one. */
  waitEnded?: true;
  /** A routed message into the user's thread. */
  routed: {
    threadId: string;
    title: string;
    /** busy: queued behind the thread's turn; held: behind our own message. */
    waiting: "busy" | "held" | "sent" | null;
    canTakeBack: boolean;
  } | null;
}

export function whereLabel(t: Task, projectName: (id: string) => string | null): string {
  switch (t.where.mode) {
    case "scratch":
      // AGT-468: work without a place runs in the agent's home folder when it has one.
      return t.placeFolders?.[0] ? `in ${scrub(t.placeFolders[0])}` : "scratch workspace";
    case "read":
      return `reads ${scrub(t.where.path)}`;
    case "edit":
      return `edits ${projectName(t.where.projectId) ?? "a project"}${t.where.branch ? ` (${t.where.branch})` : ""}`;
    case "write":
      return `edits ${scrub(t.where.path)} in place`;
    case "reuse":
      return "continues an existing workspace";
    case "thread":
      return `in your thread «${scrub(t.route?.title ?? "")}»`;
  }
}

export function tasksList(rt: Runtime, slug: string): TaskView[] {
  return rt.store.require(slug).tasks.tasks.map((t) => ({
    ref: t.ref,
    ...(answerLink(t) ? { answerRoot: answerLink(t)?.root } : {}),
    title: t.title,
    state: t.state,
    kind: t.kind,
    modelLabel: t.modelLabel,
    modelSource: t.modelSource ?? null,
    recoveryNote:
      OPEN_STATES.includes(t.state) &&
      !(
        (t.recovery?.sendKey && t.recovery.step !== "switch") ||
        (t.state !== "running" && t.attempts?.at(-1)?.step === "restart")
      )
        ? (t.recoveryNote ?? null)
        : null,
    queued: OPEN_STATES.includes(t.state) ? (t.queuedTells ?? null) : null,
    ...(t.state === "queued" && t.after
      ? { waitsFor: t.after.title, ...(t.after.ended ? { waitEnded: true as const } : {}) }
      : {}),
    whereLabel: whereLabel(t, (id) => rt.projectName(id)),
    createdAt: t.createdAt,
    startedAt: t.startedAt,
    finishedAt: t.finishedAt,
    needsType: t.needsYou?.type ?? null,
    needsText: t.needsYou?.text ?? null,
    needsDismissed: !!t.needsYou?.dismissedAt,
    threadId: t.threadId,
    interactionId: t.needsYou?.interactionId ?? null,
    open: OPEN_STATES.includes(t.state),
    matter: t.matter ? { title: t.matter.title, shown: !!t.matter.shown } : null,
    ...(t.routine?.probe && hasDecision(cachedProbes(rt, slug), t.ref) ? { probeRun: true } : {}),
    ...(t.boardCard ? { boardCard: t.boardCard } : {}),
    routed: t.route
      ? {
          threadId: t.route.threadId,
          title: t.route.title,
          waiting:
            t.state !== "queued"
              ? null
              : t.route.held
                ? "held"
                : t.route.queuedMessageId && t.route.requestSeq === null
                  ? "busy"
                  : "sent",
          canTakeBack:
            t.state === "queued" &&
            (t.route.held || (!!t.route.queuedMessageId && t.route.requestSeq === null)),
        }
      : null,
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
    // New instructions reach the agent before its next message.
    const agent = rt.store.require(input.slug).agent;
    if (input.file === "identity" && agent.frontDesk.threadId) {
      agent.seedDirty = true;
      await rt.store.saveAgent(input.slug);
    }
    await rt.rebuildSeed(input.slug);
    rt.signal(input.slug, "files");
    return { sha256: sha };
  });
}

export function readStateOf(agent: AgentJson): ReadState {
  return { cursor: agent.readCursor, ahead: agent.readAhead ?? [] };
}

/** Entries the user has viewed long enough (lib/unread.ts); the state only grows. */
export async function markRead(rt: Runtime, slug: string, entryIds: string[]): Promise<void> {
  await rt.store.run(slug, async () => {
    const agent = rt.store.require(slug).agent;
    const before = readStateOf(agent);
    const after = advanceRead(rt.store.view(slug), before, entryIds);
    if (after.cursor === before.cursor && after.ahead.join() === before.ahead.join()) return;
    agent.readCursor = after.cursor;
    agent.readAhead = after.ahead;
    await rt.store.saveAgent(slug);
    rt.signal(slug, "read");
  });
}

/** Everything in the agent's chat read at once (B-095): the dot, the count and the tint go. */
export async function markAllRead(rt: Runtime, slug: string): Promise<void> {
  await rt.store.run(slug, async () => {
    const agent = rt.store.require(slug).agent;
    const before = readStateOf(agent);
    const after = readAll(rt.store.view(slug), before);
    if (after.cursor === before.cursor && after.ahead.join() === before.ahead.join()) return;
    agent.readCursor = after.cursor;
    agent.readAhead = after.ahead;
    await rt.store.saveAgent(slug);
    rt.signal(slug, "read");
  });
}

export function openTaskCount(rt: Runtime, slug: string): number {
  return rt.store.require(slug).tasks.tasks.filter((t) => OPEN_STATES.includes(t.state)).length;
}
