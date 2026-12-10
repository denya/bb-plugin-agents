import { decisionApi } from "./probe-queue.ts";
import { showWorkCard } from "./workTitle.ts";
// More `bb agents` verbs. Human output shows names and
// titles, never ids; every verb takes --json.

import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { cliCommand, PluginCliError } from "@get-bb/plugin-sdk";
import { ACCESS_KINDS, type AccessKind, entryId } from "./access.ts";
import { grantAccess, grantRecipeAccess, revokeAccess } from "./accessGrant.ts";
import { accessView, bookOf } from "./accessRuntime.ts";
import { importAgents, importAgentsText } from "./agentImport.ts";
import { skillsText } from "./agentSkills.ts";
import { mayCopy } from "./artifacts.ts";
import { askText, isTainted, readOthersInTurn } from "./ask.ts";
import { listForAgent, setProject, setThread, setTrusted } from "./bindings.ts";
import { BRIEF_FILE_MAX_BYTES, readCliFile, SPEC_FILE_MAX_BYTES } from "./briefFile.ts";
import { commentOnCard } from "./cardComment.ts";
import { deleteAgents, listDeleted, restoreAgent } from "./deepArchive.ts";
import { superDelegatesOf, superOver } from "./delegate.ts";
import { doctorFacts, doctorText } from "./doctor.ts";
import {
  ask,
  delegateOrigin,
  exchangeOfTurn,
  requestStatus,
  routineLineage,
  routineOrigin,
  squash,
  turnEntry,
  turnOrigin,
  USER_WORDS_WINDOW,
  userCommandTurn,
  userMessageWith,
  wakeTask,
  workerAsks,
  workerAsksText,
  workInstructionTurn,
} from "./exchange.ts";
import { houseStatus, statusText } from "./houseStatus.ts";
import { INBOX_NAME, INBOX_PUSH_MAX_BYTES, pushInbox } from "./inbox.ts";
import { pairCode, readMetricsText, readStats, statsText } from "./metrics.ts";
import {
  addAgentSkill,
  removeAgentSkill,
  removeAvatar,
  saveSections,
  setAvatar,
  updateAgent,
} from "./ops.ts";
import { ownerContinuationOfTurn } from "./ownerContinuation.ts";
import { artifactsList, notesList, notesRemove, notesSave, starsList } from "./panel.ts";
import { housePause, pauseReason, setAgentPause, setHousePause } from "./pause.ts";
import { probeHistory } from "./probe-reader.ts";
import {
  cachedProbes,
  cliPoke,
  loadProbes,
  type ProbeArgs,
  probeSourceChanged,
  probeSourcesHealth,
  probeView,
  recordProbeSent,
  setProbeApproval,
  setProbePause,
} from "./probes.ts";
import { reportProgress, setCliEnvelope, workerTaskOf } from "./progress.ts";
import { serverTimezone } from "./routine-time.ts";
import { routineCaseThread } from "./routineCase.ts";
import {
  bindProbe,
  cliFire,
  cliToggle,
  findRoutine,
  pluginThread,
  ROUTINE_EDIT_WINDOW,
  RoutineCliError,
  routineRows,
  updateRoutine,
} from "./routines.ts";
import { type ImportRow, importItems, importRoutines, updateSpec } from "./routines-import.ts";
import type { Runtime } from "./runtime.ts";
import { scrub } from "./scrub.ts";
import { tellFromDesk } from "./tasks.ts";
import { refuseFromSpawnedThread, threadAgent, threadAgentDeep } from "./threadAgent.ts";
import { tokenStats, tokenStatsText } from "./tokenStats.ts";
import type { ExchangeRef, PublicEntry, UserEntry } from "./types.ts";
import { gate } from "./verify.ts";
import { waitingOfAgent } from "./waiting.ts";

/**
 * Commands that change what an agent may do or know (bindings, trust, owners, notes)
 * are refused from the plugin's own threads: a front desk, worker or routine run
 * must not grant itself more through the CLI.
 */
/**
 * Owner 02.12 (AGT-213): an agent creates a new agent when the user tells it to,
 * from its front desk or a worker of its direct work. Never from routine lineage
 * (a run, or work it started) and never from a thread with no agent (checks).
 */
export function refuseCreateFromRoutine(rt: Runtime, threadId: string | undefined): void {
  if (!threadId || !pluginThread(rt, threadId)) return;
  const who = threadAgent(rt, threadId);
  if (who.agent && !who.routineOrigin) return;
  throw new PluginCliError(
    "A new agent is created on the user's own request, not from a routine run or a check thread. Say so in your result; do not ask the user.",
    { code: "forbidden" },
  );
}

/**
 * Owner 02.12 (AGT-213): an agent sets up another agent (section, emoji,
 * delegates, notes) when the user tells it to, from its front desk or direct
 * work. Never its own settings (no agent grants itself more), never from
 * routine lineage or a thread with no agent.
 */
/**
 * Owner 02.12: the thread is the front desk or a worker of an agent that is a
 * super delegate of `target`, not in routine lineage and not begun by a say
 * command or another thread: it changes `target`'s setup as the user would.
 */
export function superThread(rt: Runtime, threadId: string | undefined, target: string): boolean {
  if (!threadId) return false;
  const who = threadAgent(rt, threadId);
  if (!who.agent || who.routineOrigin || who.agent === target) return false;
  if (!superDelegatesOf(rt, target).includes(who.agent)) return false;
  const desk = rt.store.get(who.agent)?.agent.frontDesk.threadId;
  if (desk === threadId.trim()) return superOver(rt, who.agent, target);
  const task = rt.store.get(who.agent)?.tasks.tasks.find((t) => t.threadId === threadId.trim());
  // Nor work started for a request a say command, a thread or a routine run began.
  return (
    !!task && !task.startOrigin && !task.route && (!task.exchange || delegateOrigin(task.exchange))
  );
}

/**
 * Owner 02.12: from a plugin thread, an agent's delegates change from a thread
 * of an existing super delegate of it, or with the user's own command behind the
 * thread — then the caller's agent may name itself too (P0, owner 02.12: any
 * agent configures any agent on the user's word; Lead becomes every agent's
 * delegate). Without either, an agent never names itself.
 */
export function refuseSelfPromotion(
  rt: Runtime,
  threadId: string,
  target: string,
  lists: readonly string[],
): void {
  if (superThread(rt, threadId, target) || userCommandBehind(rt, threadId)) return;
  const me = threadAgent(rt, threadId).agent;
  const named = lists
    .join(",")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const meName = me ? rt.store.get(me)?.agent.name.trim().toLowerCase() : undefined;
  if (me && !named.includes(me) && (!meName || !named.includes(meName))) return;
  throw new PluginCliError(
    "An agent never makes itself another agent's delegate: only the user or that agent's super delegate names one. Say so in your result.",
    { code: "forbidden" },
  );
}

export function refuseOtherAgentSetup(
  rt: Runtime,
  threadId: string | undefined,
  slug: string,
  what: string,
): void {
  if (!threadId || !pluginThread(rt, threadId)) return;
  if (superThread(rt, threadId, slug)) return;
  const who = threadAgent(rt, threadId);
  // Security's reviews of 0.4.7: only the agent's front desk, in a turn that is
  // the user's own message and read nothing else (a worker's taint does not see
  // web pages or mail, and a return or wake is not the user's command).
  // A worker counts when the user's own fresh message started its clean work
  // (Security's review of 0.5.1: approved work should not hit a refusal).
  const desk = who.agent ? rt.store.get(who.agent)?.agent.frontDesk.threadId : null;
  const clean =
    desk === threadId.trim()
      ? !!who.agent && userCommandTurn(rt, who.agent)
      : userCommandBehind(rt, threadId);
  if (who.agent && !who.routineOrigin && who.agent !== slug && clean) return;
  refuseFromPluginThread(rt, threadId, what);
}

/** AGT-226: how long the user's message in an agent's chat counts as a command to bind. */
export const BIND_COMMAND_FRESH_MS = 6 * 60 * 60 * 1000;

const own = (e: PublicEntry | undefined): e is UserEntry =>
  e?.kind === "user" && (e as UserEntry).sender.kind === "user";

const fresh = (e: UserEntry | undefined, now: number) => {
  const at = e ? Date.parse(e.ts) : Number.NaN;
  return Number.isFinite(at) && now - at <= BIND_COMMAND_FRESH_MS;
};

/** The user's own newest message in this agent's chat. */
function lastOwnMessage(rt: Runtime, slug: string): UserEntry | undefined {
  const view = rt.store.view(slug);
  for (let i = view.length - 1; i >= 0; i--) {
    const e = view[i];
    if (own(e)) return e;
  }
  return undefined;
}

/** An ask in this lineage is the agent's own (a return of its request), clean. */
const ownCleanExchange = (slug: string, x: ExchangeRef | null | undefined) =>
  !x ||
  (x.asker === slug &&
    !x.tainted &&
    x.origin !== "say" &&
    x.origin !== "thread" &&
    x.origin !== "routine");

/**
 * AGT-226 (owner 02.12): from an agent's thread, `bb agents create` may bind
 * folders and projects only on the user's own command in that agent's chat.
 * Never in routine lineage, a turn that read someone else's text, a `say` or
 * thread origin, or work another agent asked for. Then:
 * - front desk: the running turn is the user's own message, or a wake or a
 *   return of the agent's own request with the user's message in its chat at
 *   most BIND_COMMAND_FRESH_MS old;
 * - worker: the user's message that started its work, or the user's newest
 *   message in the agent's chat, at most BIND_COMMAND_FRESH_MS old.
 * Anything else keeps the refusal.
 */
export function userCommandBehind(rt: Runtime, threadId: string, now = Date.now()): boolean {
  const id = threadId.trim();
  for (const slug of rt.store.slugs()) {
    const r = rt.store.get(slug);
    if (!r) continue;
    if (r.agent.frontDesk.threadId === id) {
      if (userCommandTurn(rt, slug)) return true;
      if (routineLineage(rt, slug) || isTainted(rt, slug)) return false;
      const origin = turnOrigin(rt, slug);
      if (origin !== "wake" && origin !== "agent") return false;
      if (!ownCleanExchange(slug, exchangeOfTurn(rt, slug))) return false;
      const woken = wakeTask(rt, slug);
      if (woken?.startOrigin || woken?.startTainted || woken?.route) return false;
      // A wake counts only for work the user's own fresh message started.
      const started = woken?.turn ? rt.store.entry(slug, woken.turn) : undefined;
      if (woken) return own(started) && fresh(started, now);
      return fresh(lastOwnMessage(rt, slug), now);
    }
    const task = r.tasks.tasks.find((t) => t.threadId === id);
    if (!task) continue;
    if (routineOrigin(task) || task.route || task.startOrigin || task.startTainted) return false;
    if (!ownCleanExchange(slug, task.exchange)) return false;
    // Security's review of 0.4.7 (medium): only the user's message that started
    // this work counts, not any message of theirs in the last hours.
    const started = task.turn ? rt.store.entry(slug, task.turn) : undefined;
    return own(started) && fresh(started, now);
  }
  return false;
}

/** AGT-345 (D-039): how a per-agent change was proven to be the user's own ask. */
export interface UserApproval {
  path: "turn" | "words" | "relay" | "self";
  label: string;
  user: { text: string; ts: string; entryId: string } | null;
}

export const USER_WORDS_REFUSED =
  "No single message of the user from the last 24 h holds those words, or this work began from a routine, a probe or someone else's text. Say so in your result; do not ask the user.";

/**
 * AGT-345 (D-039): a per-agent config change from a plugin thread runs when the
 * user's own message asks for it and the plugin itself proves that:
 * - turn: the running desk turn is the user's own message, or the user's own
 *   fresh message started this worker (userCommandBehind);
 * - words: `words` (≥20 chars) are in exactly one of the user's own messages of
 *   the last 24 h in the acting agent's chat (userMessageWith);
 * - relay: a worker started by another agent's ask that carries the user's
 *   words as the plugin attached them (`userSource`), from `target` or its
 *   super delegate.
 * The acting agent is `target` or its super delegate (relay: the asker is).
 * Never in routine lineage, work a routine, a probe, a say or a thread began,
 * a tainted turn, or a turn that is not the user's or the agent's own.
 */
