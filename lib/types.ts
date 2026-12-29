// Shared data shapes for the plain-file store.

import type { After } from "./after.ts";
import type { ApprovalDetail } from "./approvalFormat.ts";
import type { Grant } from "./grants.ts";
import type { RequestCore, ReturnReason } from "./requestLife.ts";
import type { RoutineTrigger } from "./routine-time.ts";
import type { TokenMark } from "./tokenUsage.ts";

export interface ShownReply {
  label: string;
  text: string;
  ts: string;
  entryId: string;
  /** AGT-600: the user replied to this very message. */
  marked?: true;
  /** AGT-600: the work the message belongs to, in the chat it was shown in. */
  work?: { ref: string; title: string };
}

/** AGT-600: the root of a topic: its ref, its title and its matter's key at that moment. */
export interface TaskTopic {
  ref: string;
  title: string;
  key?: string;
}

export type Role = "front-desk" | "worker";

export interface Binding {
  projectId?: string;
  path?: string;
  note: string;
  /** A folder whose workers may work in place (where: write), not only read it. */
  write?: boolean;
}

export interface PendingReset {
  generation: number;
  preClearSeq: number;
}

/** AGT-605: the events of `threadId` could not be read since `since`; the turn is not known. */
export interface Unread {
  threadId: string;
  since: string;
  error: string;
  /** The chat was told (once per episode). */
  told?: true;
  /** The front desk's turn (its entry or wake key) this answer belongs to. */
  entry?: string;
  /** The plugin stopped that turn as stale: the next message no longer waits for it. */
  released?: true;
  /** The thread failed meanwhile, at `at`: reported once it can be read. */
  failure?: { error: string | null; at: string };
}

export interface FrontDesk {
  threadId: string | null;
  /** AGT-605: the last read of its thread failed while it owed an answer. */
  unread?: Unread;
  /** AGT-467: the replaced chat; the next one takes the place the user gave it. */
  prevThreadId?: string | null;
  spawnTicket: string | null;
  spawnTicketAt: string | null;
  generation: number;
  baselineTokens: number | null;
  turnsSinceReset: number;
  eventCursor: number;
  /** AGT-631: how far its tokens are counted; apart from the cursor. */
  tokenMark?: TokenMark;
  pendingReset: PendingReset | null;
  historySentForGeneration: number;
  lastOpenTasksHash: string | null;
  /** Turn ids already counted toward turnsSinceReset in this generation. */
  countedTurns: string[];
  /** The user entry (or wake key) whose turn runs now, and its pick. */
  turnEntryId: string | null;
  turnPick: ModelPick | null;
  dispatch?: { turn: string; attempts: Record<string, string>; separated?: string[] };
  /** Last confirmed provider of the bound BB thread. Missing on old records or when unconfirmed. */
  provider?: string | null;
  /**
   * AGT-636: the last input about approval cards (its wake key or chat entry) and the
   * cards it told of; none when it also carried anything else to speak about.
   */
  cardTurn?: { turn: string; cards: string[] };
  /** Actual model and durable dispatch intent for this entry or wake. */
  route?: {
    key: string;
    current: { provider: string; model: string; reasoning: string };
    tried: string[];
    pending?: boolean;
    source?: string;
    context?: string;
    settled?: boolean;
  };
  /** AGT-260: the turn whose lost session was replaced once by a fresh one (no loop). */
  freshKey?: string | null;
  /** AGT-295 §3.11: the turn that already got its digest nudge (one per turn). */
  nudgedTurn?: string | null;
}

/** AGT-310: an agent's own worker model; the provider is always stored. */
export interface WorkerModel {
  provider: string;
  model: string;
  reasoning: string;
}

/** AGT-310: which layer chose a task's model (PRINCIPLES 15). */
export type TaskModelSource = "pick" | "explicit" | "routing" | "agent" | "default";

/** A model chosen by the user for one message. */
export interface ModelPick {
  provider: string;
  model: string;
  reasoning: string;
  label: string;
}

export type Avatar = { kind: "image"; file: string; v: number } | { kind: "emoji"; value: string };

export interface AgentJson {
  schema: 1 | 2;
  slug: string;
  name: string;
  createdAt: string;
  archivedAt: string | null;
  /** Deleted (deep archive): kept on disk, never loaded. See lib/deepArchive.ts. */
  deletedAt?: string | null;
  /**
   * AGT-51 (B-041): front-desk threads left behind by a provider switch
   * (ADR-0027). Archived with the agent, like the current one.
   */
  retiredDesks?: string[];
  /** AGT-133: the emergency pause is on for this agent since then (lib/pause.ts). */
  pausedAt?: string | null;
  frontDesk: FrontDesk;
  bindings: Binding[];
  stateCursor: string | null;
  readCursor: string | null;
  /** Read entries after readCursor (see lib/unread.ts). */
  readAhead?: string[];
  // schema 2
  sectionId: string | null;
  order: number;
  avatar: Avatar | null;
  /** The agent's own front-desk model; no provider on old records (the settings provider). */
  model: { provider?: string; model: string; reasoning: string } | null;
  /**
   * AGT-310: the model of the work this agent starts; null = the plugin default.
   * Missing on records not migrated yet (lib/migrate.ts copies `model` once).
   */
  workerModel?: WorkerModel | null;
  hindsightTags: string[];
  /**
   * AGT-308: how many workers this agent runs at once (1–10); null = the plugin
   * default. Missing on records not migrated yet (lib/migrate.ts, once).
   */
  maxWorkers?: number | null;
  hindsightSync: boolean;
  seedDirty: boolean;
  /** The question asked before routing, waiting for the user. */
  pendingRoute?: PendingRoute | null;
  /** THREAD-ASK S1: the agent's own question waiting for the user's yes. */
  pendingAsk?: PendingAsk | null;
  /** Messages the send rules stopped, waiting for "Send anyway" (24 h, at most 10). */
  blockedSends?: BlockedSend[];
  /**
   * B-018 (AGT-37): a quiet test agent, like a `sandbox…` slug: no pushes, no
   * shared memory, asks only other test agents. Set only by the user (CLI).
   */
  quietTest?: boolean;
  /** Talk switches. */
  mayAsk?: boolean;
  mayBeAsked?: boolean;
  /**
   * Agents (slugs) whose direct requests count as the user's for technical work
   * (lib/delegate.ts). Set only by the user: the panel or the CLI, never a tool.
   */
  delegates?: string[];
  /**
   * Owner 02.12: the delegates (a subset of `delegates`) with super-rights: their
   * requests count as the user's own message for this agent's setup too (model,
   * standing notes, description, routines, settings, bindings), not only for
   * technical work. Set by the user, or by an existing super delegate.
   */
  superDelegates?: string[];
  /**
   * AGT-331 (D-027): the folder that holds the agent's access file
   * (`.claude/settings.local.json`): its first personal workspace. Replacement desks and
   * desk-less runs reuse this environment.
   */
  accessFolder?: { environmentId: string; path: string } | null;
  /** B-207: this agent's notes limit in characters (default LIMITS.notes). */
  notesLimit?: number;
  /** Skills of this agent: references to skill folders outside BB (lib/agentSkills.ts). */
  skills?: AgentSkill[];
  /**
   * No longer read. It once let one agent keep health facts in its notes; now
   * every agent may, and such notes stay local-only (lib/sensitive.ts). Kept
   * only so agent files that still carry it load (AGT-128).
   */
  healthNotes?: boolean;
}

export interface AgentSkill {
  /** Absolute skill folder holding SKILL.md. */
  path: string;
  name: string;
  description: string;
  addedAt: string;
}

/** "checked": several threads fit and the agent chose one of them. */
export type RouteRule =
  | "reply"
  | "bound"
  | "known"
  | "title"
  | "confirmed"
  | "checked"
  | "ask"
  /** AGT-262: a routine run's result, into a thread on the routine's list. */
  | "routine";

/** The send rules' result for a routed message, set before it is sent (model "code"). */
export interface SendCheck {
  /** outage: the checker was down and the policy let it go; override: the user pressed Send anyway. */
  result: "pass" | "fail" | "outage" | "override";
  model: string;
  at: string;
  reason?: string;
}

/** A message the check stopped, kept for "Send anyway". */
export interface BlockedSend {
  id: string;
  at: string;
  reason: string;
  task: Task;
}

export interface RouteInfo {
  threadId: string;
  title: string;
  key: string | null;
  rule: RouteRule;
  /** What was sent: the start of the text and the footer, for binding. */
  head: string;
  footer: string;
  /** Held by the plugin while another routed message of this agent is in flight. */
  held: boolean;
  input: Array<
    | { type: "text"; text: string; mentions: [] }
    | { type: "localFile" | "localImage"; path: string; sourceProjectId: string }
  >;
  intentSeq: number | null;
  queuedMessageId: string | null;
  deliverySeq: number | null;
  requestSeq: number | null;
  requestId: string | null;
  turnId: string | null;
  /** Whether the user chose this thread for the key (a Confirmed send). */
  teach: boolean;
  /** AGT-442: the matter of the card the user replied to; the route learns it. */
  matterKey?: string;
  /**
   * AGT-629: the text and files are only what the user typed on the Agents
   * page (every message of the turn has `typed`): BB gets it as the user's.
   */
  typed?: true;
  forward?: { routine: string; revision: number; work: string };
  /** AGT-606: written in the wake of this run, whose routine's runs send by themselves. */
  run?: Pick<TaskRoutine, "id" | "run" | "rev" | "ownSends">;
  /** AGT-606: when a held message was let go; kept before the send, so a restart sends no copy. */
  intentAt?: number;
  /** Set by the send rules (gate); deliver() sends nothing without it. */
  check?: SendCheck;
}

export interface PendingRoute {
  candidates: string[];
  key: string;
  attachments: string[];
  userText: string;
  /** AGT-629: `userText` and the files are only what the user typed on the Agents page. */
  typed?: true;
  askedEntryId: string;
  wake: boolean;
  /** The user's messages since the question; cleared after two. */
  seen: number;
}

/** THREAD-ASK S1: the exact text an agent wants to write into a thread. */
export interface PendingAsk {
  threadId: string;
  title: string;
  /** The question as the agent gave it (scrubbed), sent unchanged on confirm. */
  question: string;
  askedEntryId: string;
  /** The user's first message after the question: the only one that can confirm. */
  answerEntryId?: string | null;
  at: string;
  wake: boolean;
}

export interface Route {
  threadId: string;
  title: string;
  keys: string[];
  count: number;
  lastAt: string;
  confirmedByUser: boolean;
}

export interface RoutesJson {
  schema: 1;
  routes: Route[];
}

export type TaskKind = "text" | "code" | "architecture" | "judge" | "ui" | "image" | "other";

export type TaskState =
  | "queued"
  | "starting"
  | "running"
  | "needs_you"
  | "review"
  | "done"
  | "failed"
  | "stopped"
  | "closed";

export type Where =
  | { mode: "scratch" }
  | { mode: "read"; path: string }
  | { mode: "edit"; projectId: string; branch?: string }
  /** In place in a folder bound to the agent with write access (the checkout itself). */
  | { mode: "write"; path: string }
  | { mode: "reuse"; source: string }
  /** A routed message into one of the user's own threads. */
  | { mode: "thread" };

export interface NeedsYou {
  type: "approval" | "native-question" | "question" | "step";
  /** AGT-496: the worker's answer options (OPTIONS: line or a native question's options). */
  options?: string[];
  /** AGT-496: the exact outside action a «yes» approves (ACTION: line). */
  action?: string;
  /** B-152 (AGT-140): a step only the user can do: its kind, and until when it is snoozed. */
  stepKind?: "payment" | "communicate" | "physical" | "other";
  snoozedUntil?: string | null;
  text: string;
  /** AGT-519: an approval card's full subject, for the user's card. */
  approval?: ApprovalDetail;
  /** AGT-519: the whole command past the inline budget (a private handoff file; server only). */
  approvalFile?: string;
  interactionId: string | null;
  /** The user dismissed this mark (tasks.dismissNeeds). */
  dismissedAt?: string | null;
  /** When it was raised (B-051: approvals time out). Missing on older rows. */
  since?: string;
  /** A worker's question the front desk was woken to ask (plan step 3). */
  viaAgent?: boolean;
  /** The agent asked it, or it was shown: later wakes leave it alone. */
  askedAt?: string;
  /** The wake whose input carried it. */
  wakeKey?: string;
  /** B-142: this question's id (task + revision + count), the key answers are matched on. */
  questionId?: string;
  /** B-142: the chat entry that shows it. */
  entryId?: string;
  /**
   * B-142: a card-less question of work another agent asked for waits on that
   * agent (its slug), not on the user. AGT-504: on `pass`, a refusal, the end of
   * its turn, 15 min of silence or an archived asker it goes to the user (`atDesk`).
   */
  askedOf?: string;
  /** Its name when it was asked (for the state block). */
  askedOfName?: string;
  /** When it went to `askedOf` (silence is counted from here). */
  askedOfAt?: string;
  /** The one re-wake of a silent hop was sent (before AGT-504; no longer set). */
  rewokenAt?: string;
  /**
   * AGT-504 (D-100): only the user answers it, and it is a card at this front
   * desk (an agent's slug other than the owner): `askedOf` is that desk too.
   */
  atDesk?: string;
  /**
   * The question is about money, messages to people
   * or privacy (the question check said so): only the user answers it.
   */
  ownerOnly?: boolean;
  /** AGT-510 (D-103): a block stopped a step; «Разрешить» opens it or passes consent. */
  blocked?: { kind: "host" | "dir" | "step"; value: string };
}

/** B-142: how a question shown in the chat was settled. */
export type QuestionSettleHow =
  | "answered"
  | "moved on"
  | "stopped"
  | "closed"
  | "pruned"
  | "dismissed";

export interface QuestionSettled {
  how: QuestionSettleHow;
  /** Who answered: an agent's name or "you". */
  by?: string;
  at: string;
}

export interface TaskResult {
  status: "done" | "question" | "failed" | "unclassified";
  text: string;
  /** Full result or its file reference when the chat card shows an excerpt. */
  fullText?: string;
  turnId: string | null;
  /** A start error a retry does not fix (B-053): the same start is refused. */
  permanent?: boolean;
}

/** Delivery record of a wake message sent to the front desk. */
export interface WakeDelivery {
  key: string;
  delivery: Delivery;
  queuedMessageId: string | null;
  stateRange: [string, string] | null;
  historyFor: number | null;
  tasksHash: string | null;
  intentSeq: number | null;
  /** Held in the plugin's outbox until the front desk's current turn ends. */
  held?: boolean;
  heldAt?: string;
}

/** B-168: one record per lasting matter; the task keeps it across uses. */
export interface TaskMatter {
  /** matterKey(title): NFKC, lower case, no punctuation. */
  key: string;
  title: string;
  uses: number;
  lastUseAt: string;
  /** Set when the matter ends (the owner archived its thread). */
  closedAt?: string;
  /** Why the BB thread stayed in place when this matter was archived. */
  threadKept?: string;
  /** Archiving retired a workspace with uncopied files. */
  filesMissing?: boolean;
  /** Earlier thread ids of this matter, oldest first (successors). */
  prev?: string[];
  /** Its thread is shown in the sidebar (a `keep` reason or «Show in BB»). */
  shown?: boolean;
  /** AGT-557: why the user has this thread in BB's list, in their own words. */
  keep?: string;
  /** AGT-557: its thread was shown when a new one replaced it: the new one is shown too. */
  reshow?: true;
  /** The owner hid it: later uses keep it hidden. */
  hidden?: boolean;
}

export type BriefPartKind =
  | "background"
  | "assignment"
  | "user"
  | "desk"
  | "found"
  | "shown"
  | "request"
  | "earlier"
  | "technical"
  | "dialogue"
  | "run"
  | "legacy";

export interface BriefFileRef {
  path: string;
  digest: string;
  length: number;
}

export interface BriefWorkspaceSlot {
  kind: "scratch" | "home";
  path?: string;
  workDir?: string;
  line: number;
}

export interface BriefPart {
  kind: BriefPartKind;
  text?: string;
  join?: "\n" | "\n\n";
  source?: Record<string, string | number | boolean>;
  workspace?: BriefWorkspaceSlot;
  /** S1: private handoff file descriptors created for this block, verified before dispatch. */
  files?: BriefFileRef[];
  /** S1: this technical block marks a named lasting matter. */
  namedMatter?: true;
  /** Stands under the "earlier" heading before it: the two move together. */
  wrapped?: true;
  /** Chat entries whose words this part carries whole (inline, or in its verified file). */
  from?: string[];
}

export interface BriefDelivery {
  container: "attachment";
  projectId: string;
  name: string;
  path: string;
  digest: string;
  bytes: number;
  indices: number[];
}

export interface TaskDialogue {
  agent: string;
  turn: string;
  entries: Array<{ entryId: string; text: string }>;
  detached?: true;
  card?: string;
  pointer?: string;
}