export function userApprovedChange(
  rt: Runtime,
  threadId: string,
  target: string,
  words?: string | null,
  now = Date.now(),
): UserApproval | null {
  const id = threadId.trim();
  const who = threadAgent(rt, id);
  const me = who.agent;
  if (!me || who.routineOrigin) return null;
  const rec = rt.store.get(me);
  if (!rec) return null;
  const mayAct = (x: string) => x === target || superDelegatesOf(rt, target).includes(x);
  const byWords = (): UserApproval | null => {
    if (!words) return null;
    const hit = userMessageWith(rt, me, words, now);
    return hit ? { path: "words", ...hit } : null;
  };
  if (rec.agent.frontDesk.threadId === id) {
    if (!mayAct(me)) return null;
    // AGT-349 (D-040): a turn that read a result, memory or a peek proves nothing.
    if (routineLineage(rt, me) || isTainted(rt, me) || readOthersInTurn(rt, me)) return null;
    const origin = turnOrigin(rt, me);
    if (origin === "routine" || origin === "say" || origin === "thread") return null;
    const woken = wakeTask(rt, me);
    if (woken && (woken.startOrigin || woken.startTainted || woken.route || woken.fromRoutine))
      return null;
    if (userCommandTurn(rt, me)) {
      const e = turnEntry(rt, me);
      return (
        byWords() ?? {
          path: "turn",
          label: `the user's message in the chat of ${rec.agent.name}`,
          user: e ? { text: e.text.slice(0, 300), ts: e.ts, entryId: e.id } : null,
        }
      );
    }
    if (!ownCleanExchange(me, exchangeOfTurn(rt, me))) return null;
    return byWords();
  }
  const task = rec.tasks.tasks.find((t) => t.threadId === id);
  if (!task) return null;
  if (
    routineOrigin(task) ||
    task.fromRoutine ||
    task.route ||
    task.startOrigin ||
    task.startTainted
  )
    return null;
  const x = task.exchange;
  if (x && x.asker !== me) {
    // Relay: another agent's ask; only with the user's words the plugin attached.
    if (
      !words ||
      x.tainted ||
      x.origin === "routine" ||
      x.origin === "say" ||
      x.origin === "thread"
    )
      return null;
    if (!mayAct(x.asker)) return null;
    const started = task.turn ? rt.store.entry(me, task.turn) : undefined;
    const src =
      started?.kind === "user" && (started as UserEntry).sender.kind === "agent"
        ? (
            started as UserEntry & {
              sender: {
                kind: "agent";
                userSource?: { text: string; ts: string; entryId?: string };
              };
            }
          ).sender.userSource
        : undefined;
    const needle = squash(words);
    if (!src || needle.length < 20 || !squash(src.text).includes(needle)) return null;
    const at = Date.parse(src.ts);
    if (!Number.isFinite(at) || now - at > USER_WORDS_WINDOW) return null;
    const asker = rt.store.get(x.asker)?.agent.name ?? x.asker;
    return {
      path: "relay",
      label: `the user's message in the chat of ${asker}, relayed by the plugin`,
      user: { text: src.text.slice(0, 300), ts: src.ts, entryId: src.entryId ?? "" },
    };
  }
  if (!mayAct(me) || !ownCleanExchange(me, x)) return null;
  if (userCommandBehind(rt, id, now)) {
    const started = task.turn ? rt.store.entry(me, task.turn) : undefined;
    return (
      byWords() ?? {
        path: "turn",
        label: `the user's message that started this work of ${rec.agent.name}`,
        user:
          started?.kind === "user"
            ? {
                text: (started as UserEntry).text.slice(0, 300),
                ts: started.ts,
                entryId: started.id,
              }
            : null,
      }
    );
  }
  return byWords();
}

/**
 * AGT-449 (D-068): `routine update` from a plugin thread. The agent's own
 * worker passes on the user's own message behind its work's latest
 * instruction (start, tell or follow-up), at most ROUTINE_EDIT_WINDOW old;
 * otherwise the D-039 proofs (turn, --user-words, relay). Never on the
 * thread alone (no selfOk): a routine run or a probe never rewrites a brief.
 * AGT-460 (Security, medium): once the work's latest instruction is not the
 * user's own message (the agent told it from a wake), the message that started
 * it proves nothing: only --user-words or a relay pass, as in a wake.
 */
export function routineUpdateApproval(
  rt: Runtime,
  threadId: string,
  target: string,
  words?: string | null,
  now = Date.now(),
): UserApproval | null {
  const id = threadId.trim();
  const rec = rt.store.get(target);
  const task = rec?.tasks.tasks.find((t) => t.threadId === id);
  if (
    rec &&
    task &&
    !threadAgent(rt, id).routineOrigin &&
    !routineOrigin(task) &&
    !task.fromRoutine &&
    !task.route &&
    !task.startOrigin &&
    !task.startTainted &&
    ownCleanExchange(target, task.exchange)
  ) {
    const turn = workInstructionTurn(task);
    const e = turn ? rt.store.entry(target, turn) : undefined;
    const at = e ? Date.parse(e.ts) : Number.NaN;
    if (own(e) && Number.isFinite(at) && now - at <= ROUTINE_EDIT_WINDOW)
      return {
        path: "turn",
        label: `the user's message behind this work of ${rec.agent.name}`,
        user: { text: e.text.slice(0, 300), ts: e.ts, entryId: e.id },
      };
  }
  const approval = userApprovedChange(rt, id, target, words, now);
  if (approval?.path !== "turn") return approval;
  const me = threadAgent(rt, id).agent;
  const work = me ? rt.store.get(me)?.tasks.tasks.find((t) => t.threadId === id) : undefined;
  if (!work) return approval;
  const latest = workInstructionTurn(work);
  return own(latest && me ? rt.store.entry(me, latest) : undefined) ? approval : null;
}

export function refuseFromPluginThread(
  rt: Runtime,
  threadId: string | undefined,
  what: string,
): void {
  if (threadId && pluginThread(rt, threadId))
    throw new PluginCliError(
      `${what} cannot be changed from the Agents plugin's own threads (front desks, workers, routine runs). A front desk changes its own model or restarts with agents_my_model on the user's own message. Say so in your result; do not ask the user.`,
      { code: "forbidden" },
    );
}

/**
 * Security's re-check of 115229b0 (high): the plugin-thread refusal, also for a thread
 * an agent's work or a routine spawned (bb thread spawn, a workflow).
 */
export async function refuseFromAgentWork(
  rt: Runtime,
  threadId: string | undefined,
  what: string,
  // Owner 02.12: the agent the command changes; its super delegate's thread, or
  // a thread with the user's own fresh command behind it, may change it.
  target?: string,
  // AGT-345 (D-039): `--user-words`, a pointer to the user's own message.
  words?: string | null,
  // AGT-349 (D-040): access needs the plugin's proof; no super-delegate or fallback exit.
  opts: { proofRequired?: boolean; selfOk?: boolean } = {},
): Promise<UserApproval | undefined> {
  if (
    opts.selfOk &&
    target &&
    threadId &&
    pluginThread(rt, threadId) &&
    threadAgent(rt, threadId).agent === target
  )
    return { path: "self", label: "the agent's own skills", user: null };
  if (opts.proofRequired && threadId && pluginThread(rt, threadId)) {
    const ok = target ? userApprovedChange(rt, threadId, target, words) : null;
    if (ok) return ok;
    throw new PluginCliError(USER_WORDS_REFUSED, { code: "forbidden" });
  }
  if (target && threadId && pluginThread(rt, threadId)) {
    if (!words && superThread(rt, threadId, target)) return undefined;
    const ok = userApprovedChange(rt, threadId, target, words);
    if (ok) return ok;
    if (words) throw new PluginCliError(USER_WORDS_REFUSED, { code: "forbidden" });
    // Owner 02.12 (P0): any agent configures any agent on the user's own command.
    if (userCommandBehind(rt, threadId))
      return { path: "turn", label: "the user's own command", user: null };
  }
  refuseFromPluginThread(rt, threadId, what);
  await refuseFromSpawnedThread(rt, threadId, () => {
    throw new PluginCliError(
      `${what} cannot be changed from a thread an agent's work or a routine spawned. Say so in your result; do not ask the user.`,
      { code: "forbidden" },
    );
  });
  return undefined;
}

const APPROVAL_SOURCE = {
  turn: "user-turn",
  words: "user-words",
  relay: "relay",
  self: "self",
} as const;

/** AGT-345 (D-039): the shared `--user-words` option of per-agent changes. */
const userWords = {
  type: "string" as const,
  description:
    "Verbatim words (20+ characters) of the user's own message in your agent's chat from the last 24 h that asks for this change",
};

const json = { type: "boolean" as const, description: "Emit machine-readable JSON" };
const out = (asJson: boolean | undefined, value: unknown, text: string) => ({
  exitCode: 0,
  stdout: asJson ? JSON.stringify(value) : text,
});
const day = (iso: string) => iso.slice(0, 10);

async function readSpecs(
  rt: Runtime,
  threadId: string | undefined,
  o: { file?: string | undefined; spec?: string | undefined },
) {
  if (!!o.file === !!o.spec)
    throw new PluginCliError("Give the routines as --file <path> or --spec '<json>'.", {
      code: "usage",
    });
  // AGT-459: the same guard as --brief-file (folders, regular file, size cap).
  const text = o.file
    ? await readCliFile(rt, threadId, o.file, SPEC_FILE_MAX_BYTES)
    : (o.spec as string);
  try {
    return importItems(text);
  } catch (err) {
    throw new PluginCliError(`Not valid JSON: ${(err as Error).message}`, { code: "bad_json" });
  }
}

function importOut(asJson: boolean | undefined, rows: ImportRow[]) {
  const failed = rows.filter((r) => r.state === "error").length;
  const text = [
    ...rows.map((r) =>
      r.state === "error"
        ? `✗ ${r.agent ?? "?"} · «${r.title}»: ${r.error}`
        : r.state === "exists"
          ? `= ${r.agent} · «${r.title}» already there, left as it is`
          : `+ ${r.agent} · «${r.title}» · ${r.label} · off until turned on${r.next[0] ? ` · first run would be ${r.next[0]}` : ""}`,
    ),
    `${rows.filter((r) => r.state === "paused").length} added (off), ${rows.filter((r) => r.state === "exists").length} already there, ${failed} failed. Turn each on in the agent's Routines panel.`,
  ].join("\n");
  return { exitCode: failed ? 1 : 0, stdout: asJson ? JSON.stringify(rows) : text };
}