export interface Task {
  ref: string;
  /** AGT-568: proof from the refusal site that this probe run got no worker; settleRun moves it to the run row. */
  notStarted?: { cause: StartCause; ticket?: string };
  title: string;
  kind: TaskKind;
  state: TaskState;
  threadId: string | null;
  spawnTicket: string | null;
  spawnTicketAt: string | null;
  projectId: string | null;
  environmentId: string | null;
  hostId: string | null;
  provider: string;
  model: string;
  modelLabel: string;
  /** AGT-310: the layer that chose the model (shown in `bb agents tasks`). */
  modelSource?: TaskModelSource;
  /** Explicit choice for this work, separate from the model of its last attempt. */
  workerModelPin?: Omit<ModelPick, "label">;
  /** Last completed worker turn, independent of the requested model. */
  workingModel?: Omit<ModelPick, "label">;
  reasoning: string | null;
  where: Where;
  /**
   * 0.3.2: the real (canonical) folders this task's worker was planned in,
   * recorded by planWorker for where: edit and write. Routine lineage may tell
   * or stop an edit task only when all of them are in its agent's folders.
   */
  placeFolders?: string[];
  sources: string[];
  attachments: string[];
  authorised: string[];
  /**
   * AGT-270 SPEC v4 (D-092): the bans each `authorised` item names, as the ban check
   * read it when it was granted. An item without an entry grants no ban (a technical
   * item, a check with no verdict, or work from before SPEC v4).
   */
  authorisedBans?: Record<string, Grant[]>;
  wake: boolean;
  /** The worker drives this agent's browser place in the Agent VM plugin. */
  computer?: { place: string } | null;
  /** B-077: the BB sidebar section the worker thread is shown in (visible, not hidden). */
  section?: { id: string; name: string } | null;
  /** Progress lines the worker posted with `bb agents progress`. */
  progress?: { count: number; lastAt: string | null };
  /** B-181: the agent the worker asked to get its result (`bb agents handoff`). */
  handoff?: string | null;
  /** B-174: changes other agents proposed to this work, decided by its requester. */
  edits?: ProposedEdit[];
  /** A standing order to go on item after item (lib/chain.ts). */
  chain?: import("./chain.ts").TaskChain | null;
  /** B-168: the lasting matter this work is about; never pruned while open. */
  matter?: TaskMatter;
  /**
   * AGT-600 (D-153): the root work the user replied to when this one began, as it
   * was then. Set by the plugin, never by the model; it gives no matter and no thread.
   */
  topic?: TaskTopic;
  wakeDelivery: WakeDelivery | null;
  /**
   * AGT-448 (D-070): this revision's result card and how it shows: "pending" while
   * the desk's wake turn runs, "on" once its reply carries the content, "full" else.
   */
  resultCard?: { entryId: string; revision: number; compact: "pending" | "on" | "full" } | null;
  /** Legacy desk pick that was applied when this task started. */
  pick?: ModelPick | null;
  /** A generated avatar. */
  purpose?: "avatar" | null;
  /** A routed message; `threadId` stays null (not the plugin's thread). */
  route?: RouteInfo;
  /**
   * The plugin stopped it because an approval it waited on was dismissed or
   * went unanswered: for a routine run that is a failed run, unlike the
   * user's own Stop (B-110).
   */
  /** B-148 (AGT-136): a second model checks the result before the card. */
  verify?: true;
  /** The line the check gave, for the revision it checked (a replay reuses it). */
  verifyNote?: { rev: number; line: string };
  /**
   * B-072 (AGT-68): the envelope a worker set with `bb agents result` instead of
   * writing STATUS:/FILES: lines into a thread the user reads; for this revision.
   */
  cliEnvelope?: {
    rev: number;
    status: "done" | "question" | "failed" | "nothing" | "step";
    files: string[];
    sources: string[];
    stepKind?: "payment" | "communicate" | "physical" | "other";
    /** AGT-557: what the OPTIONS:, ACTION: and BLOCKED: lines say elsewhere. */
    options?: string[];
    action?: string;
    blocked?: string;
  };
  /** AGT-27: the scout sent watched messages here: its card offers «Not relevant». */
  scoutRouted?: true;
  /** AGT-61: the revision whose native question the plugin already sent back once. */
  nativeAskRedirected?: number;
  stoppedFor?: "approval";
  /** AGT-564: the user stopped it themselves (Stop, a dismissed approval, their own message). */
  stoppedBy?: "user";
  /** AGT-518 (D-107): a newer run of the same routine replaced this waiting one (its ref). */
  supersededBy?: string;
  /** Started in an exchange turn; its wake carries the lineage on. */
  /** AGT-295: the card of the ask this work answers, or the one its own asks carry. */
  boardCard?: string;
  /**
   * AGT-295 §3.11: agent lines held while this work's turn runs; sent as one
   * digest when the turn ends (file reference when it exceeds the budget).
   */
  inbox?: InboxLine[];
  /** AGT-295 §3.11: lines dropped from a full inbox since the last digest. */
  inboxDropped?: number;
  /**
   * AGT-308 (D-041): a follow-up from an agent (not the user) to this idle work,
   * held while the agent's workers are at its limit. One slot: a newer one is
   * appended. drain sends it once a slot frees; any revival sends it first.
   */
  pendingTell?: PendingTell | null;
  ownerContinuationReceipts?: string[];
  /** Separate requests to review the same card, oldest first. */
  reviewQueue?: PendingTell[];
  /** A reused thread must answer the input of this revision, never an old turn. */
  reviewInput?: { key: string; hash: string };
  /**
   * AGT-370: follow-ups waiting in BB's queue of the worker thread behind its
   * running turn, as last read from that queue (BB is the source of truth;
   * settled by settleQueuedTells). Shown on the work's line in the chat.
   */
  queuedTells?: { count: number; since: string; text: string } | null;
  /** AGT-295 §3.11: the turn that already got its digest nudge (one per turn). */
  nudgedTurn?: string | null;
  exchange?: ExchangeRef;
  /** The revision whose result (or end without one) went back to the asker. */
  exchangeReturned?: number;
  /** B-142: questions of this work sent to agents (cap 3 per exchange, with siblings). */
  questionsRouted?: number;
  /** The front-desk turn (user entry id or wake key) that started it. */
  turn?: string | null;
  /** AGT-577: the user's message this work comes from, if any (lib/userRoot.ts). */
  userRoot?: UserRoot;
  /** AGT-644: which dispatch started it (a hash of the message's reference and the desk's text). */
  dispatch?: string;
  /** AGT-577: started, with a reason, beside running work on its card for the same message. */
  overlap?: true;
  /** AGT-577: the request it was for was taken back; it does not start (lib/cancelAsk.ts). */
  cancelled?: true;
  /** AGT-577 (D-146): queued until this one ends with a result (lib/after.ts). */
  after?: After;
  /** User entry behind the latest delivered instruction; null clears the opening quote. */
  tellTurn?: string | null;
  answer?: import("./oneAnswer.ts").AnswerLink;
  /** A future instruction is bound to the queued input; older records have only the entry id. */
  queuedTellTurns?: Record<
    string,
    { turn: string | null; contentHash: string | null; parts?: BriefPart[] } | string | null
  >;
  /** A run of a routine: quiet cards, its own wake line. */
  routine?: TaskRoutine;
  /** B-197: started in a routine run's turn; its wakes keep the routine origin. */
  fromRoutine?: true;
  /** AGT-376 (1): let the browser place go when the running turn ends. */
  dropBrowserAfterTurn?: true;
  /**
   * Security 0.4.2 (high): how the turn that started this work began, when it was
   * not the user's or an agent's own clean turn (say, thread, routine), and
   * whether it was tainted; its wakes keep both.
   */
  startOrigin?: "say" | "thread" | "routine";
  startTainted?: true;
  brief: string;
  /** AGT-666: structured parts of the brief; used only when digest matches brief. */
  briefParts?: BriefPart[];
  briefPartsDigest?: string;
  /** AGT-666 S2: verified overflow attachment descriptor for the planned start. */
  briefDelivery?: BriefDelivery;
  /** AGT-666 S4: replacement start parts for the current worker thread when spawned from handover. */
  effectiveBase?: BriefPart[];
  /** AGT-666 S4: accepted follow-ups delivered to the current worker thread, by delivery id. */
  effectiveFollowups?: { id: string; parts: BriefPart[] }[];
  /** AGT-666 S4: true when a manually edited queue row or missing source prevents full review. */
  reviewUnavailable?: boolean;
  /** AGT-660: explicit linked user messages preceding the turn that started this work. */
  dialogue?: TaskDialogue;
  lastInstruction: string | null;
  /** AGT-46: when lastInstruction reached the worker (a repeat within a minute or two is dropped). */
  lastInstructionAt?: string;
  /** Confirmed REQUEST comments reused if the worker did not accept the first TELL. */
  tellCardReceipts?: Array<{ hash: string; pointer: string; at: number }>;
  lastTellHash?: string;
  lastTellEarlierHashes?: string[];
  /** The result language of the latest follow-up; else the brief's line. */
  language?: string;
  /** Only builds before AGT-645 set it: the revision whose result they sent back for its script. */
  readonly languageRetried?: number;
  revision: number;
  /** AGT-467: the thread this one replaces; its new thread takes the place the user gave the old. */
  placeFrom?: string | null;
  eventCursor: number;
  /** AGT-631: how far its thread's tokens are counted; apart from the cursor. */
  tokenMark?: TokenMark;
  needsYou: NeedsYou | null;
  /** AGT-557: what its thread shows of the brief: the person's words, or who asks for what. */
  words?: string;
  /** AGT-666: the entries `words` repeats whole; [] a short line of its own. Absent on an earlier build's record. */
  wordsFrom?: string[] | undefined;
  /** AGT-559: the folder this work was told to use, inside its environment's folder (workDirName). */
  workDir?: string;
  /** AGT-559: the revision in which a delete by a relative path was sent back for a full one. */
  fullPathAsked?: number;
  /** AGT-559: the exact step the user approved by tap for this work: never asked about again. */
  approvedStep?: string;
  /** AGT-510: blocks the user already answered on this work (blockedKey): never asked again. */
  blockedAnswered?: string[];
  result: TaskResult | null;
  stoppedByPlugin: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  closedAt: string | null;
  /**
   * B-146/B-147: every corrective action the plugin took (a nudge, a restart,
   * a model switch), saved before the SDK call. The caps count these.
   */
  attempts?: Attempt[];
  /** A keyed stop remains pending until BB confirms durable acceptance. */
  failureDelivery?: {
    revision: number;
    key: string;
    phase: "pending" | "submitted" | "sent" | "skipped";
    payload?: { title: string; body: string; threadId?: string; idempotencyKey: string };
    mode?: "legacy" | "keyed";
    receiptId?: string;
  };
  /** B-146: a recovery in progress; its late events are expected, not an end. */
  recovery?: Recovery | null;
  /** AGT-605: the last read of its thread failed: neither finished nor failed. */
  unread?: Unread;
  /**
   * AGT-552: since when this run waits for its case steps, its own report (later turns only
   * answer about the steps; `quiet`: it ended as nothing new), and the last held turn (the
   * cursor before it, its CLI envelope).
   */
  caseWait?: {
    since: string;
    report?: { text: string; files: string[]; quiet?: true };
    cursor?: number;
    cli?: Task["cliEnvelope"];
    told?: true;
  };
  /**
   * AGT-563 (D-130): the revision opened for a case update, the send that opened it and
   * the state before. It holds none of the earlier permissions; its result is internal.
   */
  caseUpdate?: { revision: number; flight: string; was?: "done" | "review" | "failed" };
  /** AGT-606: the same for a revision that a routine's own send (lib/send.ts) opened. */
  sentUpdate?: { revision: number; send: string; was?: "done" | "review" | "failed" };
  creditRevision?: number;
  priorWork?: string;
  instructions?: string[];
  /** B-146/B-147: the one line the owner sees («runs on Codex: Opus at its limit»). */
  recoveryNote?: string | null;
  /** B-165 W7: the turn whose denial loop was already stopped (once per turn). */
  deniedTurn?: string;
  /** B-165: provider or provider/model a limit fallback never picks (a judge avoids the author's). */
  avoid?: string[];
  /** B-165: an ensemble seat: on a limit it parks, never changes model. */
  strictModel?: boolean;
  /**
   * AGT-511: a routine run split for the prompt cache: `lead` is the first message
   * (the same every run), `data` this run's part, written to `file` before the
   * start. `brief` keeps the whole text (handover, retries, the panel).
   */
  runBrief?: { lead: string; data: string; file: string };
  /** B-146: the brief and workspace of a replacement thread not started yet (it may queue). */
  handover?: {
    brief: string;
    briefParts?: BriefPart[];
    briefPartsDigest?: string;
    projectId: string | null;
    environmentId: string | null;
    files?: PendingTell["files"];
  } | null;
}