export function moreCommands(rt: Runtime, needAgent: (slug: string) => string) {
  const toggleCommand = (enable: boolean) =>
    cliCommand({
      summary: enable
        ? "Turn a routine back on (one never turned on is turned on first in the Routines panel)"
        : "Turn a routine off; it keeps its schedule and comes back with enable",
      positionals: [
        { name: "slug", description: "Agent slug", required: true },
        {
          name: "routine",
          description:
            "Routine title as `routine list` shows it (or a unique piece of it), or its id",
          required: true,
          variadic: true,
        },
      ],
      options: { json },
      run: async ({ positionals, options }, ctx) => {
        const slug = needAgent(positionals.slug);
        try {
          const { routine, result } = await cliToggle(rt, slug, {
            routine: positionals.routine.join(" "),
            enable,
            callerThreadId: ctx.threadId,
          });
          const note = typeof result.note === "string" ? ` ${result.note}` : "";
          const next = typeof result.next === "string" ? ` Next run ${result.next}.` : "";
          return out(
            options.json,
            { routine: routine.id, title: routine.title, ...result },
            `«${routine.title}» ${result.state === "on" ? "is on." : "is off."}${next}${note}`,
          );
        } catch (err) {
          if (err instanceof RoutineCliError)
            throw new PluginCliError(err.message, {
              code: err.code,
              ...(err.hint ? { hint: err.hint } : {}),
            });
          throw err;
        }
      },
    });
  const sectionByName = (name: string) => {
    const s = rt.store.sections.sections.find(
      (x) => x.name.toLowerCase() === name.trim().toLowerCase(),
    );
    if (!s)
      throw new PluginCliError(`No section "${name}".`, {
        code: "section_not_found",
        hint: "Run `bb agents sections`.",
      });
    return s;
  };
  return {
    continue: cliCommand({
      summary:
        "Apply an exact owner continuation from the receiving agent's active front-desk request",
      positionals: [
        { name: "ref", description: "Existing task ref", required: true },
        { name: "message", description: "Exact approved follow-up text", required: true },
      ],
      options: {
        queue: { type: "boolean", description: "Wait for the current worker turn to finish" },
      },
      run: async ({ positionals, options }, ctx) => {
        const role = ctx.threadId ? rt.roles.get(ctx.threadId) : undefined;
        if (role?.role !== "front-desk")
          throw new PluginCliError(
            "Continue requires the receiving agent's active front-desk request.",
            {
              code: "owner_continuation_required",
            },
          );
        const slug = role.slug;
        return rt.store.run(slug, async () => {
          const args = {
            ref: positionals.ref,
            message: positionals.message,
            mode: options.queue ? ("queue" as const) : ("steer" as const),
          };
          const task = rt.store.task(slug, args.ref);
          if (
            !task ||
            !(await rt.solicitedNow(slug)) ||
            !ownerContinuationOfTurn(rt, slug, task, args)
          )
            throw new PluginCliError("No matching verified owner continuation for that work.", {
              code: "owner_continuation_required",
            });
          const result = await tellFromDesk(rt, slug, args);
          rt.noteAction(slug);
          return { exitCode: 0, stdout: JSON.stringify(result) };
        });
      },
    }),
    sections: cliCommand({
      summary: "List sections; add <name> · rename <name> <new name> · rm <name> · order <name>…",
      positionals: [
        { name: "action", description: "add | rename | rm | order", required: false },
        { name: "names", description: "Section names", required: false, variadic: true },
      ],
      options: { json },
      run: async ({ positionals, options }, ctx) => {
        // B-199 (Security's audit H6): not from the plugin's own threads.
        if (positionals.action) await refuseFromAgentWork(rt, ctx.threadId, "Sections");
        const list = rt.store.sections.sections.map((s) => ({ ...s }));
        const names = positionals.names ?? [];
        const action = positionals.action;
        if (action === "add") {
          const name = names.join(" ").trim();
          await saveSections(rt, [...list, { name, collapsed: false }]);
          return out(options.json, { added: name }, `Added «${name}».`);
        }
        if (action === "rename") {
          const [from, ...rest] = names;
          const s = sectionByName(from ?? "");
          const to = rest.join(" ").trim();
          await saveSections(
            rt,
            list.map((x) => (x.id === s.id ? { ...x, name: to } : x)),
          );
          return out(options.json, { renamed: to }, `Renamed to «${to}».`);
        }
        if (action === "rm") {
          const s = sectionByName(names.join(" "));
          await saveSections(
            rt,
            list.filter((x) => x.id !== s.id),
          );
          return out(
            options.json,
            { removed: s.name },
            `Removed «${s.name}»; its agents are unassigned.`,
          );
        }
        if (action === "order") {
          const ordered = names.map((n) => sectionByName(n));
          const rest = list.filter((x) => !ordered.some((o) => o.id === x.id));
          await saveSections(rt, [...ordered, ...rest]);
          return out(
            options.json,
            { order: [...ordered, ...rest].map((s) => s.name) },
            "Order saved.",
          );
        }
        if (action) throw new PluginCliError(`Unknown action "${action}".`, { code: "usage" });
        const rows = list.map((s) => ({
          name: s.name,
          collapsed: s.collapsed,
          agents: rt.store
            .slugs()
            .map((x) => rt.store.require(x).agent)
            .filter((a) => a.sectionId === s.id && !a.archivedAt)
            .sort((a, b) => a.order - b.order)
            .map((a) => a.name),
        }));
        const text = rows.length
          ? rows
              .map(
                (r) => `${r.name}${r.collapsed ? " (folded)" : ""}: ${r.agents.join(", ") || "—"}`,
              )
              .join("\n")
          : "No sections.";
        return out(options.json, rows, text);
      },
    }),
    set: cliCommand({
      summary:
        "Change an agent: --section <name> | --no-section, --model, --provider, --reasoning (front desk), --worker-model, --worker-provider, --worker-reasoning | --no-worker-model (its workers), --emoji, --tags, --sync on|off, --delegates <agents> | --no-delegates, --super-delegates <agents> | --no-super-delegates, --notes-limit <n> | default, --test on|off",
      positionals: [{ name: "slug", description: "Agent slug", required: true }],
      options: {
        "user-words": userWords,
        section: { type: "string", description: "Section name" },
        "no-section": { type: "boolean", description: "Move to Unassigned" },
        model: { type: "string", description: "Default model id ('default' = the plugin default)" },
        provider: {
          type: "string",
          description: "Provider id for --model, such as codex (default: the front-desk provider)",
        },
        reasoning: { type: "string", description: "Reasoning level for --model" },
        "worker-model": {
          type: "string",
          description:
            "Model id for the work this agent starts (AGT-310); the provider is found in the catalogs when not given",
        },
        "worker-provider": { type: "string", description: "Provider id for --worker-model" },
        "worker-reasoning": {
          type: "string",
          description: "Reasoning level for --worker-model (default: the model's own)",
        },
        "no-worker-model": {
          type: "boolean",
          description: "Workers use the plugin default worker model again",
        },
        emoji: { type: "string", description: "One emoji as the picture" },
        tags: { type: "string", description: "Shared-memory topic tags, comma-separated" },
        sync: { type: "string", description: "Copy notes to shared memory: on | off" },
        delegates: {
          type: "string",
          description:
            "Agent slugs, comma-separated, whose requests count as yours for technical work",
        },
        "no-delegates": { type: "boolean", description: "Remove all delegates" },
        "super-delegates": {
          type: "string",
          description:
            "Agent slugs, comma-separated, whose requests count as yours for this agent in full, its setup included (they become delegates too)",
        },
        "no-super-delegates": {
          type: "boolean",
          description: "Take super-rights from all delegates (they stay delegates)",
        },
        "notes-limit": {
          type: "string",
          description: "Notes limit in characters (1000–30000), or 'default' (15000)",
        },
        test: {
          type: "string",
          description:
            "A quiet test agent: on | off (no pushes, no shared memory, asks only test agents)",
        },
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        const slug = needAgent(positionals.slug);
        // Owner 02.12 (AGT-213): another agent's section, picture, delegates and
        // tags from an agent's own thread; everything else stays the user's.
        // Delegates grant the user's rights over the agent: the user's own (Security, 0.4.7).
        const setup = ["section", "no-section", "emoji", "tags", "json"];
        const asked = Object.entries(options)
          .filter(([, v]) => v !== undefined && v !== false)
          .map(([k]) => k);
        // Security no. 13 / Architect's L4 (0.5.10): the setup keys are not refused from
        // a spawned thread; configuring an agent is not one of the three bans.
        if (asked.every((k) => setup.includes(k)))
          refuseOtherAgentSetup(rt, ctx.threadId, slug, "An agent's settings");
        else
          await refuseFromAgentWork(
            rt,
            ctx.threadId,
            "An agent's settings",
            slug,
            options["user-words"],
          );
        // Owner 02.12: who speaks for the agent is the user's, or an existing super
        // delegate's: the user's command behind a thread never lets its agent name itself.
        const trust = ["delegates", "no-delegates", "super-delegates", "no-super-delegates"];
        if (ctx.threadId && pluginThread(rt, ctx.threadId) && asked.some((k) => trust.includes(k)))
          refuseSelfPromotion(rt, ctx.threadId, slug, [
            options.delegates ?? "",
            options["super-delegates"] ?? "",
          ]);
        const sectionId = options["no-section"]
          ? null
          : options.section
            ? sectionByName(options.section).id
            : undefined;
        const model =
          options.model === "default"
            ? null
            : options.model
              ? {
                  ...(options.provider ? { provider: options.provider } : {}),
                  model: options.model,
                  reasoning: options.reasoning ?? "medium",
                }
              : undefined;
        if ((options.reasoning || options.provider) && !options.model)
          throw new PluginCliError("--provider and --reasoning go with --model.", {
            code: "usage",
          });
        if ((options["worker-provider"] || options["worker-reasoning"]) && !options["worker-model"])
          throw new PluginCliError(
            "--worker-provider and --worker-reasoning go with --worker-model.",
            {
              code: "usage",
            },
          );
        if (options["worker-model"] && options["no-worker-model"])
          throw new PluginCliError("--worker-model or --no-worker-model, not both.", {
            code: "usage",
          });
        const workerModel = options["no-worker-model"]
          ? null
          : options["worker-model"]
            ? {
                ...(options["worker-provider"] ? { provider: options["worker-provider"] } : {}),
                model: options["worker-model"],
                ...(options["worker-reasoning"] ? { reasoning: options["worker-reasoning"] } : {}),
              }
            : undefined;
        if (options.sync && options.sync !== "on" && options.sync !== "off")
          throw new PluginCliError("--sync takes on or off.", { code: "usage" });
        if (options.test && options.test !== "on" && options.test !== "off")
          throw new PluginCliError("--test takes on or off.", { code: "usage" });
        const a = await updateAgent(rt, {
          slug,
          ...(sectionId !== undefined ? { sectionId } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(workerModel !== undefined ? { workerModel } : {}),
          ...(options.emoji ? { emoji: options.emoji } : {}),
          ...(options.tags !== undefined
            ? {
                hindsightTags: options.tags
                  .split(",")
                  .map((t) => t.trim())
                  .filter(Boolean),
              }
            : {}),
          ...(options.sync ? { hindsightSync: options.sync === "on" } : {}),
          ...(options.test ? { quietTest: options.test === "on" } : {}),
          ...(options["notes-limit"] !== undefined
            ? {
                notesLimit:
                  options["notes-limit"] === "default" ? null : Number(options["notes-limit"]),
              }
            : {}),
          ...(options["no-delegates"]
            ? { delegates: [] }
            : options.delegates !== undefined
              ? {
                  delegates: options.delegates
                    .split(",")
                    .map((d) => d.trim())
                    .filter(Boolean)
                    .map(needAgent),
                }
              : {}),
          ...(options["no-super-delegates"]
            ? { superDelegates: [] }
            : options["super-delegates"] !== undefined
              ? {
                  superDelegates: options["super-delegates"]
                    .split(",")
                    .map((d) => d.trim())
                    .filter(Boolean)
                    .map(needAgent),
                }
              : {}),
        });
        return out(options.json, a, `Saved ${a.name}.`);
      },
    }),
    avatar: cliCommand({
      summary: "Set the picture: --file <png|jpg|webp ≤512 KB> | --clear",
      positionals: [{ name: "slug", description: "Agent slug", required: true }],
      options: {
        "user-words": userWords,
        file: { type: "string", description: "Image file" },
        clear: { type: "boolean", description: "Back to initials" },
        generate: { type: "boolean", description: "Not available yet" },
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        // B-199 (Security's audit H6): not from the plugin's own threads.
        const slug = needAgent(positionals.slug);
        await refuseFromAgentWork(
          rt,
          ctx.threadId,
          "An agent's picture",
          slug,
          options["user-words"],
        );
        if (options.generate)
          throw new PluginCliError(
            "Generating a picture is not built yet; use --file or an emoji.",
            { code: "not_built" },
          );
        if (options.clear) {
          await removeAvatar(rt, slug);
          return out(options.json, { cleared: true }, "Picture removed.");
        }
        if (!options.file) throw new PluginCliError("Give --file or --clear.", { code: "usage" });
        // The same guard as a pinned file; keys, agent data and .env are never read.
        const guard = await mayCopy(options.file, rt.store.root, join(rt.store.dir(slug), "kept"));
        if (!guard.ok) throw new PluginCliError(`Not read: ${guard.reason}.`, { code: "refused" });
        if (guard.size > 512 * 1024)
          throw new PluginCliError("The image is larger than 512 KB.", { code: "too_large" });
        const bytes = await readFile(guard.real);
        const mime = bytes[0] === 0x89 ? "png" : bytes[0] === 0xff ? "jpeg" : "webp";
        const v = await setAvatar(
          rt,
          slug,
          `data:image/${mime};base64,${bytes.toString("base64")}`,
        );
        return out(options.json, { v }, "Picture set.");
      },
    }),
    access: cliCommand({
      summary:
        "An agent's access file (hosts, write dirs, mach services, single MCP tools whose calls then skip the classifier): list · add <host|dir|mach|allow|cli> <value>… · remove <host|dir|mach|allow> <value>…. From an agent's thread only on the user's proven word (their own turn, --user-words or a relay); make the change first in the turn, before reading results or memory.",
      positionals: [
        { name: "slug", description: "Agent slug", required: true },
        { name: "action", description: "list | add | remove", required: false },
        { name: "kind", description: "host | dir | mach | allow | cli", required: false },
        { name: "values", description: "Values", required: false, variadic: true },
      ],
      options: {
        "user-words": userWords,
        json,
        reason: { type: "string" as const, description: "Why (kept in the access log)" },
      },
      run: async ({ positionals, options }, ctx) => {
        const slug = needAgent(positionals.slug);
        const action = positionals.action ?? "list";
        if (action === "list") {
          const v = accessView(rt, slug);
          const { book } = bookOf(rt, slug);
          const src = new Map(book.grants.map((g) => [g.entry, g]));
          const rows = v.entries.map((e) => {
            const g = src.get(entryId(e));
            return {
              kind: e.kind,
              value: e.value,
              source: g?.source ?? "user",
              date: g?.date?.slice(0, 10) ?? null,
            };
          });
          const head =
            v.state === "no-folder"
              ? "No folder yet: the agent gets its access file with its first message or run."
              : v.state === "invalid"
                ? `${v.file}: not valid JSON (${v.why}); the plugin leaves it as is. Fix or delete it.`
                : v.state === "unreadable"
                  ? `${v.file}: unreadable (${v.why}); the plugin leaves it as is. Fix its permissions or what is at that path.`
                  : v.state === "missing"
                    ? `${v.file}: missing; the next plugin start creates it.`
                    : `${v.file}`;
          return out(
            options.json,
            { file: v.file, state: v.state, entries: rows },
            [
              head,
              ...rows.map(
                (r) => `${r.kind} ${r.value}  (${r.source}${r.date ? `, ${r.date}` : ""})`,
              ),
            ].join("\n"),
          );
        }
        if (action !== "add" && action !== "remove")
          throw new PluginCliError("Use list, add or remove.", { code: "usage" });
        // AGT-345 (D-039): the user, in their own terminal or BB thread, or an agent's
        // thread on the user's own message as the plugin proves it (userApprovedChange).
        const approval = await refuseFromAgentWork(
          rt,
          ctx.threadId,
          "An agent's access",
          slug,
          options["user-words"],
          { proofRequired: true },
        );
        const kind = positionals.kind as AccessKind | undefined;
        const values = positionals.values ?? [];
        if (positionals.kind === "cli") {
          const [name] = values;
          if (action !== "add" || !name || values.length !== 1)
            throw new PluginCliError("Use add cli <gh|wrangler|gws>. Remove access per entry.", {
              code: "usage",
            });
          try {
            const recipe = await rt.store.run(slug, () =>
              grantRecipeAccess(
                rt,
                slug,
                name,
                options.reason ?? "added by the user (CLI recipe)",
                approval ? (approval.user?.text ?? null) : undefined,
              ),
            );
            return out(options.json, recipe, recipe.line);
          } catch (error) {
            throw new PluginCliError((error as Error).message, { code: "access" });
          }
        }
        if (!kind || !ACCESS_KINDS.includes(kind) || !values.length)
          throw new PluginCliError(
            "Give a kind (host, dir, mach or allow) and at least one value.",
            {
              code: "usage",
            },
          );
        const key = { host: "hosts", dir: "dirs", mach: "machLookup", allow: "allow" }[kind];
        const input = { [key]: values };
        try {
          if (action === "add") {
            const r = await rt.store.run(slug, () =>
              grantAccess(
                rt,
                slug,
                {
                  ...input,
                  reason: options.reason ?? "added by the user (CLI)",
                  ...(approval?.user
                    ? { userQuote: `${approval.label}: ${approval.user.text}` }
                    : {}),
                },
                approval && approval.path !== "self" ? APPROVAL_SOURCE[approval.path] : "cli",
                ctx.threadId,
              ),
            );
            return out(options.json, r, r.line);
          }
          const removed = await rt.store.run(slug, async () => revokeAccess(rt, slug, input));
          return out(
            options.json,
            { removed },
            removed.length
              ? `Removed ${removed.map((e) => e.value).join(", ")}.`
              : "Nothing to remove.",
          );
        } catch (err) {
          throw new PluginCliError((err as Error).message, { code: "access" });
        }
      },
    }),
    notes: cliCommand({
      summary: "List notes; add <text> · rm <number>",
      positionals: [
        { name: "slug", description: "Agent slug", required: true },
        { name: "action", description: "add | rm", required: false },
        { name: "rest", description: "Text or number", required: false, variadic: true },
      ],
      options: { json, "user-words": userWords },
      run: async ({ positionals, options }, ctx) => {
        const slug = needAgent(positionals.slug);
        const rest = (positionals.rest ?? []).join(" ").trim();
        if (positionals.action === "add") {
          // Security no. 13 / Architect's L4 (0.5.10): not refused from a spawned thread.
          refuseOtherAgentSetup(rt, ctx.threadId, slug, "Notes");
        }
        if (positionals.action === "rm")
          await refuseFromAgentWork(rt, ctx.threadId, "Notes", slug, options["user-words"]);
        if (positionals.action === "add") {
          // A note written from an agent's thread is that agent's, never «by the user».
          const fromAgent = !!ctx.threadId && pluginThread(rt, ctx.threadId);
          const author = fromAgent ? threadAgent(rt, ctx.threadId as string).agent : null;
          const n = await notesSave(rt, {
            slug,
            text: rest,
            by: fromAgent ? "agent" : "user",
            from: author && author !== slug ? author : undefined,
          });
          return out(options.json, n, "Note saved.");
        }
        const view = await notesList(rt, slug);
        if (positionals.action === "rm") {
          const note = view.notes[Number(rest) - 1];
          if (!note) throw new PluginCliError(`No note number ${rest}.`, { code: "not_found" });
          await notesRemove(rt, slug, note.id);
          return out(options.json, { removed: note.text }, "Note removed.");
        }
        if (positionals.action)
          throw new PluginCliError("Use add <text> or rm <number>.", { code: "usage" });
        const text = view.notes.length
          ? view.notes
              .map(
                (n, i) =>
                  `${i + 1}. ${n.text}  (${day(n.createdAt)}, ${n.by === "user" ? "you" : "agent"}, ${n.sync.state})`,
              )
              .join("\n")
          : "No notes.";
        return out(
          options.json,
          { ...view, notes: view.notes.map(({ id: _id, ...n }) => n) },
          `${text}\n${view.used} of ${view.limit} characters`,
        );
      },
    }),
    skills: cliCommand({
      summary: "Skills of an agent, which its workers read: add <folder with SKILL.md> · rm <name>",
      positionals: [
        { name: "slug", description: "Agent slug", required: true },
        { name: "action", description: "add | rm", required: false },
        { name: "rest", description: "Skill folder or name", required: false, variadic: true },
      ],
      options: { json, "user-words": userWords },
      run: async ({ positionals, options }, ctx) => {
        const slug = needAgent(positionals.slug);
        const rest = (positionals.rest ?? []).join(" ").trim();
        const approval =
          positionals.action === "add" || positionals.action === "rm"
            ? await refuseFromAgentWork(rt, ctx.threadId, "Skills", slug, options["user-words"], {
                selfOk: true,
              })
            : undefined;
        const selfThread = approval?.path === "self" ? ctx.threadId : undefined;
        try {
          if (positionals.action === "add") {
            if (!rest) throw new PluginCliError("Give the skill folder.", { code: "usage" });
            const ref = await addAgentSkill(rt, slug, rest, selfThread);
            return out(options.json, ref, `Skill ${ref.name} added: ${ref.path}`);
          }
          if (positionals.action === "rm") {
            if (!rest) throw new PluginCliError("Give the skill name.", { code: "usage" });
            await removeAgentSkill(rt, slug, rest, selfThread);
            return out(options.json, { removed: rest }, `Skill ${rest} removed.`);
          }
        } catch (err) {
          if (err instanceof PluginCliError) throw err;
          throw new PluginCliError(err instanceof Error ? err.message : String(err), {
            code: "invalid",
          });
        }
        if (positionals.action)
          throw new PluginCliError("Use add <folder> or rm <name>.", { code: "usage" });
        const skills = rt.store.require(slug).agent.skills ?? [];
        return out(options.json, { skills }, skillsText(skills));
      },
    }),
    files: cliCommand({
      summary: "Files and links from results (--pinned: only pinned)",
      positionals: [{ name: "slug", description: "Agent slug", required: true }],
      options: { pinned: { type: "boolean", description: "Only pinned" }, json },
      run: async ({ positionals, options }) => {
        const slug = needAgent(positionals.slug);
        const items = artifactsList(rt, slug).filter((a) => !options.pinned || a.pinned);
        const text = items.length
          ? items
              .map(
                (a) =>
                  `${a.pinned ? "📌 " : ""}${a.label}  — ${a.taskTitle}, ${day(a.ts)}${a.missing ? " (missing)" : ""}`,
              )
              .join("\n")
          : "No files.";
        return out(
          options.json,
          items.map(({ id: _i, anchor: _a, ...a }) => a),
          text,
        );
      },
    }),
    starred: cliCommand({
      summary: "Starred messages and results",
      positionals: [{ name: "slug", description: "Agent slug", required: true }],
      options: { json },
      run: async ({ positionals, options }) => {
        const slug = needAgent(positionals.slug);
        const rows = starsList(rt, slug);
        const text = rows.length
          ? rows
              .map((r) => `★ ${r.text.split("\n")[0]}\n  ${r.title ?? r.by} · ${day(r.ts)}`)
              .join("\n")
          : "Nothing starred.";
        return out(
          options.json,
          rows.map(({ key: _k, anchor: _a, ...r }) => r),
          text,
        );
      },
    }),
    memory: cliCommand({
      summary: "Shared memory status (--flush: send pending notes now)",
      options: { flush: { type: "boolean", description: "Send pending notes now" }, json },
      run: async ({ options }, ctx) => {
        // Security's re-check of H6: not from the plugin's own threads.
        if (options.flush) await refuseFromAgentWork(rt, ctx.threadId, "Shared memory");
        if (options.flush && rt.memory) {
          await rt.memory.hs.health();
          await rt.memory.flush(true);
        }
        const st = rt.memory?.status() ?? {
          state: "off",
          downSince: null,
          reason: null,
          pending: 0,
          failed: 0,
        };
        const head =
          st.state === "off"
            ? `Shared memory is off${st.reason ? `: ${st.reason}` : ""}.`
            : st.state === "ok"
              ? "Shared memory: connected."
              : `Shared memory can't be reached since ${st.downSince ?? "?"}${st.reason ? ` (${st.reason})` : ""}.`;
        return out(options.json, st, `${head}\nPending: ${st.pending} · failed: ${st.failed}`);
      },
    }),
    check: cliCommand({
      // B-029 (ADR-0021 criterion): a test command stays out of the general
      // help; it is kept because it only reads (nothing is sent, no check skipped).
      hidden: true,
      summary:
        "For tests: run the send check on a question an agent would write into a thread; nothing is sent",
      positionals: [
        { name: "slug", description: "Agent slug", required: true },
        { name: "text", description: "The agent's question", required: true, variadic: true },
      ],
      options: {
        thread: { type: "string", required: true, description: "Thread id" },
        request: { type: "string", description: "The user's request it answers" },
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        // Security's re-check of H6: not from the plugin's own threads.
        await refuseFromAgentWork(rt, ctx.threadId, "The send check");
        const slug = needAgent(positionals.slug);
        const t = await rt.sdk.threads.get({ threadId: options.thread });
        const title = scrub(t.title ?? t.titleFallback ?? "Thread") || "Thread";
        const name = rt.store.require(slug).agent.name;
        const g = await gate(rt, slug, {
          kind: "ask",
          threadId: t.id,
          title,
          projectId: t.projectId,
          text: askText(name, positionals.text.join(" ")),
          userRequest: options.request ?? null,
          similar: [],
          tainted: false,
        });
        const r =
          "send" in g
            ? { would: "send", check: g.check, note: g.note }
            : { would: "block", reason: g.block, check: g.check };
        return out(
          options.json,
          r,
          "send" in g
            ? `Would send (${g.check.result}, ${g.check.model}).${g.note ? ` ${g.note}` : ""}`
            : `Would stop it: ${g.block}`,
        );
      },
    }),
    bind: cliCommand({
      summary: "Bind a thread to an agent",
      positionals: [{ name: "slug", description: "Agent slug", required: true }],
      options: {
        thread: { type: "string", required: true, description: "Thread id" },
        json,
        "user-words": userWords,
      },
      run: async ({ positionals, options }, ctx) => {
        const slug = needAgent(positionals.slug);
        await refuseFromAgentWork(rt, ctx.threadId, "Bindings", slug, options["user-words"]);
        await setThread(rt, options.thread, slug);
        return out(options.json, { ok: true }, "Bound.");
      },
    }),
    trust: cliCommand({
      summary:
        "Let an agent's messages into a thread you bound to it (and its subthreads) go even while the send check is unavailable (--off undoes)",
      positionals: [{ name: "slug", description: "Agent slug", required: true }],
      options: {
        thread: { type: "string", required: true, description: "Thread id" },
        off: { type: "boolean", description: "Hold messages again while the check is down" },
        yes: { type: "boolean", description: "Confirm" },
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        await refuseFromAgentWork(rt, ctx.threadId, "Trust");
        const slug = needAgent(positionals.slug);
        const on = !options.off;
        if (on && !options.yes) {
          const t = await rt.sdk.threads.get({ threadId: options.thread }).catch(() => null);
          throw new PluginCliError(
            `«${t?.title ?? t?.titleFallback ?? options.thread}» (${rt.projectName(t?.projectId ?? "") ?? "?"}): the agent's messages would go there even when the send check is down. Run again with --yes.`,
            { code: "usage" },
          );
        }
        const r = await setTrusted(rt, slug, options.thread, on);
        return out(
          options.json,
          { ok: true, trusted: on, title: r.title },
          on
            ? `«${r.title}» is trusted: messages go there even when the send check is down.`
            : `«${r.title}»: messages wait for you again while the send check is down.`,
        );
      },
    }),
    unbind: cliCommand({
      summary: "Remove a thread's agent",
      options: { thread: { type: "string", required: true, description: "Thread id" }, json },
      run: async ({ options }, ctx) => {
        await refuseFromAgentWork(rt, ctx.threadId, "Bindings");
        await setThread(rt, options.thread, null);
        return out(options.json, { ok: true }, "Unbound.");
      },
    }),
    own: cliCommand({
      summary: "Make an agent the owner of a project (--existing also binds its threads)",
      positionals: [{ name: "slug", description: "Agent slug", required: true }],
      options: {
        project: { type: "string", required: true, description: "Project id" },
        existing: { type: "boolean", description: "Also bind the existing root threads" },
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        await refuseFromAgentWork(rt, ctx.threadId, "Project owners", needAgent(positionals.slug));
        const r = await setProject(
          rt,
          options.project,
          needAgent(positionals.slug),
          options.existing ?? false,
        );
        return out(options.json, r, `Owner set${r.bound ? `; bound ${r.bound} threads` : ""}.`);
      },
    }),
    disown: cliCommand({
      summary: "Remove a project's owner",
      options: { project: { type: "string", required: true, description: "Project id" }, json },
      run: async ({ options }, ctx) => {
        await refuseFromAgentWork(rt, ctx.threadId, "Project owners");
        await setProject(rt, options.project, null);
        return out(options.json, { ok: true }, "Owner removed.");
      },
    }),
    "routine list": cliCommand({
      summary: "List an agent's routines: title, schedule, state, next and last run",
      positionals: [{ name: "slug", description: "Agent slug", required: true }],
      options: { json },
      run: async ({ positionals, options }) => {
        const rows = routineRows(rt, needAgent(positionals.slug));
        const text = rows.length
          ? rows
              .map(
                (r) =>
                  `«${r.title}» · ${r.label} · ${r.state}${r.next ? ` · next ${r.next}` : ""}${r.trigger === "hook" ? " · fire only" : r.trigger === "thread" ? " · on thread failure" : ""}${r.last ? ` · last ${r.last.at} ${r.last.status}` : ""} · ${r.runs24h} in 24 h`,
              )
              .join("\n")
          : "No routines.";
        return out(options.json, rows, text);
      },
    }),
    "routine add": cliCommand({
      summary:
        "Add routines to an agent from JSON, paused: the user turns each on in the Routines panel",
      positionals: [{ name: "slug", description: "Agent slug", required: true }],
      options: {
        "user-words": userWords,
        file: {
          type: "string",
          description:
            "JSON file: one routine or an array ({title, label, when, brief, …} as agents_routine_save)",
        },
        spec: { type: "string", description: "The same JSON inline, instead of --file" },
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        // B-199 (Security's audit H6): not from the plugin's own threads.
        const slug = needAgent(positionals.slug);
        await refuseFromAgentWork(rt, ctx.threadId, "Routines", slug, options["user-words"]);
        const rows = await importRoutines(
          rt,
          await readSpecs(rt, ctx.threadId, options),
          needAgent,
          slug,
        );
        return importOut(options.json, rows);
      },
    }),
    "routine update": cliCommand({
      summary:
        "Change one of an agent's own routines: only the fields given change (schedule, model, browser, report and pause stay). From its worker: on the user's message behind the work, or --user-words",
      positionals: [
        { name: "slug", description: "Agent slug", required: true },
        { name: "routine", description: "The routine's title or id", required: true },
      ],
      options: {
        title: { type: "string", description: "New title" },
        brief: { type: "string", description: "New brief: what each run does" },
        "brief-file": { type: "string", description: "Read the new brief from this file" },
        when: {
          type: "string",
          description: "New schedule as JSON, as agents_routine_save `when`; needs --label",
        },
        label: { type: "string", description: "The schedule in the user's words" },
        kind: { type: "string", description: "text, architecture, judge, ui or other" },
        where: {
          type: "string",
          description: 'JSON: {"mode":"scratch"} or {"mode":"read","path":…}',
        },
        provider: { type: "string", description: "Provider; an empty value clears it" },
        model: { type: "string", description: "Model; an empty value clears it" },
        reasoning: { type: "string", description: "Reasoning; an empty value clears it" },
        report: { type: "string", description: "when-something or always" },
        wake: { type: "boolean", description: "The agent gets each result" },
        "no-wake": { type: "boolean", description: "The agent does not get each result" },
        computer: { type: "boolean", description: "Each run uses the agent's own browser" },
        "no-computer": { type: "boolean", description: "Runs without the agent's browser" },
        "user-words": userWords,
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        const slug = needAgent(positionals.slug);
        const words = options["user-words"];
        const approval =
          ctx.threadId && pluginThread(rt, ctx.threadId)
            ? routineUpdateApproval(rt, ctx.threadId, slug, words)
            : await refuseFromAgentWork(rt, ctx.threadId, "Routines", slug, words);
        if (ctx.threadId && pluginThread(rt, ctx.threadId) && !approval)
          throw new PluginCliError(USER_WORDS_REFUSED, { code: "forbidden" });
        const usage = (m: string) => new PluginCliError(m, { code: "usage" });
        const parse = <T>(name: string, v: string | undefined): T | undefined => {
          if (v === undefined) return undefined;
          try {
            return JSON.parse(v) as T;
          } catch {
            throw usage(`--${name} is not valid JSON.`);
          }
        };
        if (options.brief !== undefined && options["brief-file"])
          throw usage("Give the brief as --brief or --brief-file, not both.");
        const file = options["brief-file"];
        // AGT-459: from an agent's thread only its own folders; a regular file, at most 16 KB.
        const brief =
          file !== undefined
            ? await readCliFile(rt, ctx.threadId, file, BRIEF_FILE_MAX_BYTES)
            : options.brief;
        if (options.wake && options["no-wake"]) throw usage("--wake or --no-wake, not both.");
        if (options.computer && options["no-computer"])
          throw usage("--computer or --no-computer, not both.");
        const cleared = (v: string | undefined) => (v === undefined ? undefined : v.trim() || null);
        const raw = {
          ...(options.title !== undefined ? { title: options.title } : {}),
          ...(brief !== undefined ? { brief } : {}),
          ...(options.when !== undefined ? { when: parse<unknown>("when", options.when) } : {}),
          ...(options.label !== undefined ? { label: options.label } : {}),
          ...(options.kind !== undefined ? { kind: options.kind } : {}),
          ...(options.where !== undefined ? { where: parse<unknown>("where", options.where) } : {}),
          ...(options.provider !== undefined ? { provider: cleared(options.provider) } : {}),
          ...(options.model !== undefined ? { model: cleared(options.model) } : {}),
          ...(options.reasoning !== undefined ? { reasoning: cleared(options.reasoning) } : {}),
          ...(options.report !== undefined ? { report: options.report } : {}),
          ...(options.wake ? { wake: true } : options["no-wake"] ? { wake: false } : {}),
          ...(options.computer
            ? { computer: true }
            : options["no-computer"]
              ? { computer: false }
              : {}),
        };
        if (!Object.keys(raw).length) throw usage("Give at least one field to change.");
        const checked = updateSpec.safeParse(raw);
        if (!checked.success)
          throw usage(
            `Not changed: ${checked.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`,
          );
        const args = checked.data as unknown as Parameters<typeof updateRoutine>[3];
        let r: Awaited<ReturnType<typeof updateRoutine>>;
        try {
          r = await updateRoutine(
            rt,
            slug,
            positionals.routine,
            args,
            {
              via:
                approval && approval.path !== "self"
                  ? approval.path === "turn"
                    ? "user-turn"
                    : approval.path === "words"
                      ? "user-words"
                      : "relay"
                  : "cli",
              user: approval?.user ? { text: approval.user.text, ts: approval.user.ts } : null,
            },
            undefined,
            !(ctx.threadId && pluginThread(rt, ctx.threadId)),
          );
        } catch (err) {
          throw new PluginCliError((err as Error).message, { code: "usage" });
        }
        const text = `«${r.title}» (${r.id}): ${r.changed.length ? `changed ${r.changed.join(", ")}` : "nothing changed"} · rev ${r.rev}${r.next[0] ? ` · next ${r.next[0]} (${r.timezone})` : ""}${r.paused ? ` · still paused (${r.paused})` : ""}`;
        return out(options.json, r, text);
      },
    }),
    import: cliCommand({
      summary:
        "Add agents from Markdown files (front matter name/description/emoji, body = instructions), each archived until switched on",
      positionals: [
        {
          name: "path",
          description: "Absolute path of a .md file or a folder of them",
          required: true,
          variadic: true,
        },
      ],
      options: {
        "dry-run": { type: "boolean", description: "Only list what would be created" },
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        // B-199 (Security's audit H6): not from the plugin's own threads.
        await refuseFromAgentWork(rt, ctx.threadId, "Agents");
        const dry = !!options["dry-run"];
        let rows: Awaited<ReturnType<typeof importAgents>>;
        try {
          rows = await importAgents(rt, positionals.path, { dryRun: dry });
        } catch (err) {
          throw new PluginCliError((err as Error).message, { code: "usage" });
        }
        const failed = rows.some((r) => r.state === "error");
        return {
          exitCode: failed ? 1 : 0,
          stdout: options.json ? JSON.stringify(rows) : importAgentsText(rows, dry),
        };
      },
    }),
    "routine import": cliCommand({
      summary:
        "Add routines to several agents from one JSON array ({agent, args} items), all paused",
      positionals: [{ name: "file", description: "JSON file", required: true }],
      options: { json },
      run: async ({ positionals, options }, ctx) => {
        // B-199 (Security's audit H6): not from the plugin's own threads.
        await refuseFromAgentWork(rt, ctx.threadId, "Routines");
        const rows = await importRoutines(
          rt,
          await readSpecs(rt, ctx.threadId, { file: positionals.file }),
          needAgent,
          null,
        );
        return importOut(options.json, rows);
      },
    }),
    pause: cliCommand({
      summary:
        "Emergency pause (AGT-133): no routine, probe or new work starts for an agent, or for all with --all; the user's own messages are still answered",
      positionals: [{ name: "slug", description: "Agent slug (or --all)", required: false }],
      options: { all: { type: "boolean", description: "Every agent (the house switch)" }, json },
      run: async ({ positionals, options }, ctx) => {
        // Security 0.4.2 (low): a worker or front desk cannot pause the house.
        await refuseFromAgentWork(rt, ctx.threadId, "The emergency pause");
        if (options.all) setHousePause(rt, true);
        else {
          if (!positionals.slug) throw new Error("Name an agent, or pass --all.");
          const slug = needAgent(positionals.slug);
          await rt.store.run(slug, () => setAgentPause(rt, slug, true));
        }
        const what = options.all ? "all agents" : String(positionals.slug);
        return out(options.json, { paused: what }, `Emergency pause on for ${what}.`);
      },
    }),
    resume: cliCommand({
      summary: "Ends the emergency pause for an agent, or for all with --all (the user only)",
      positionals: [{ name: "slug", description: "Agent slug (or --all)", required: false }],
      options: { all: { type: "boolean", description: "Every agent (the house switch)" }, json },
      run: async ({ positionals, options }, ctx) => {
        // Only the user ends a pause: never an agent's own thread.
        await refuseFromAgentWork(rt, ctx.threadId, "The emergency pause");
        if (options.all) setHousePause(rt, false);
        else {
          if (!positionals.slug) throw new Error("Name an agent, or pass --all.");
          const slug = needAgent(positionals.slug);
          await rt.store.run(slug, () => setAgentPause(rt, slug, false));
        }
        const what = options.all ? "all agents" : String(positionals.slug);
        const still =
          !options.all && housePause(rt) ? " The pause for all agents is still on." : "";
        return out(options.json, { resumed: what }, `Emergency pause off for ${what}.${still}`);
      },
    }),
    status: cliCommand({
      summary:
        "One summary across agents: what waits on you, done in 24 h, running, next (queued work and routine runs)",
      options: { json },
      run: async ({ options }) => {
        const agents = rt.store.slugs().map((slug) => {
          const rec = rt.store.require(slug);
          return {
            name: rec.agent.name,
            archived: !!rec.agent.archivedAt,
            tasks: rec.tasks.tasks,
            waiting: waitingOfAgent(rec.agent, rec.tasks.tasks, rt.store.view(slug)),
            routines: rec.routines.routines,
          };
        });
        const s = houseStatus(agents, Date.now());
        return out(options.json, s, statusText(s, serverTimezone()));
      },
    }),
    doctor: cliCommand({
      summary:
        "Check the setup when an agent does not answer: versions, providers and models, front-desk settings, folders, each agent's front-desk state and recent plugin warnings. No message text, names or personal paths: safe to paste to the plugin's author",
      options: { json },
      run: async ({ options }) => {
        const f = await doctorFacts(rt);
        return out(options.json, f, doctorText(f));
      },
    }),
    stats: cliCommand({
      summary:
        "Local metrics of the last days: new and reused threads, front-desk context, silent turns, refusals by reason, probe checks, runs, quiet share and cost",
      options: {
        days: { type: "string", description: "How many days back (default 7, at most 90)" },
        by: { type: "string", description: "Group token usage by agent or circle" },
        json,
      },
      run: async ({ options }) => {
        const days = Math.min(90, Math.max(1, Number(options.days ?? 7) || 7));
        if (options.by !== undefined) {
          const by = options.by;
          if (by !== "agent" && by !== "circle")
            throw new PluginCliError("Use --by agent or --by circle.", {
              code: "invalid_grouping",
            });
          const names = new Map(
            by === "agent"
              ? rt.store.slugs().map((slug) => [slug, rt.store.require(slug).agent.name] as const)
              : rt.store.sections.sections.map(({ id, name }) => [id, name] as const),
          );
          const now = Date.now();
          const grouped = tokenStats(
            await readMetricsText(rt.store.root, now - days * 86_400_000),
            by,
            names,
            now,
            days,
          );
          return out(options.json, grouped, tokenStatsText(grouped));
        }

        const s = await readStats(rt.store.root, days);
        // B-183: probe lines name the routine by its title.
        const names: Record<string, string> = {};
        for (const slug of rt.store.slugs())
          for (const r of rt.store.get(slug)?.routines.routines ?? [])
            names[r.id] = `${rt.store.require(slug).agent.name}: ${r.title}`;
        // B-223: redirect pairs are stored as codes; names are resolved here only.
        for (const a of rt.store.slugs())
          for (const b of rt.store.slugs())
            if (a !== b)
              names[pairCode(a, b)] =
                `${rt.store.require(a).agent.name} → ${rt.store.require(b).agent.name}`;
        return out(options.json, s, statsText(s, names));
      },
    }),
    handoff: cliCommand({
      summary:
        "From a worker: when your result is in, the plugin passes it to another of the user's agents (agents_ask), so nobody has to relay it",
      positionals: [
        { name: "agent", description: "The agent's name or slug", required: true, variadic: true },
      ],
      options: { json },
      run: async ({ positionals, options }, ctx) => {
        const found = workerTaskOf(rt, ctx.threadId);
        if (!found)
          throw new PluginCliError("Only a worker of an agent can hand its result on.", {
            code: "not_a_worker",
          });
        const name = positionals.agent.join(" ").trim();
        const to = rt.store
          .slugs()
          .find(
            (s) =>
              s === name.toLowerCase() ||
              rt.store.require(s).agent.name.toLowerCase() === name.toLowerCase(),
          );
        if (!to || to === found.slug)
          throw new PluginCliError(`There is no other agent called «${name}».`, {
            code: "no_agent",
          });
        await rt.store.run(found.slug, async () => {
          found.task.handoff = to;
          await rt.store.saveTasks(found.slug);
        });
        const n = rt.store.require(to).agent.name;
        return out(
          options.json,
          { ok: true, to },
          `Your result will go to «${n}» when you end. Write it for «${n}». Go on with the work.`,
        );
      },
    }),
    ask: cliCommand({
      summary:
        "From a worker: ping another agent about a card (--card KEY) or ask without one; a repeat replaces the unread ping; the answer comes back into this thread",
      positionals: [
        { name: "agent", description: "The agent's name or slug", required: true },
        { name: "request", description: "What you need from it", required: true, variadic: true },
      ],
      options: {
        card: {
          type: "string",
          description:
            "The task card it is about (AGT-295): the request becomes your comment there, the agent gets one ping",
        },
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        const found = workerTaskOf(rt, ctx.threadId);
        if (!found)
          throw new PluginCliError(
            "Only a worker of an agent can ask with this command; a front desk uses agents_ask.",
            { code: "not_a_worker" },
          );
        const paused = pauseReason(rt, found.slug);
        if (paused) throw new PluginCliError(paused, { code: "paused" });
        const request = positionals.request.join(" ").trim();
        if (!request) throw new PluginCliError("Write the request.", { code: "empty" });
        const res = await ask(
          rt,
          found.slug,
          {
            agent: positionals.agent,
            request,
            ...(typeof options.card === "string" && options.card.trim()
              ? { card: options.card }
              : {}),
          },
          { worker: found.task, returnId: true },
        );
        if ("refused" in res) throw new PluginCliError(res.refused, { code: "ask_refused" });
        const { id } = res;
        if (res.state !== "sent")
          return out(
            options.json,
            { ok: true, state: res.state, ...(id ? { id } : {}) },
            `${res.note ?? res.state}${id ? ` Request ID: ${id}.` : ""}`,
          );
        return out(
          options.json,
          { ok: true, ...(id ? { id } : {}) },
          `Sent${id ? ` as ${id}` : ""}. The answer comes back into this thread by itself. Go on with other work, or end your turn with what you have; do not wait or poll.${id ? ` Its status, the work answering it and every reply in full: bb agents asks ${id}.` : ""}${res.note ? ` ${res.note}` : ""}`,
        );
      },
    }),
    "request-status": cliCommand({
      summary: "From a worker: read one of this work’s requests without contacting its holder",
      positionals: [{ name: "id", description: "The request ID (x_…)", required: true }],
      options: { json },
      run: async ({ positionals, options }, ctx) => {
        const found = workerTaskOf(rt, ctx.threadId);
        const id = String(positionals.id).trim();
        const status = found && requestStatus(rt, found.slug, id, found.task.ref);
        if (!status)
          throw new PluginCliError("No request of yours by that ID.", { code: "no_request" });
        return out(options.json, status, JSON.stringify(status, null, 2));
      },
    }),
    asks: cliCommand({
      summary:
        "From a worker: the requests you sent with bb agents ask: status, the work answering each, and every answer or result in full",
      positionals: [
        {
          name: "id",
          description: "One request's id (x_…); without it, all of yours",
          required: false,
        },
      ],
      options: { json },
      run: async ({ positionals, options }, ctx) => {
        const found = workerTaskOf(rt, ctx.threadId);
        if (!found)
          throw new PluginCliError("Only a worker of an agent has requests of its own to read.", {
            code: "not_a_worker",
          });
        const id =
          typeof positionals.id === "string" && positionals.id.trim() ? positionals.id : undefined;
        const res = await workerAsks(rt, found.slug, found.task, id);
        if ("refused" in res) throw new PluginCliError(res.refused, { code: "no_request" });
        return out(options.json, { requests: res }, workerAsksText(res, !!id));
      },
    }),
    result: cliCommand({
      summary:
        "From a worker in a thread the user reads: set the result's status without writing STATUS: lines (done|question|failed|nothing|step)",
      positionals: [
        { name: "status", description: "done, question, failed, nothing or step", required: true },
      ],
      options: {
        files: { type: "string", description: "Files you made, comma-separated" },
        sources: { type: "string", description: "Message ids you report, comma-separated" },
        kind: {
          type: "string",
          description: "For a step: payment, communicate, physical or other",
        },
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        const found = workerTaskOf(rt, ctx.threadId);
        if (!found)
          throw new PluginCliError("Only a worker of an agent can set its status.", {
            code: "not_a_worker",
          });
        try {
          await rt.store.run(found.slug, () =>
            setCliEnvelope(rt, found.slug, found.task, {
              status: positionals.status,
              files: (options.files ?? "").split(","),
              sources: (options.sources ?? "").split(","),
              kind: options.kind,
            }),
          );
          return out(
            options.json,
            { ok: true },
            "Set. End with your message for the user, with no STATUS: line.",
          );
        } catch (err) {
          throw new PluginCliError((err as Error).message, { code: "status_refused" });
        }
      },
    }),
    "work-card": cliCommand({
      summary: "Show the current card in the title of your worker thread",
      positionals: [{ name: "key", description: "BB Tasks card key", required: true }],
      options: { json },
      run: async ({ positionals, options }, ctx) => {
        const found = workerTaskOf(rt, ctx.threadId);
        if (!found || found.task.threadId !== ctx.threadId || found.task.state !== "running")
          throw new PluginCliError("Only a running worker can set its current card.", {
            code: "not_a_worker",
          });
        const title = await rt.store.run(found.slug, () =>
          showWorkCard(rt, found.slug, found.task, positionals.key),
        );
        return out(options.json, { title }, title);
      },
    }),
    progress: cliCommand({
      summary:
        "From a worker of long work: post one line about a finished step to the agent's chat (and the asking agent's) and go on",
      positionals: [{ name: "text", description: "The line", required: true, variadic: true }],
      options: { json },
      run: async ({ positionals, options }, ctx) => {
        const found = workerTaskOf(rt, ctx.threadId);
        if (!found)
          throw new PluginCliError("Only a worker of an agent can post a progress line.", {
            code: "not_a_worker",
          });
        try {
          const line = await rt.store.run(found.slug, () =>
            reportProgress(rt, found.slug, found.task, positionals.text.join(" ")),
          );
          return out(options.json, { ok: true, line }, "Posted. Go on with the work.");
        } catch (err) {
          throw new PluginCliError((err as Error).message, { code: "progress_refused" });
        }
      },
    }),
    "routine enable": toggleCommand(true),
    "routine disable": toggleCommand(false),
    "routine fire": cliCommand({
      summary:
        "Run a routine now through the clock's checks (pause, 15/60-min floor, daily budgets, worker slots)",
      positionals: [
        { name: "slug", description: "Agent slug", required: true },
        {
          name: "routine",
          description:
            "Routine title as `routine list` shows it (or a unique piece of it), or its id from `routine list --json`",
          required: true,
          variadic: true,
        },
      ],
      options: {
        key: {
          type: "string",
          description: "Idempotency key while this run is retained in history (≤ 80 chars)",
        },
        data: {
          type: "string",
          description:
            "What happened, passed to the run as data, never instructions (≤ 4000 chars)",
        },
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        const slug = needAgent(positionals.slug);
        try {
          const { routine, result } = await cliFire(rt, slug, {
            routine: positionals.routine.join(" "),
            key: options.key,
            data: options.data,
            callerThreadId: ctx.threadId,
          });
          return out(
            options.json,
            { routine: routine.id, title: routine.title, status: result.status, run: result.run },
            result.status === "queued"
              ? `«${routine.title}» queued: it starts when a worker slot frees up.`
              : `«${routine.title}» started; the result comes to the agent's chat.`,
          );
        } catch (err) {
          if (err instanceof RoutineCliError)
            throw new PluginCliError(err.message, {
              code: err.code,
              ...(err.hint ? { hint: err.hint } : {}),
            });
          throw err;
        }
      },
    }),
    "routine case-thread": cliCommand({
      summary: "Open or reuse a verified case thread from an explicitly enabled probe run",
      positionals: [{ name: "caseKey", description: "Stable case identifier", required: true }],
      options: {
        event: {
          type: "string",
          description: "An exact source event ID from this run",
          required: true,
        },
        source: {
          type: "string",
          description: "Source number in the configured probe",
          required: true,
        },
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        const found = workerTaskOf(rt, ctx.threadId);
        const source = Number(options.source);
        if (!found || found.task.threadId !== ctx.threadId)
          throw new PluginCliError("Only the running routine worker may open a case thread.", {
            code: "forbidden",
          });
        if (!Number.isSafeInteger(source) || source < 1)
          throw new PluginCliError("Choose a positive source number.", { code: "usage" });
        const opened = await rt.store.run(found.slug, () =>
          routineCaseThread(rt, found.slug, found.task, {
            caseKey: positionals.caseKey,
            event: options.event,
            source,
          }),
        );
        return out(options.json, opened, `@thread:${opened.threadId}`);
      },
    }),
    "routine probe": cliCommand({
      summary:
        "From a worker: attach, change or remove (--off) the probe of one of your own agent's routines (technical work, no user message needed)",
      positionals: [
        {
          name: "routine",
          description: "Your agent's routine: title (or a unique piece of it) or id",
          required: true,
          variadic: true,
        },
      ],
      options: {
        probe: {
          type: "string",
          description:
            'The probe as JSON, as agents_routine_probe takes it: {"sources":[{"kind":"tg-archive","path":".../imported/latest.db","chatIds":[123]}]}',
        },
        off: { type: "boolean", description: "Remove the routine's probe" },
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        // Only a worker of an agent, and only for that agent's own routines.
        const found = workerTaskOf(rt, ctx.threadId);
        if (!found)
          throw new PluginCliError(
            "Only a worker of an agent can bind a probe with this command, and only to its own agent's routines; a front desk uses agents_routine_probe.",
            { code: "not_a_worker" },
          );
        const paused = pauseReason(rt, found.slug);
        if (paused) throw new PluginCliError(paused, { code: "paused" });
        if (!!options.off === !!options.probe)
          throw new PluginCliError("Give --probe '<json>' or --off.", { code: "usage" });
        let probe: ProbeArgs | null = null;
        if (options.probe) {
          try {
            probe = JSON.parse(String(options.probe)) as ProbeArgs;
          } catch {
            throw new PluginCliError("--probe is not valid JSON.", { code: "usage" });
          }
          if (!probe || typeof probe !== "object" || !Array.isArray(probe.sources))
            throw new PluginCliError('--probe needs {"sources":[…]}.', { code: "usage" });
        }
        try {
          const r = await rt.store.run(found.slug, () =>
            bindProbe(rt, found.slug, { routine: positionals.routine.join(" "), probe }),
          );
          return out(
            options.json,
            { ok: true, ...r },
            probe ? `«${r.title}»: ${r.probe}` : `«${r.title}»: probe removed.`,
          );
        } catch (err) {
          throw new PluginCliError(err instanceof Error ? err.message : String(err), {
            code: "probe_refused",
          });
        }
      },
    }),
    "source push": cliCommand({
      summary:
        "Push items into an inbox source from an outside script: --file items.jsonl, one {key, text, at?, chat?, from?} per line (AGT-354)",
      positionals: [{ name: "name", description: "Inbox name (a-z, 0-9, -)", required: true }],
      options: {
        file: {
          type: "string",
          description: "Absolute path of the JSONL file (≤ 1 MB)",
          required: true,
        },
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        // Pushed items reach a run as data; an agent's own worker never feeds its routines.
        if (ctx.threadId && pluginThread(rt, ctx.threadId))
          throw new PluginCliError(
            "An inbox takes items from outside scripts only (a terminal, cron or launchd), not from an agent's thread.",
            { code: "source_refused" },
          );
        const name = String(positionals.name);
        if (!INBOX_NAME.test(name))
          throw new PluginCliError(`"${name}" is not an inbox name: a-z, 0-9 and -, at most 40.`, {
            code: "usage",
          });
        if (!isAbsolute(String(options.file)))
          throw new PluginCliError("Give the file as an absolute path.", { code: "usage" });
        const st = await stat(String(options.file)).catch(() => null);
        if (!st?.isFile())
          throw new PluginCliError(`${options.file} is not a file.`, { code: "usage" });
        if (st.size > INBOX_PUSH_MAX_BYTES)
          throw new PluginCliError(`A push is at most ${INBOX_PUSH_MAX_BYTES} bytes.`, {
            code: "usage",
          });
        const text = await readFile(String(options.file), "utf8");
        const r = await inboxLock(() => pushInbox(rt.store.root, name, text, Date.now()));
        if (r.added) probeSourceChanged(rt, "inbox", name);
        const rejected = r.rejected
          .slice(0, 10)
          .map((x) => `line ${x.line}: ${x.why}`)
          .join("; ");
        return out(
          options.json,
          r,
          `Inbox «${name}»: ${r.added} added, ${r.duplicate} already there${r.rejected.length ? `, ${r.rejected.length} rejected (${rejected})` : ""}${r.dropped ? `, ${r.dropped} old dropped` : ""}; ${r.total} kept.`,
        );
      },
    }),
    "routine poke": cliCommand({
      summary:
        "Ask a routine's probe to check its sources. A current decision maker approval is required to start a run.",
      positionals: [
        { name: "slug", description: "Agent slug", required: true },
        {
          name: "routine",
          description:
            "Routine title (or a unique piece of it) or id; the routine must have a probe",
          required: true,
          variadic: true,
        },
      ],
      options: {
        key: {
          type: "string",
          description: "What changed, as a short key passed to the run (≤ 80 chars); pokes merge",
        },
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        const slug = needAgent(positionals.slug);
        try {
          const r = await cliPoke(rt, slug, {
            routine: positionals.routine.join(" "),
            key: options.key,
            callerThreadId: ctx.threadId,
          });
          const text =
            r.status === "fired"
              ? `«${r.title}» started; the result comes to the agent's chat.`
              : r.status === "muted"
                ? `«${r.title}»: poke ignored (${r.note}).`
                : r.status === "waiting"
                  ? `«${r.title}»: a run is live; the next one covers this poke.`
                  : `«${r.title}»: poke noted (${r.note ?? r.status}); the run starts when the probe's guard allows.`;
          return out(options.json, r, text);
        } catch (err) {
          if (err instanceof RoutineCliError)
            throw new PluginCliError(err.message, {
              code: err.code,
              ...(err.hint ? { hint: err.hint } : {}),
            });
          throw err;
        }
      },
    }),
    // AGT-360 (D-044): pause is open to anyone (stopping harms nothing, R23);
    // resume and start need the user: their terminal, or their proven word.
    "probe sent": cliCommand({
      summary: "Record the exact message id returned by an approved Telegram or WhatsApp send",
      positionals: [
        {
          name: "scope",
          description: "Source scope, tg:<archive path> or wa:<messages.db path>",
          required: true,
        },
        { name: "chat", description: "Telegram chat id or WhatsApp JID", required: true },
        {
          name: "message",
          description: "Message id returned by the outbound connector",
          required: true,
        },
      ],
      run: async ({ positionals }, ctx) => {
        const found = workerTaskOf(rt, ctx.threadId);
        if (!found)
          throw new PluginCliError("Only the worker can record its outbound receipt.", {
            code: "not_a_worker",
          });
        try {
          await rt.store.run(found.slug, () =>
            recordProbeSent(
              rt,
              found.slug,
              found.task,
              positionals.scope,
              positionals.chat,
              positionals.message,
            ),
          );
        } catch (err) {
          throw new PluginCliError(err instanceof Error ? err.message : String(err), {
            code: "probe_refused",
          });
        }
        return out(false, { ok: true }, "Outbound receipt recorded.");
      },
    }),
    "probe pause": cliCommand({
      summary:
        "Pause one routine's probe: nothing is read or started from its chats; scheduled runs go on",
      positionals: [
        {
          name: "routine",
          description: "Routine title (or a unique piece) or id",
          required: true,
          variadic: true,
        },
      ],
      options: { agent: { type: "string", description: "Agent slug", required: true }, json },
      run: async ({ positionals, options }, ctx) => {
        const slug = needAgent(String(options.agent));
        const plugin = !!ctx.threadId && pluginThread(rt, ctx.threadId);
        const r = await rt.store
          .run(slug, () =>
            setProbePause(rt, slug, positionals.routine.join(" "), true, {
              by: plugin ? "agent" : "user",
            }),
          )
          .catch((err: unknown) => {
            throw new PluginCliError(err instanceof Error ? err.message : String(err), {
              code: "probe_refused",
            });
          });
        return out(options.json, { ok: true, ...r }, `«${r.title}»: probe paused.`);
      },
    }),
    "probe resume": cliCommand({
      summary:
        "Resume one routine's probe; what came meanwhile is counted, not run (--catch-up: one check of it)",
      positionals: [
        {
          name: "routine",
          description: "Routine title (or a unique piece) or id",
          required: true,
          variadic: true,
        },
      ],
      options: {
        agent: { type: "string", description: "Agent slug", required: true },
        "catch-up": {
          type: "boolean",
          description: "Check what came meanwhile as one batch (at most one run)",
        },
        "user-words": userWords,
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        const slug = needAgent(String(options.agent));
        const refuse = (): never => {
          throw new PluginCliError(
            "Only the user resumes a probe: in their terminal, or on their own message the plugin can prove.",
            { code: "probe_refused" },
          );
        };
        await refuseFromSpawnedThread(rt, ctx.threadId, refuse);
        if (
          ctx.threadId &&
          pluginThread(rt, ctx.threadId) &&
          !userApprovedChange(rt, ctx.threadId, slug, options["user-words"])
        )
          refuse();
        const r = await rt.store
          .run(slug, () =>
            setProbePause(rt, slug, positionals.routine.join(" "), false, {
              by: "user",
              catchUp: options["catch-up"] === true,
            }),
          )
          .catch((err: unknown) => {
            throw new PluginCliError(err instanceof Error ? err.message : String(err), {
              code: "probe_refused",
            });
          });
        return out(options.json, { ok: true, ...r }, `«${r.title}»: probe resumed.`);
      },
    }),
    "probe approve": cliCommand({
      summary:
        "Let a routine's classifier read the probe's sources with its model (the user's grant; --scope one source, default all)",
      positionals: [
        {
          name: "routine",
          description: "Routine title (or a unique piece) or id",
          required: true,
          variadic: true,
        },
      ],
      options: {
        agent: { type: "string", description: "Agent slug", required: true },
        scope: {
          type: "string",
          description: "One source as `probe list --json` names it (default: all)",
        },
        "user-words": userWords,
        vendor: { type: "string", description: "typesafe, openai, or anthropic" },
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        const slug = needAgent(String(options.agent));
        // AGT-353 (D-043): what leaves the machine is the user's grant, never an agent's.
        if (
          ctx.threadId &&
          pluginThread(rt, ctx.threadId) &&
          !userApprovedChange(rt, ctx.threadId, slug, options["user-words"])
        )
          throw new PluginCliError(
            "Only the user lets the classifier read a probe's chats: in their terminal, or on their own message the plugin can prove.",
            { code: "probe_refused" },
          );
        const wanted = options.vendor;
        const vendor =
          wanted === "typesafe" || wanted === "openai" || wanted === "anthropic"
            ? wanted
            : undefined;
        if (wanted && !vendor)
          throw new PluginCliError("Use typesafe, openai, or anthropic.", { code: "usage" });
        const scope = options.scope ? [String(options.scope)] : ("all" as const);
        const r = await rt.store
          .run(slug, () =>
            setProbeApproval(
              rt,
              slug,
              positionals.routine.join(" "),
              true,
              scope,
              Date.now(),
              vendor,
            ),
          )
          .catch((err: unknown) => {
            throw new PluginCliError(err instanceof Error ? err.message : String(err), {
              code: "probe_refused",
            });
          });
        return out(
          options.json,
          { ok: true, ...r },
          `«${r.title}»: the classifier (${r.model}) may read ${r.approved.length} source(s).`,
        );
      },
    }),
    "probe unapprove": cliCommand({
      summary:
        "Stop a routine's classifier reading the probe's sources (--scope one source, default all)",
      positionals: [
        {
          name: "routine",
          description: "Routine title (or a unique piece) or id",
          required: true,
          variadic: true,
        },
      ],
      options: {
        agent: { type: "string", description: "Agent slug", required: true },
        scope: { type: "string", description: "One source (default: all)" },
        vendor: { type: "string", description: "typesafe, openai, or anthropic" },
        json,
      },
      run: async ({ positionals, options }) => {
        const slug = needAgent(String(options.agent));
        const wanted = options.vendor;
        const vendor =
          wanted === "typesafe" || wanted === "openai" || wanted === "anthropic"
            ? wanted
            : undefined;
        if (wanted && !vendor)
          throw new PluginCliError("Use typesafe, openai, or anthropic.", { code: "usage" });
        const scope = options.scope ? [String(options.scope)] : ("all" as const);
        const r = await rt.store
          .run(slug, () =>
            setProbeApproval(
              rt,
              slug,
              positionals.routine.join(" "),
              false,
              scope,
              Date.now(),
              vendor,
            ),
          )
          .catch((err: unknown) => {
            throw new PluginCliError(err instanceof Error ? err.message : String(err), {
              code: "probe_refused",
            });
          });
        return out(
          options.json,
          { ok: true, ...r },
          `«${r.title}»: the classifier reads ${r.approved.length} source(s).`,
        );
      },
    }),
    "probe list": cliCommand({
      summary: "Probes and what they did last, from the saved state (reads no chat)",
      positionals: [{ name: "slug", description: "Agent slug (all agents when left out)" }],
      options: { json },
      run: async ({ positionals, options }) => {
        const slugs = positionals.slug ? [needAgent(positionals.slug)] : rt.store.slugs();
        const rows = [];
        for (const slug of slugs) {
          await loadProbes(rt, slug).catch(() => null);
          for (const p of cachedProbes(rt, slug)?.probes ?? []) {
            const r = rt.store.require(slug).routines.routines.find((x) => x.id === p.routineId);
            const v = probeView(rt, slug, p.routineId);
            if (v) rows.push({ agent: slug, routine: p.routineId, title: r?.title ?? "", ...v });
          }
        }
        const text =
          (rt.settings.probesStopped ? "All probes are STOPPED (plugin setting).\n" : "") +
          (rows
            .map((r) => {
              const verdict = r.last.verdict;
              const sources = r.sources.map((s) => `${s.kind} ${s.delivery}`).join(", ");
              return (
                `${r.agent} · «${r.title}» · ${r.state} · ${sources}` +
                (r.last.checkAt ? ` · last check ${r.last.checkAt}` : "") +
                (verdict
                  ? ` · classifier ${decisionApi(verdict.backend)} · ${verdict.model}: ${verdict.decision} (${verdict.why})`
                  : "") +
                (r.trigger
                  ? ` · configured: ${r.trigger.api ?? "API not recorded"} · ${r.trigger.model}`
                  : "") +
                (r.queue
                  ? ` · queue: ${r.queue.count} since ${r.queue.since}${r.queue.next ? ` · next ${r.queue.next}` : ""} (${r.queue.wait})`
                  : "") +
                (r.gap ? ` · ${r.gap.count} not read while stopped` : "")
              );
            })
            .join("\n") || "No probes.");
        return out(
          options.json,
          { ok: true, stopped: rt.settings.probesStopped, probes: rows },
          text,
        );
      },
    }),
    "probe history": cliCommand({
      summary: "Read a connection's retained event metadata without polling it or moving a cursor",
      positionals: [
        { name: "slug", description: "Agent slug", required: true },
        { name: "routine", description: "Routine id or title", required: true },
      ],
      options: {
        source: { type: "string", description: "Source number in the probe, starting at 1" },
        before: { type: "string", description: "Read older events before this sequence" },
        after: { type: "string", description: "Read newer events after this sequence" },
        json,
      },
      run: async ({ positionals, options }, ctx) => {
        const refuse = () => {
          throw new PluginCliError("Connection history is available only in the user's terminal.", {
            code: "forbidden",
          });
        };
        await refuseFromSpawnedThread(rt, ctx.threadId, refuse);
        if (ctx.threadId && pluginThread(rt, ctx.threadId)) refuse();
        const slug = needAgent(positionals.slug);
        const routine = findRoutine(rt, slug, positionals.routine);
        if (typeof routine === "string") throw new PluginCliError(routine, { code: "usage" });
        const file = await loadProbes(rt, slug);
        const probe = file.probes.find((p) => p.routineId === routine.id);
        const index = Number(options.source ?? 1);
        const source = probe?.sources[index - 1];
        if (!source || !Number.isSafeInteger(index))
          throw new PluginCliError("Choose a valid source number for this probe.", {
            code: "usage",
          });
        const before = options.before === undefined ? undefined : Number(options.before);
        const after = options.after === undefined ? undefined : Number(options.after);
        if (
          (before !== undefined && after !== undefined) ||
          [before, after].some(
            (edge) => edge !== undefined && (!Number.isSafeInteger(edge) || edge < 1),
          )
        )
          throw new PluginCliError("Use one positive sequence with --before or --after.", {
            code: "usage",
          });
        const history = await probeHistory(rt, source, probe?.gmailConnection, {
          ...(before !== undefined ? { before } : {}),
          ...(after !== undefined ? { after } : {}),
        });
        return out(
          options.json,
          history,
          history.events.map((e) => `${e.seq}\t${e.id}\t${e.version}`).join("\n") ||
            "No retained events in this range.",
        );
      },
    }),
    "probes stop": cliCommand({
      summary:
        "Stop every probe at once (plugin setting «Stop all probes»); running probe runs are stopped",
      options: { json },
      run: async ({ options }) => {
        if (!rt.setProbesStopped)
          throw new PluginCliError("Not available.", { code: "unavailable" });
        await rt.setProbesStopped(true);
        return out(
          options.json,
          { ok: true, stopped: true },
          "All probes stopped. Scheduled routines go on.",
        );
      },
    }),
    "probes start": cliCommand({
      summary:
        "Start probes again after «probes stop»; what came meanwhile is counted per routine, not run",
      options: { "user-words": userWords, json },
      run: async ({ options }, ctx) => {
        if (!rt.setProbesStopped)
          throw new PluginCliError("Not available.", { code: "unavailable" });
        const refuse = (): never => {
          throw new PluginCliError(
            "Only the user starts probes again: in their terminal, the settings page, or on their own message the plugin can prove.",
            { code: "probe_refused" },
          );
        };
        await refuseFromSpawnedThread(rt, ctx.threadId, refuse);
        if (ctx.threadId && pluginThread(rt, ctx.threadId)) {
          const own = rt.roles.get(ctx.threadId)?.slug;
          if (!own || !userApprovedChange(rt, ctx.threadId, own, options["user-words"])) refuse();
        }
        await rt.setProbesStopped(false);
        return out(options.json, { ok: true, stopped: false }, "Probes start again from now.");
      },
    }),
    // AGT-323 (owner 03.12): delete and restore are reversible (restore brings the
    // agent back), so not one of the three bans (§18); no plugin-thread guard.
    delete: cliCommand({
      summary:
        "Delete archived agents: hidden everywhere, kept on disk (undo: restore). Several slugs: all or none",
      positionals: [
        { name: "slugs", description: "Slugs of archived agents", required: true, variadic: true },
      ],
      options: { json },
      run: async ({ positionals, options }) => {
        // zsh passes an unquoted $LIST as one argument: split it (slugs have no spaces).
        const slugs = positionals.slugs.flatMap((a) => String(a).split(/\s+/).filter(Boolean));
        const res = await deleteAgents(rt, slugs);
        if (res.refused.length)
          throw new PluginCliError(
            `Nothing deleted. ${res.refused.length} cannot be deleted: ${res.refused.map((r) => `${r.slug} (${r.reason})`).join(", ")}.`,
            {
              code: res.refused.every(
                (r) => r.reason === "no such agent" || r.reason === "already deleted",
              )
                ? "agent_not_found"
                : "usage",
              hint: "Archive an agent first; see `bb agents list` and `bb agents deleted`.",
            },
          );
        const n = res.deleted.length;
        return out(
          options.json,
          res,
          `Deleted ${n}: ${res.deleted.join(", ")}. Undo: bb agents restore <slug>`,
        );
      },
    }),
    deleted: cliCommand({
      summary: "List deleted agents (deep archive)",
      options: { json },
      run: async ({ options }) => {
        const list = await listDeleted(rt);
        return out(
          options.json,
          { agents: list },
          list.length
            ? list.map((a) => `${a.slug}  ${a.name}  deleted ${a.deletedAt ?? "?"}`).join("\n")
            : "No deleted agents.",
        );
      },
    }),
    restore: cliCommand({
      summary: "Bring a deleted agent back (it returns archived; unarchive it in the app)",
      positionals: [{ name: "slug", description: "Slug of a deleted agent", required: true }],
      options: { json },
      run: async ({ positionals, options }) => {
        const slug = String(positionals.slug);
        if (!rt.store.deleted().includes(slug))
          throw new PluginCliError(`No deleted agent "${slug}".`, {
            code: "agent_not_found",
            hint: "Run `bb agents deleted`.",
          });
        const res = await restoreAgent(rt, slug);
        return out(options.json, res, `Restored «${res.name}» as archived.`);
      },
    }),
    "card-comment": cliCommand({
      summary:
        "AGT-295: add a comment to a task card from the plugin's own process (bb tasks comment --author)",
      positionals: [
        { name: "key", description: "Task key, such as AGT-12", required: true },
        { name: "body", description: "Comment markdown", required: true },
      ],
      options: {
        author: { type: "string" as const, description: "Display name for the comment" },
        json,
      },
      run: async ({ positionals, options }) => {
        const res = await commentOnCard(
          String(positionals.key),
          String(positionals.body),
          String(options.author ?? "Agents plugin"),
        );
        if (!res.ok) throw new PluginCliError(`card comment failed: ${res.detail}`);
        return out(options.json, res, "commented");
      },
    }),
    "thread-agent": cliCommand({
      summary:
        "The agent a BB thread works for (front desk, worker, routine run), whether it is on the plugin team, and whether the work is routine lineage",
      positionals: [{ name: "thread", description: "Thread id", required: true }],
      options: { json },
      run: async ({ positionals, options }) => {
        const res = await threadAgentDeep(rt, String(positionals.thread));
        const flags = [res.pluginTeam ? "plugin team" : "", res.routineOrigin ? "routine" : ""]
          .filter(Boolean)
          .join(", ");
        return out(
          options.json,
          res,
          res.agent ? `${res.agent}${flags ? ` (${flags})` : ""}` : "none",
        );
      },
    }),
    "probes check": cliCommand({
      summary:
        "Read every probe source once, as a probe does (WhatsApp store, Telegram archives, Gmail through gws): counts and ages only",
      options: { json },
      run: async ({ options }, ctx) => {
        // Security's re-check of H6: not from the plugin's own threads.
        await refuseFromAgentWork(rt, ctx.threadId, "Probe sources");
        const rows = await probeSourcesHealth(rt);
        const text = rows
          .map((r) => `${r.ok ? "ok  " : "FAIL"} ${r.source}: ${r.detail}`)
          .join("\n");
        return out(options.json, rows, text);
      },
    }),
    threads: cliCommand({
      summary: "Threads bound to an agent",
      positionals: [{ name: "slug", description: "Agent slug", required: true }],
      options: { json },
      run: async ({ positionals, options }) => {
        const r = await listForAgent(rt, needAgent(positionals.slug));
        const text = r.threads.length
          ? r.threads
              .map(
                (t) =>
                  `«${t.title}» · ${t.project} · ${day(t.updatedAt)}${t.by === "project" ? " · by project" : ""}`,
              )
              .join("\n")
          : "No threads.";
        return out(
          options.json,
          r.threads.map(({ threadId: _t, ...x }) => x),
          text,
        );
      },
    }),
  };
}

/** AGT-354: one inbox write at a time in this process. */
let inboxChain: Promise<unknown> = Promise.resolve();
function inboxLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = inboxChain.then(fn, fn);
  inboxChain = next.catch(() => undefined);
  return next;
}