export type RecoveryCause =
  | "auth"
  | "case-step"
  | "limit"
  | "transient"
  | "error"
  | "idle"
  | "stall"
  | "provisioning"
  | "denial"
  | "host"
  /** AGT-510: the user opened a blocked host or folder; the work starts again. */
  | "access";

export interface Attempt {
  /** The thread the action was taken on (the old one for a restart). */
  threadId: string | null;
  provider: string;
  model: string;
  cause: RecoveryCause;
  /** nudge | continue | retry | restart | switch | wait */
  step: string;
  revision: number;
  at: string;
}

export interface Recovery {
  /** deciding: a limit waits a minute for provider-retry's own decision first. */
  phase: "deciding" | "continuing" | "spawning" | "waiting";
  cause: RecoveryCause;
  step: string;
  since: string;
  /** A limit's facts, kept for the decision after the wait. */
  sendKey?: string;
  retrySource?: string;
  scope?: "model" | "account";
  resetsAtMs?: number | null;
  /** B-165: a parked limit goes on by itself at this time (step "park"). */
  until?: string;
}

export interface TasksJson {
  priorStops?: NonNullable<Task["failureDelivery"]>[];
  schema: 1;
  tasks: Task[];
}

export type Delivery = "pending" | "queued" | "sent" | "uncertain" | "failed";

export interface AttachmentRecord {
  handle: string;
  type: "localFile" | "localImage";
  path: string;
  name: string;
  mimeType: string | null;
  sourceProjectId: string;
}

export type FileTarget =
  | { kind: "workspace"; environmentId: string; path: string }
  | { kind: "host"; hostId: string; path: string }
  | { kind: "thread-storage"; threadId: string; path: string };

/** A file or link a result declared. */
export type FileLinkRecord =
  /** AGT-344: `dir` is set when the chat is read (lib/folders.ts), never stored. */
  { label: string; target: FileTarget; dir?: true } | { label: string; url: string };

export type TaskEvent =
  | "queued"
  | "started"
  | "needs_you"
  | "review"
  | "result"
  | "failed"
  | "stopped"
  | "closed";

/** AGT-564: how work for another agent's request ended with no result; `byUser`: the user stopped it. */
export interface EndedWork {
  how: "stopped" | "closed";
  byUser?: true;
}

interface ChatBase {
  answer?: import("./oneAnswer.ts").AnswerLink;
  answerAnchor?: string;
  parts?: import("./oneAnswer.ts").Part[];
  /** Presentation only. Never conveys authority. */
  audience?: "internal" | "user" | "action";
  /**
   * AGT-564: a newer result of the same work for the same request is below it.
   * Set on the page's copy only (lib/peerLine.ts markSuperseded), never stored.
   */
  superseded?: true;
  /**
   * AGT-556 (D8): the return of a request the user made that the agent's own
   * reply stands for (`by`: that reply), or that the agent has not answered yet.
   * Set on the page's copy only (lib/chatReturn.ts markCarried), never stored.
   */
  returnShown?: { as: "hidden" | "line"; by: string } | { as: "reading" };
  /**
   * AGT-637: the reply chain: the message this one answers (`to`), and the newest
   * answer to this one with how many there are (`from`). A pair with nothing
   * between them carries neither. Set on the page's copy only
   * (lib/replyChain.ts), never stored.
   */
  chain?: import("./replyChain.ts").ReplyChain;
  /**
   * AGT-637: the agent's reply that carries this result and stands below it as a
   * message of its own: the result shows folded. Set on reading only
   * (lib/oneAnswer.ts markAnswers), never stored.
   */
  carriedBy?: string;
  /**
   * AGT-574: a reply about the user's own request that was stored as an internal
   * note. It shows as a message. Set on reading only (lib/audience.ts), never stored.
   */
  ownNote?: true;
  /**
   * AGT-574: a result card stored as folded whose reply is not in sight below it:
   * it shows in full. Set on the page's copy only (lib/chatReturn.ts), never stored.
   */
  uncarried?: true;
  /**
   * AGT-574: the turn on the user's message passed it on and said nothing, so this
   * line says who has it: a request to another agent (a patch sets it) or the start
   * of the agent's own worker (set on the page's copy, from UserEntry.handedTo).
   */
  handOff?: true;
  /**
   * AGT-647: live exchange state/resolution from exchanges.json.
   * Set on the page's copy only (lib/ops.ts withExchangeMeta), never stored.
   */
  exchangeMeta?: {
    state: import("./requestLife.ts").RequestState;
    resolution?: import("./requestLife.ts").Resolution;
  };
  reportRoot?: string;
  id: string;
  ts: string;
  eventKey?: string;
}

export interface InlineEvidence {
  words?: true;
  shown?: true;
}

export interface UserEntry extends ChatBase {
  kind: "user";
  text: string;
  clientKey: string;
  /**
   * AGT-504 §4.6: a return of a request the user made whose desk turn said
   * nothing: shown open, never agent talk (a patch sets it).
   */
  forUser?: true;
  /** AGT-574: own work (task refs) this message started in a turn that said nothing. */
  handedTo?: string[];
  sender:
    | { kind: "user" }
    | { kind: "agent-thread"; threadId: string }
    /** `bb agents say` from outside a BB thread: never the user. */
    | { kind: "cli" }
    /** Another of the user's agents asked, or this is its answer to our ask. */
    | {
        kind: "agent";
        slug: string;
        exchange: ExchangeRef;
        /** AGT-295 §3.2: the ping key (`from>to#CARD` or `from>to@origin`); one unread per key. */
        ping?: string;
        /** AGT-295 §3.11: an urgent bug flagged by the asker; it may steer if the asker is a delegate. */
        urgent?: true;
        returnOf?: {
          /** B-220: `returned` is the plugin bringing a request back to its asker (returnToOwner). */
          kind: "answer" | "result" | "question" | "verdict" | "returned";
          title: string | null;
          /** B-174: a proposed change put to the requester. */
          edit?: true;
          /** AGT-564: the work was stopped or closed before it had a result. */
          ended?: EndedWork;
          /** AGT-636: a question that is an approval card: the card's id. */
          card?: string;
        };
        /**
         * The user's own message the request was made from, as the plugin quoted it
         * (never the asking agent's wording): it may approve technical work it plainly approves.
         */
        userSource?: { text: string; ts: string; entryId?: string };
        shown?: ShownReply;
        /**
         * AGT-P0: `userSource` is a message of the user the plugin attached
         * from the asker's chat itself, not the running turn's: the one that
         * started the asking worker's work, or the one the asker pointed at
         * with `userWords` (AGT-231); it counts though the ask may be tainted.
         */
        userSourceWork?: true;
        /** AGT-646 S2: certifies which complete blocks stand inline in this exact body. */
        inline?: InlineEvidence;
      };
  /** The task ref this message continues (from the replied message or a task card). */
  replyTo: string | null;
  /** The chat entry the user replied to, and its quote as it was then. */
  replyEntry?: string | null;
  quote?: ReplyQuote | null;
  /** A direct owner reply confirmed this exact, reviewed continuation proposal. */
  ownerContinuationProposal?: string;
  /**
   * AGT-629: the Agents page itself sent this message (a client caller of
   * chat.send): what the user typed, with no card's words and no other
   * program's. Unset for a tap, another plugin's call and older messages.
   */
  typed?: true;
  attachments: AttachmentRecord[];
  delivery: Delivery;
  queuedMessageId: string | null;
  messageSequence: number | null;
  intentSeq: number | null;
  stateRange: [string, string] | null;
  historyFor: number | null;
  tasksHash: string | null;
  /** Held in the plugin's outbox until the front desk's current turn ends. */
  held?: boolean;
  /** AGT-260: when the plugin last handed this message to the front desk (the desk watch counts from it). */
  sentAt?: string;
  /** Start of an outbox wait for BB to confirm the session's provider. */
  deskLookupSince?: string | null;
  /** BB queue row being recovered into the outbox. */
  strandedRowId?: string | null;
  /** Retry notices that already queued this input, persisted with the delivery intent. */
  retryNoticeIds?: string[];
  /** Front-desk model chosen for this message. */
  pick?: ModelPick | null;
  /**
   * The user's messages sent with this one as one front-desk turn (they came
   * within the wait): their ids, in order. See lib/turnRun.ts.
   */
  turnWith?: string[] | null;
  /** AGT-496: the user tapped an option of this choice card (its id). */
  choice?: string;
  /**
   * AGT-600: the tap chose which work a message is about (`replyTo`; null: none of
   * them). `text` is that message, word for word. Never a consent: see isWorkPick.
   */
  workPick?: { text?: string };
}

export interface OwnerContinuationProposal {
  slug: string;
  ref: string;
  card?: string;
  revision: number;
  message: string;
  files: Array<{
    source: string;
    name: string;
    digest: string;
    attachment: PendingTell["files"][number];
  }>;
}

export interface AgentEntry extends ChatBase {
  kind: "agent";
  text: string;
  /** Technical verification details, folded by default. */
  details?: string;
  vis?: string[];
  /** The task this reply is about: its turn's wake, reply target or the one task it started. */
  about?: string;
  /** The agent whose ask this reply answers (its slug): the reply goes back to it. */
  answers?: string;
  /** AGT-647: exchange id this reply answers (stored alongside `answers` on new entries, or read-model for history). */
  exchange?: string;
  ownerProposal?: OwnerContinuationProposal;
  /** Separate owner review of this version. A revoked proposal cannot be reopened. */
  ownerProposalReview?: "reviewed" | "revoked";
  /** AGT-496: a choice card under this message. */
  choice?: ChoiceView;
  /** AGT-636: the whole text is the plugin's own «… · in progress» lines, never a preview. */
  progress?: true;
  /** AGT-636: the approval cards (`TaskEntry.cardId`) whose wake this reply was written in. */
  aboutCard?: string[];
  /** How the last of those cards ended; unset while one of them waits. */
  cardOutcome?: TaskEntry["cardOutcome"];
  cardSettledAt?: string;
  /**
   * AGT-647: files and visualizations carried over from folded TaskEntry cards
   * that this reply stands for. Set on the page's copy only, never stored.
   */
  carriedFiles?: FileLinkRecord[];
  carriedVis?: string[];
}

/** A replied message, kept on the reply so it shows and reaches the agent unchanged. */
export interface ReplyQuote {
  /** Who wrote it: "user", "agent", "task" or "relay" (another agent). */
  by: "user" | "agent" | "task" | "relay";
  /** A task title or another agent's name; empty when `by` says it all. */
  label: string;
  text: string;
  /** A task card other than a result: which kind it was. */
  event?: "review" | "failed" | "needs_you";
  /** AGT-600: the work that one was a reply to. */
  inReplyTo?: string;
}

export interface TaskEntry extends ChatBase {
  kind: "task";
  task: string;
  thread: string | null;
  event: TaskEvent;
  title: string;
  /** AGT-600: the title of the work the user replied to when this one began. */
  inReplyTo?: string;
  model: string;
  text?: string;
  /** Technical verification details, folded by default. */
  details?: string;
  needsType?: NeedsYou["type"];
  files?: FileLinkRecord[];
  /** Visualizations of this entry, in text order. */
  vis?: string[];
  /** How long the work ran, for result, review and failed. */
  ranMs?: number;
  /** A routed message's thread; never shown as text. */
  link?: { threadId: string; title: string };
  /** A worker's question the agent asks in its own words: a status line only. */
  askedBy?: "agent";
  /** A card in the worker's thread this line shows in the chat (B-078, lib/cardAsk.ts). */
  cardId?: string;
  /** AGT-651: approval detail and async plain-language summary shown on CardAsk (never file paths). */
  approvalDetail?: ApprovalDetail;
  /** How that card ended; unset while it waits. */
  cardOutcome?: "done" | "declined" | "cancelled" | "expired" | "closed" | "dismissed";
  /** AGT-636: when that was seen (ISO); missing on older lines. */
  cardSettledAt?: string;
  /** B-142: a question that went to the asking agent (its name), not to the user. */
  askedOf?: string;
  /** AGT-504: it waits on the user as a card in the chat of `askedOf` (the front desk). */
  askedUser?: true;
  /** B-142: the question is settled (a patch line sets it; the text never changes). */
  settled?: QuestionSettled;
  /** B-144: a result of agent-requested work went back to this agent (its name); not unread here. */
  returnedTo?: string;
  /** AGT-647: exchange id this work result returns to (stored alongside `returnedTo` on new entries, or read-model for history). */
  exchange?: string;
  /**
   * AGT-448 (D-070): a result card shown as one line, because the front desk's
   * wake reply carries its content. Patch lines set it; null or unset: full.
   */
  compact?: "pending" | "on" | null;
  /** AGT-496: a choice card under this question. */
  choice?: ChoiceView;
  /** AGT-663: probe run retired by a counted archive of its attached worker. */
  archivedProbeRun?: string;
}

export interface NoticeEntry extends ChatBase {
  kind: "notice";
  level: "info" | "error";
  text: string;
  /** AGT-605: the thread the line is about; never shown as text. */
  link?: { threadId: string; title: string };
  /** AGT-572: what the line is about, folded under it. */
  details?: string;
  action?: "retry-front-desk" | "open-front-desk-interaction" | "send-anyway" | "routine-edit";
  /** With action "routine-edit": the routine and its proposal (Routine.pendingEdit.proposedAt). */
  routineId?: string;
  editAt?: string;
  /** B-013 L1, with action "retry-front-desk": the message whose turn this notice is about. */
  retryEntry?: string;
  /** The retry also needs sign-in, shown in the language of that chat. */
  loginLanguage?: string;
  /** With action "send-anyway": the kept message (AgentJson.blockedSends). */
  blockedId?: string;
  /** The front-desk approval it announced is over: its turn ended (B-044). */
  settled?: boolean;
  /** AGT-260: the desk watch's notice of a turn that never started or went quiet: Retry starts a fresh session. */
  deskStuck?: boolean;
}

export interface PatchEntry extends ChatBase {
  kind: "patch";
  target: string;
  set: Record<string, unknown>;
}

/** The asker's own outgoing ask, or a return shown without a wake. */
export interface RelayEntry extends ChatBase {
  kind: "relay";
  dir: "out" | "in";
  peer: string;
  text: string;
  /** A returned work result kept as a line without waking the agent. */
  result?: true;
  /** AGT-564: the work was stopped or closed before it had a result. */
  ended?: EndedWork;
  title: string | null;
  /** Never rendered and never given to a model. */
  exchange: string;
  /** B-174: the outcome of a proposed change: no unread. */
  edit?: true;
  /** AGT-504 §4.6: the answer or result of a request the user made: shown open, never agent talk. */
  forUser?: true;
  /** AGT-579: this agent's request was taken back, or never went out. */
  dropped?: "cancelled" | "not-sent";
  /**
   * AGT-579: this agent's request has not gone out yet, and what it waits for.
   * Set on the page's copy only (lib/after.ts withUnsent), never stored.
   */
  unsent?: { waitsFor?: string };
}

export type ChatEntry = UserEntry | AgentEntry | TaskEntry | NoticeEntry | RelayEntry | PatchEntry;
export type PublicEntry = Exclude<ChatEntry, PatchEntry>;

/** A chat entry before the store assigns id and ts. */
export type NewEntry = ChatEntry extends infer E
  ? E extends ChatEntry
    ? Omit<E, "id" | "ts">
    : never
  : never;

export interface Settings {
  agentsRoot: string;
  frontDeskProvider: string;
  frontDeskModel: string;
  frontDeskReasoning: string;
  frontDeskPermissionMode: "auto" | "accept-edits";
  defaultWorkerProvider: string;
  defaultWorkerModel: string;
  /** Applied only when a task runs on defaultWorkerModel and names no level. */
  defaultWorkerReasoning: string;
  workerPermissionMode: "auto" | "accept-edits";
  maxWorkers: number;
  /** Per-agent overrides of maxWorkers: "slug=n, slug=n" (1–10). */
  maxWorkersByAgent: string;
  resetAtTokens: number;
  chatTailEntries: number;
  notifyResults: boolean;
  notifyNeedsYou: boolean;
  showDiagnostics: boolean;
  /** Agents' work threads shown in BB's thread list (lib/workerVisibility.ts). */
  showWorkerThreads: boolean;
  /** The agent list: the user's drag order, or the latest message first. */
  agentListOrder: "manual" | "recent";
  /** Agents talking to each other. */
  agentAsksPerHour: number;
  agentAsksPerDay: number;
  /** B-220: the agent that gets one line when a request's asker is gone ("" = none). */
  sinkAgent: string;
  /**
   * Owner 02.12: agents (names or slugs, comma-separated) every agent created
   * from now on gets as super delegates ("" = none).
   */
  superDelegatesForNew: string;
  /** Optional: the user's name, given once in the front-desk seed. Empty: "the user". */
  ownerName: string;
  /** AGT-557: the user's own rules for which work gets its own thread in BB's list ("" = only when asked). */
  threadRules: string;
  /** AGT-557: BB's sidebar section for the threads the plugin shows by itself ("" = none). */
  threadSection: string;
  /** Optional extra line in every worker brief (for example a memory skill hint). */
  workerMemoryHint: string;
  /**
   * AGT-511: a routine run's brief keeps only what is the same every run (prompt
   * cache); the run's own data goes in a file at a fixed path the worker reads first.
   */
  routineRunFile: boolean;
  /** Routines: "" means the server's zone. */
  routineTimezone: string;
  routinesPerAgent: number;
  routineRunsPerAgentDay: number;
  routineRunsPerDay: number;
  /** Probes (lib/probes.ts): checks without a model, per agent in 24 h (a sanity cap). */
  probesPerAgentDay: number;
  /** AGT-360 (D-044): every probe stopped: nothing is read, classified or started from messages. */
  probesStopped: boolean;
  circlesMode: "log-only" | "enforce";
  personalBot: string;
  /**
   * AGT-352 (D-043): the desk turn a probe run wakes reports the result only:
   * it cannot start or route work, nor ask another agent.
   */
  probeDeskGuard: boolean;
  /** AGT-353: the classifier's mode for a probe with trigger rules that sets none: off, shadow (records only) or on. */
  classifierMode: "off" | "shadow" | "on";
  /** AGT-353: the classifier's model, provider/model. */
  classifierModel: string;
  decisionMakerBackend?: "auto" | "jev" | "openai-decisions" | "bb-thread";
  decisionMakerOpenaiKey?: string;
  decisionMakerModel?: string;
  decisionMakerGatewayKey?: string;
  decisionMakerTypesafeKey?: string;
  decisionMakerThreshold?: number;

  /** AGT-353: tried when the classifier's model fails, only with the same provider (the user's approval is per vendor). */
  classifierFallback: string;
  /** AGT-353: classifier calls per agent in 24 hours. */
  decisionMakerCallsPerRoutineHour?: number;
  probeRunsPerHour?: number;
  probeRunsPerDay?: number;
  classifierCallsPerAgentDay: number;
  /** AGT-353: agent slugs whose message text goes to Anthropic (claude-code) classifiers only. */
  classifierClaudeOnly: string;
  /** Runs started by probes, per agent in 24 h (outside routineRunsPerAgentDay). */
  probeWakesPerAgentDay: number;
  /** Runs started by probes, all agents in 24 h: at most this. */
  probeWakesCeilingDay: number;
  /** The WhatsApp MCP message store a wa-db probe may read (only a file named messages.db). */
  whatsappMessagesDb: string;
  /** Telegram archives a tg-archive probe may read: comma-separated, `*` in folder names. */
  telegramArchives: string;
  /** P0 v2: agent slugs (comma-separated) that may change the Agents plugin. */
  pluginTeam: string;
  /** The gws CLI a gmail probe runs (read-only Gmail of the account gws is logged in to). */
  gwsBinary: string;
  /** The model that checks a message before it goes into a thread. */
  verifierProvider: string;
  verifierModel: string;
  verifierReasoning: string;
  verifierServiceTier: string;
  verifierTimeoutSec: number;
  verifierConcurrency: number;
  /** B-147/B-169: the fallback rows, «provider/model:level, …; …». */
  fallbackChain: string;
}

/** Limits in characters of the seed's parts; the whole seed is capped by SEED_MAX_CHARS (lib/seed.ts). */
export const WHO_LINE_MAX = 120;
export const SECTION_NAME_MAX = 40;

export const LIMITS = {
  identity: 16_000,
  notes: 15_000,
  noteText: 500,
  state: 2_000,
  bindings: 2_000,
} as const;

/** B-207: the range a per-agent notes limit may take. */
export const NOTES_LIMIT_RANGE = { min: 1_000, max: 30_000 } as const;

/** B-207: notes from this share of the limit get a warning (the save still goes). */
export const NOTES_WARN_SHARE = 0.9;

/** The agent's notes limit: its own setting within range, else the default. */
export function notesLimitOf(agent: { notesLimit?: number | undefined }): number {
  const n = agent.notesLimit;
  return typeof n === "number" &&
    Number.isInteger(n) &&
    n >= NOTES_LIMIT_RANGE.min &&
    n <= NOTES_LIMIT_RANGE.max
    ? n
    : LIMITS.notes;
}

/** Per-file limits in characters; MEMORY.md is no longer written. */
export const FILE_LIMITS = {
  identity: LIMITS.identity,
  memory: LIMITS.notes,
  state: LIMITS.state,
} as const;

/** Characters as the user counts them (code points, not UTF-16 units or bytes). */
export const charCount = (text: string): number => [...text].length;
export type AgentFile = keyof typeof FILE_LIMITS;
export const FILE_NAMES: Record<AgentFile, string> = {
  identity: "IDENTITY.md",
  memory: "MEMORY.md",
  state: "STATE.md",
};

export const OPEN_STATES: readonly TaskState[] = [
  "queued",
  "starting",
  "running",
  "needs_you",
  "review",
];

// ----- schema 2 files ------------------------------------

export interface Section {
  id: string;
  name: string;
  collapsed: boolean;
  /** Missing before configuration; null only when the user chose None. */
  communicator?: string | null;
  writesTo?: string[];
}

export interface SectionsJson {
  schema: 1;
  sections: Section[];
}

export type NoteKind = "preference" | "decision" | "state" | "method";
export type SyncState = "off" | "pending" | "synced" | "failed" | "local-only";

export interface Note {
  id: string;
  text: string;
  kind: NoteKind;
  by: "agent" | "user";
  /** Security's review of 0.4.7: the slug of another agent that wrote this note. */
  from?: string;
  createdAt: string;
  updatedAt: string;
  rev: number;
  sync: { state: SyncState; rev: number; at: string | null; error: string | null; text?: string };
}

export interface Retraction {
  id: string;
  text: string;
  removedAt: string;
  lastRev: number;
  sync: { state: "pending" | "synced" | "failed"; at: string | null; error: string | null };
}

export interface NotesJson {
  schema: 1;
  notes: Note[];
  retractions: Retraction[];
}

export interface Artifact {
  id: string;
  kind: "file" | "link";
  label: string;
  target: FileTarget | null;
  url: string | null;
  task: string;
  taskTitle: string;
  entryId: string;
  ts: string;
  pinnedAt: string | null;
  kept: { path: string; copiedAt: string } | null;
  missing: boolean;
}

export interface ArtifactsJson {
  schema: 1;
  items: Artifact[];
}

export interface StarredJson {
  schema: 1;
  items: Array<{ key: string; at: string }>;
}

// ----- bindings.json -------------------------------------------

export interface ThreadBinding {
  /** null: the user removed the binding by hand (keeps ownership from binding again). */
  agent: string | null;
  /** "parent": inherited from the bound ancestor named in `via` (THREAD-ASK). */
  by: "user" | "project" | "parent";
  at: string;
  /** The root binding an inherited row follows. */
  via?: string;
  /** An inherited row's direct parent, so unbinding any ancestor reaches it. */
  parent?: string;
  /** Set only by the user (CLI): the agent may ask here without confirmation. */
  trusted?: boolean;
}

export interface BindingsJson {
  schema: 1;
  threads: Record<string, ThreadBinding>;
  projects: Record<string, { agent: string; since: string }>;
}

// ----- agents talking ------------------------------------------

/** AGT-295 §3.11: one agent line held for a busy worker (lib/workerInbox.ts). */
export interface InboxLine {
  /** Replace key: a newer line with the same key replaces this one. */
  key: string;
  /** Sender agent slug (grouping). */
  from: string;
  card?: string;
  at: string;
  /** One-line summary for the digest's list. */
  summary: string;
  /** The full text, if any beyond the summary. */
  text: string;
  /**
   * The message the owner's front desk gets instead when the work has ended by
   * the time the digest goes (closed, or a routine run that settled): a
   * chatSend input, with its own client key and sender.
   */
  fallback?: unknown;
}

/** The same four fields everywhere. */
export interface ExchangeRef {
  id: string;
  asker: string;
  depth: number;
  chain: string[];
  /**
   * What started the turn the request was sent from, recorded by the plugin on
   * the asker's side: the user's own message, a wake on a worker's result, a
   * wake of a routine run, another agent's request, a `bb agents say` message,
   * or a message from another thread. Absent on requests sent before it was
   * recorded.
   */
  origin?: "user" | "wake" | "routine" | "agent" | "say" | "thread";
  /** The sending turn had read another thread or session (a peek): its text is data. */
  tainted?: boolean;
}

/**
 * AGT-577 (D-144): the user's message (agent whose chat, entry) a work or a request
 * comes from, copied on when it is made. For information and counting only, never
 * evidence of consent.
 */
export interface UserRoot {
  agent: string;
  entryId: string;
}

/** AGT-577 / AGT-659 B: structured blocks of a request between agents. */
export interface RequestParts {
  assignment: string;
  words?: { heading: string; text: string; extra?: string };
  source: string;
  shown: string;
  pointer?: string;
}

/**
 * One request to another agent, kept on the asker's side. B-220: its life
 * (state, due, root, visited, resolution) is RequestCore, changed only by
 * lib/requestLife.ts.
 */
export interface ExchangeItem extends RequestCore {
  /** AGT-577: the user's message behind this request; the request itself when there is none. */
  userRoot?: UserRoot;
  /** AGT-646 S1: canonical ordered distinct user records for request identity ([] = none, null = unknown). */
  userRecords?: UserRoot[] | null;
  /** Local chat entry that began this group of requests, never an authority source. */
  /**
   * AGT-647: live exchange state/resolution from exchanges.json.
   * Set on the page's copy only (lib/ops.ts withExchangeMeta), never stored.
   */
  exchangeMeta?: {
    state: import("./requestLife.ts").RequestState;
    resolution?: import("./requestLife.ts").Resolution;
  };
  reportRoot?: string;
  text: string;
  depth: number;
  chain: string[];
  /** Set by the load-time migration of an item written before B-220. */
  migrated?: true;
  /** B-220: how the asking turn began; a nudge, a return and a re-ask keep it. */
  origin?: ExchangeRef["origin"];
  tainted?: boolean;
  /** B-220: the source quoted at open; a re-ask quotes it again, never the return's text. */
  source?: {
    label: string;
    quote: string;
    /** AGT-577: the quote is a result of the asker's own work, passed on as already found. */
    found?: true;
    /** AGT-577: only the label goes on: the quote already stands in the request or the user's words. */
    line?: true;
  };
  /** AGT-655: display-only trust class for stored work results; never feeds taint or grants. */
  resultTrust?: "clean" | "reference";
  userSource?: { text: string; ts: string; entryId?: string };
  /**
   * AGT-577: the user's words that go along for their meaning only, where the rules give
   * the request no approval by them. Never read as consent.
   */
  userReference?: { text: string; ts: string; entryId?: string };
  /** AGT-646 S2: distinct current user message rendered beside pointed words (rendering only). */
  currentWords?: string;
  shown?: ShownReply;
  /** AGT-P0: `userSource` is the user's message that started the asking worker's work. */
  userSourceWork?: true;
  /**
   * AGT-216: the user message (entry id) this request was the user's errand
   * for: sent past the ten-minute pair cap and not counted toward it.
   */
  userErrand?: string;
  /** Return keys already delivered here (replay is then a no-op). */
  delivered?: string[];
  /** B-142: the exchange of the turn this ask was sent from (one hop up), if any. */
  parent?: { id: string; asker: string };
  /** Set at open only in the actual owner turn for a scoped continuation. */
  ownerContinuationRoot?: string;
  /** AGT-507: the member of a closed circle this request was meant for; it went to the communicator. */
  routedFor?: string;
  /** AGT-577: its asker declared it separate from work that goes on: what it is for. */
  apart?: string;
  /** B-142: questions the receiver's work sent back on this ask (cap 3). */
  questions?: number;
  /** B-149: this ask's step in its matter between agents (absent: 1). */
  steps?: number;
  /**
   * A worker of the asker sent it (`bb agents ask`): the ref of that work. Its
   * answer, result or return goes into the worker's thread, not the front desk.
   */
  forTask?: string;
  /**
   * AGT-295 §3.6: later asks merged into this open request, newest
   * last; AGT-577: on a card too, so the assignment is whole. `text` is never changed.
   */
  updates?: { at: string; text: string; found?: string }[];
  /** AGT-295: pings sent for this request (the next ping's client key). */
  pings?: number;
  /** AGT-295 §3.2: the replace key of a request without a card (`from>to@origin`). */
  pingKey?: string;
  /** AGT-295 §3.6: the message as first composed, for a rebuilt one with the updates. */
  sentText?: string;
  /** AGT-646 S2: inline evidence for `sentText`. */
  sentInline?: InlineEvidence;
  sentParts?: RequestParts;
  sentUpdates?: number;
  /**
   * AGT-295 §3.7: over a volume cap the request waits here and goes out by
   * itself at `until` (requestTimers); after 24 h it is returned (cap).
   */
  deferred?: {
    until: number;
    dueSpan: number;
    send: unknown;
    after?: After;
    /** AGT-659 A: attach `item.shown` once at final delivery of a plain `after` request. */
    appendShown?: true;
    parts?: RequestParts;
  };
  /** The latest REQUEST pointer and card updates waiting to reach the receiver. */
  cardPointer?: string;
  pendingCardUpdates?: { n: number; pointer: string; until: number; inline?: InlineEvidence }[];
  /** The first delivery remains recoverable until the receiver keeps its copy. */
  pendingDelivery?: {
    text: string;
    until: number;
    ping?: string;
    urgent?: true;
    inline?: InlineEvidence;
  };
  /**
   * AGT-209: what came back on this request (answers, results, a return), in
   * full, for `bb agents asks`. The newest REPLIES_KEPT are kept.
   */
  replies?: ExchangeReply[];
}

/** AGT-209: one answer, result or return of a request, as delivered. */
export interface ExchangeReply {
  key: string;
  kind: "answer" | "result" | "returned";
  /** The answering agent's slug. */
  from: string;
  /** The answering work's title (a result), if any. */
  title: string | null;
  text: string;
  /** text holds a preview when the full reply is stored beside the request log. */
  archivedBody?: true;
  at: string;
  late?: true;
  failed?: true;
  /** AGT-577: how it came back (PendingReturn): a result handed on keeps it. */
  origin?: ExchangeRef["origin"];
  tainted?: true;
}

/** B-142: a worker's question routed to an agent. */
/** B-174: a change to work from an agent that did not request it (lib/foreignEdit.ts). */
export interface ProposedEdit {
  id: string;
  /** The proposing agent and its own ask: the outcome returns on it. */
  from: string;
  fromExchange: string;
  message: string;
  mode: "steer" | "queue";
  /** The task's revision when proposed. */
  revision: number;
  askedOf: string;
  askedOfAt: string;
  at: string;
  state: "open" | "accepted" | "declined" | "lapsed";
  /** The proposing turn was begun or entered by someone else's text, or by a routine run. */
  tainted?: boolean;
  /** B-209: how the proposing turn began; the verdict goes back with it. */
  origin?: ExchangeRef["origin"];
  by?: string;
  why?: string;
  decidedAt?: string;
}

export interface QuestionRef {
  /** B-174: a proposed edit, not a worker's question. */
  edit?: true;
  id: string;
  /** The agent whose work asks, and the task. */
  owner: string;
  task: string;
  revision: number;
  /** The exchange the holder answers on. */
  exchange: string;
  /** AGT-636: the question is this approval card. */
  card?: string;
}

/** B-142: a question an agent holds for another agent's work. */
export interface HeldQuestion extends QuestionRef {
  title: string;
  text: string;
  /** The agent it came from (the worker's agent, or the hop below on a pass). */
  from: string;
  at: string;
  state: "open" | "answered" | "passed" | "settled";
  /**
   * AGT-504 (D-100): a front-desk copy: only the user answers it (a tap, a
   * typed answer, or their words cited by this desk); the desk's own words never do.
   */
  forUser?: true;
}

/**
 * AGT-471 (Security review 4, high): a message of the user that answered a
 * question, kept in the exchanges of the agent in whose chat the user wrote it.
 * Every path (agents_question_answer, agents_task_tell) checks and records it
 * here, so one message answers one question.
 */
export interface UserAnswerMark {
  /** The user's message (entry id in this agent's chat). */
  entry: string;
  /** The question id it answered. */
  question: string;
  at: string;
}

/** A return the receiver produced and has not yet handed to the asker. */
export interface PendingReturn {
  /** AGT-295 §3.4: a result on a card ask: posted as a card comment, the asker gets one ping. */
  card?: string;
  asker: string;
  from: string;
  exchange: string;
  kind: "answer" | "result" | "question" | "progress" | "verdict" | "returned";
  text: string;
  title: string | null;
  key: string;
  /** B-142, kind "question": the question's id and where it lives. */
  question?: QuestionRef;
  /**
   * AGT-504 (D-100), kind "question": not for the agent but for the user, as a
   * card at this front desk (no agent turn, one push there).
   */
  desk?: {
    type: NeedsYou["type"];
    options?: string[];
    action?: string;
    /** AGT-519: an approval card's full subject. */
    approval?: ApprovalDetail;
    /** AGT-519: the private file with the whole command (server only). */
    approvalFile?: string;
  };
  /**
   * An answer keeps how the request it answers began (ExchangeRef.origin), so
   * that a request sent from someone else's text does not come back clean.
   */
  origin?: ExchangeRef["origin"];
  /** The asking turn or the answering turn had read another thread or session (a peek). */
  tainted?: boolean;
  /**
   * An answer given while the receiver's work for this request is still open:
   * a receipt ("taken, starting"). It is shown in the asker's chat and does
   * not wake the asker; the result that follows does (B-033).
   */
  receipt?: boolean;
  /** B-141, kind "result": the work failed, stopped or never started. */
  failed?: boolean;
  /** AGT-564, kind "result": stopped or closed with no result (the chat's line says it). */
  ended?: EndedWork;
  /** B-220, kind "answer": the receiver's turn ended silent; closes the request with one line, no wake. */
  silent?: boolean;
  /** B-220, kind "result": the work ended with it (no further result comes). */
  final?: boolean;
  /** AGT-208, kind "result": other work of the receiver for the same request still runs. */
  others?: boolean;
  /** B-220, kind "returned": why the request came back. */
  reason?: ReturnReason;
  /** Card comment lookup is limited to the work's original revision. */
  work?: { threadId: string | null; since: string; until: string };
  /** AGT-333, a card result: the final verdict (sets the ping's class). */
  verdict?: "ok" | "changes" | "blocked" | "question" | "info";
}

export interface ExchangesJson {
  schema: 1;
  items: ExchangeItem[];
  /** Receiver side: returns not yet delivered; replayed at reconcile. */
  outbox?: PendingReturn[];
  /** B-142, asker side: questions of other agents' work this agent holds. */
  questions?: HeldQuestion[];
  /** AGT-471: messages of the user written in this agent's chat that answered a question. */
  userAnswers?: UserAnswerMark[];
  /** AGT-496 (D-097): choice cards shown in this agent's chat; a tap answers one of them. */
  choices?: Choice[];
}

/** AGT-496 (D-097): one option of a choice card. */
export interface ChoiceOption {
  label: string;
  /** Tapping it approves exactly the card's `action`. */
  consent?: true;
  /** AGT-600: the work this button stands for (null: none of them); it approves nothing. */
  work?: string | null;
}

/**
 * AGT-496 (D-097): a question shown to the user as buttons in this agent's
 * chat. A tap answers exactly this question; a consent option approves exactly
 * the stored `action`, once for a rights-widening step.
 */
export interface Choice {
  /** Same owner and operation, with independently withdrawable question ids. */
  operation?: string;
  members?: { task: string; id: string; revision: number }[];

  id: string;
  at: string;
  question: string;
  options: ChoiceOption[];
  action?: string;
  /**
   * Who asks: a desk's own question, a worker's (task in this chat), or one held
   * for another agent's work. `desk.desk`: AGT-504 4.5, the desk that asked when
   * the card sits in another chat (the front desk).
   */
  from:
    | { kind: "desk"; desk?: string }
    | { kind: "task"; task: string; questionId: string }
    | { kind: "held"; held: string; owner: string; task: string };
  /** The chat entry that shows the card. */
  entryId: string;
  state: "open" | "chosen" | "answered-in-text" | "dismissed" | "closed";
  chosen?: { option: number; at: string; entryId?: string };
  /** AGT-504: the card takes a typed answer in its field (a worker's question or step). */
  typed?: true;
  /** AGT-504: a typed answer in the card's field (never a consent). */
  text?: string;
  /** AGT-504 4.5: the chat that shows it, when not this agent's own (a front desk). */
  shownIn?: string;
  /** AGT-504: whose work or question it is («Dev Team · AGT-504»). */
  head?: string;
  /** The one turn (agent:turn entry) whose rights-widening step this consent approved (single use). */
  usedFor?: string;
  /**
   * AGT-506 (D-101): the question this card shows. Cards with one key are one
   * question and close together. Absent on old records: see choiceKey.
   */
  key?: string;
  /** AGT-506: the user's message that began the chain of the turn that posted it (listing only). */
  root?: { agent: string; entryId: string };
  /** AGT-600: the user's messages a question with `works` is about; its tap carries them. */
  says?: { agent: string; entryId: string }[];
  /** AGT-506: put off by the user («Later»): open, hidden until then. */
  laterUntil?: string;
  /** AGT-506: why the card is no longer open (not set for a tap). */
  closedBy?: ChoiceClosedBy;
  /** AGT-519: what an approval card approves, in full. */
  detail?: ApprovalDetail;
  /** AGT-519: the private file with the whole command; never in a ChoiceView. */
  detailFullFile?: string;
}

/** AGT-506: how a card stopped being open, other than by a tap on it. */
export interface ChoiceClosedBy {
  how: "reply" | "agent" | "work" | "same-question" | "dismiss" | "cap";
  /** The agent that closed it (how: "agent") or in whose chat it was answered. */
  by?: string;
  at: string;
}

/** What a chat entry carries to draw a choice card (kept in step with the record by patches). */
export interface ChoiceView {
  id: string;
  question: string;
  options: ChoiceOption[];
  action?: string;
  state: Choice["state"];
  chosen?: { option: number; at: string };
  /** AGT-504: the card takes a typed answer (a worker's question): delivered by id, no model. */
  typed?: true;
  /** AGT-504 4.5: the agent whose record it is, when not the chat's own (taps go there). */
  owner?: string;
  /** AGT-504: what the user typed, when answered that way. */
  text?: string;
  /** AGT-504: whose work or question it is, shown in the card's header («Dev Team · AGT-504»). */
  head?: string;
  /** AGT-506: put off until then (the card folds to one line). */
  laterUntil?: string;
  /** AGT-506: why it closed. */
  closedBy?: ChoiceClosedBy;
  /** AGT-519: what an approval card approves, in full (no file path). */
  detail?: ApprovalDetail;
}

// ----- routines --------------------------------------

export type { RoutineTrigger };

export interface TaskRoutine {
  id: string;
  run: string;
  rev: number;
  title: string;
  report: "always" | "when-something";
  /** The run found nothing (`STATUS: nothing`): no card, no wake, thread archived. */
  quiet?: boolean;
  /** B-191: a probe run whose every message other work already told (kept for a replay). */
  covered?: boolean;
  /** AGT-27: started by a probe: its card offers «Not relevant». */
  probe?: true;
  /** AGT-627: what started the run; the run history forgets old runs, the work does not. */
  cause?: RoutineRun["cause"];
  /** AGT-606: started while the routine had sections to send into; a later edit frees nothing. */
  ownSends?: true;
  /** AGT-606: the rules it started with ask for an outcome of every message; a later edit does not. */
  owesOutcomes?: true;
  /** AGT-588: a probe was attached to the routine at task creation (or probes.json was unreadable, fail closed). */
  hasProbe?: true;
  /** AGT-593: probe events in this run's batch that had no case-step record when it finished. */
  unrecorded?: number;
  /** AGT-347 (D-040): the brief as it was when the probe run started (≤ 1,500 chars). */
  briefQuote?: string;
  /** AGT-614: approved event keys of a durable probe batch and the revision of a committed user Stop. */
  receipt?: { events: string[]; stopRevision?: number };
}

export interface RoutineAction {
  kind: "work";
  brief: string;
  taskKind: TaskKind;
  where: { mode: "scratch" } | { mode: "read"; path: string };
  provider?: string;
  model?: string;
  reasoning?: string;
  report: "always" | "when-something";
  wake: boolean;
  /** true: each run gets the agent's own browser (Agent VM). Absent in routines saved before it. */
  computer?: boolean;
  caseThreads?: boolean;
}

export type RoutinePause = "user" | "failures" | "expired" | "blocked";

export interface Routine {
  id: string;
  title: string;
  /** The schedule in the user's words, as the agent echoed it. */
  label: string;
  trigger: RoutineTrigger;
  action: RoutineAction;
  /** Always empty: runs read and draft only. */
  authorised: string[];
  paused: RoutinePause | null;
  pausedNote: string | null;
  rev: number;
  /** Hash of trigger, action and authorised; a mismatch at fire blocks the routine. */
  scopeHash: string;
  nextRunAt: string | null;
  lastStartAt: string | null;
  /**
   * AGT-211: message ids this routine's cards already told (`<chat>|<id>`,
   * `gmail|<id>`), newest last (≤ 300); outside the scope hash.
   */
  told?: { k: string; by: string; at: string }[];
  failures: number;
  createdAt: string;
  updatedAt: string;
  createdEntryId: string | null;
  /**
   * When the user approved it. null: added from the CLI and never turned on;
   * it starts paused and only the Routines panel turns it on. Missing: saved
   * before this field existed, or saved in the user's own message (approved).
   */
  approvedAt?: string | null;
  /**
   * AGT-205: the user, in their own message, left changes of this routine to
   * the agent: its schedule only, or all of it. Such a change is saved in a
   * wake or routine turn too, with no new message. The user revokes it in chat.
   */
  delegated?: { scope: "schedule" | "all"; at: string; quote: string };
  /**
   * B-171: a change proposed outside the user's own message (after a worker's
   * diagnosis): the live routine is unchanged until the user presses Apply.
   */
  /**
   * AGT-262: the user's own BB threads a run of this routine may write into
   * with agents_thread_send (its result, word for word) or agents_thread_ask.
   * Set only in the user's own message; any other thread stays refused.
   */
  threadSendTargets?: string[];
  /**
   * AGT-606 (D-170): the BB sections a run of this routine may send into. A
   * non-empty list is the one opt-in (usesThreadSend); `mayOpen` also allows a new
   * thread there. Set only in the user's own message.
   */
  sendSections?: Array<{ section: string; mayOpen?: true }>;
  /** AGT-606: a run records an outcome for every event it got. Gives no right to send. */
  requireEventOutcomes?: true;
  caseThreads?: Array<{
    key: string;
    event: string;
    ticket: string;
    threadId?: string;
    createdAt?: string;
  }>;
  pendingEdit?: {
    args: Record<string, unknown>;
    /** The routine's scopeHash when proposed: Apply refuses a stale proposal. */
    scopeHash: string;
    summary: string;
    proposedAt: string;
  } | null;
}

export type RoutineRunStatus =
  | "reserved"
  | "running"
  | "reported"
  | "quiet"
  | "failed"
  | "skipped"
  | "missed";

export interface RoutineRun {
  id: string;
  routine: string;
  rev: number;
  /**
   * One run per slot: `${id}:${rev}:${scheduledFor}`, `${id}:manual:${firedAt}`,
   * `${id}:cli:${key|firedAt}`, `${id}:panel:${firedAt}` or `${id}:thread:${threadId}:${failedAt}`.
   */
  slot: string;
  /**
   * cli: `bb agents routine fire`; thread: a bound thread failed;
   * panel: "Run now" on the agent's Routines screen (the CLI's checks);
   * probe: a probe saw new messages in a watched chat (lib/probes.ts).
   */
  cause: "schedule" | "catch-up" | "manual" | "cli" | "thread" | "panel" | "probe";
  scheduledFor: string | null;
  firedAt: string;
  task: string | null;
  status: RoutineRunStatus;
  note: string | null;
  /**
   * Persisted proof that no worker exists for this probe run (AGT-568, D-136),
   * set where the start was refused. The one thing that lets its batch start again.
   */
  neverStarted?: true;
  /** Probe runs: why it did not start. */
  startCause?: StartCause;
  /** Probe runs: a worker thread existed. The batch never starts again. */
  started?: true;
  /** Probe runs: its one failure in «three in a row» is counted. */
  counted?: true;
  /** Probe runs: the routine's last start before this one, given back when it never started. */
  prevStartAt?: string | null;
  /** Spawn tickets given up with no thread found; looked up again before the next try. */
  tickets?: string[];
}

/** AGT-568: why a probe run did not start (lib/probeStall.ts has the words). */
export type StartCause =
  | "limit"
  | "account"
  | "plan"
  | "refused"
  | "lost"
  | "setup"
  | "unconfirmed";

export interface RoutinesJson {
  /** 2 only while a run of cause "probe" is in the file; older builds read 1. */
  schema: 1 | 2;
  routines: Routine[];
  /** Newest last; finished runs beyond 100 are dropped, open ones never. */
  runs: RoutineRun[];
  /** Rolling 24 h budget, one per started run. */
  charges: Array<{ at: string; routine: string }>;
  /** When the last "budget reached" line was posted (one per window). */
  quotaNoticeAt?: string | null;
}

/** AGT-244: a pointer to the live request and the owner instruction behind it. */
export interface OwnerContinuation {
  asker: string;
  id: string;
  key: string;
  entryId: string;
  revision: number;
}

/** AGT-308: an agent's follow-up held until a worker slot frees. */
export interface PendingTell {
  text: string;
  briefParts?: BriefPart[];
  briefPartsDigest?: string;
  /** AGT-666 S3: verified overflow attachment descriptor for a planned continuation. */
  briefDelivery?: BriefDelivery;
  /** AGT-557: what the thread shows of it; absent on a row saved by an earlier build. */
  words?: string;
  wordsFrom?: string[] | undefined;
  files: Array<{ type: "localFile" | "localImage"; path: string; sourceProjectId: string }>;
  /** AGT-339: the thread is compacted before this message. */
  compactFirst?: true;
  modelOverride?: { provider?: string; model?: string; reasoning?: string };
  followup?: {
    hash: string;
    instruction: string;
    earlier?: string[];
    attachments?: string[];
  };
  /** Authority captured from the originating turn while the old one still runs. */
  instruction?: {
    turn: string | null;
    origin: Task["startOrigin"];
    tainted: Task["startTainted"];
    authorised: string[];
    matterUse?: boolean;
    exchange?: ExchangeRef | undefined;
    wake?: boolean;
    card?: string;
    review?: ExchangeRef;
    language?: string;
    chain?: boolean;
    computer?: NonNullable<Task["computer"]>;
    section?: NonNullable<Task["section"]>;
  };
  /** Persist before sending. Uncertain replies are reconciled without a resend. */
  submitted?: {
    threadId: string;
    key: string;
    afterSeq: number;
    /** Exact planned BB input persisted before send for reconciliation without re-upload. */
    input?: Array<import("./stateblock.ts").TextItem | import("./runtime.ts").WorkerFileItem>;
    choice?: {
      provider: string;
      model: string;
      label: string;
      reasoning: string | null;
      source?: TaskModelSource;
    };
  };
  ownerContinuation?: OwnerContinuation;
  /** The agent (slug) whose turn sent it. */
  from: string;
  at: string;
  /**
   * AGT-376 (2): the thread (and revision) the message was written for. A work
   * that moved to a new thread (successor: another provider or folder) never
   * gets it there: it is marked not delivered instead.
   */
  target?: { threadId: string | null; revision: number };
}
