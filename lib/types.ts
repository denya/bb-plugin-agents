// Shared data shapes for the plain-file store (spec section 4).

import type { RoutineTrigger } from "./routine-time.ts";

export type Role = "front-desk" | "worker";

export interface Binding {
  projectId?: string;
  path?: string;
  note: string;
}

export interface PendingReset {
  generation: number;
  preClearSeq: number;
}

export interface FrontDesk {
  threadId: string | null;
  spawnTicket: string | null;
  spawnTicketAt: string | null;
  generation: number;
  baselineTokens: number | null;
  turnsSinceReset: number;
  eventCursor: number;
  pendingReset: PendingReset | null;
  historySentForGeneration: number;
  lastOpenTasksHash: string | null;
  /** Turn ids already counted toward turnsSinceReset in this generation. */
  countedTurns: string[];
  /** v3 6.3: the user entry (or wake key) whose turn runs now, and its pick. */
  turnEntryId: string | null;
  turnPick: ModelPick | null;
}

/** A model chosen by the user for one message (spec v3 6.3). */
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
  frontDesk: FrontDesk;
  bindings: Binding[];
  stateCursor: string | null;
  readCursor: string | null;
  /** Read entries after readCursor (see lib/unread.ts). */
  readAhead?: string[];
  // schema 2 (spec v3 3.2)
  sectionId: string | null;
  order: number;
  avatar: Avatar | null;
  model: { model: string; reasoning: string } | null;
  hindsightTags: string[];
  hindsightSync: boolean;
  seedDirty: boolean;
  /** v3 18.4: the question asked before routing, waiting for the user. */
  pendingRoute?: PendingRoute | null;
  /** THREAD-ASK S1: the agent's own question waiting for the user's yes. */
  pendingAsk?: PendingAsk | null;
  /** v3 19.5: talk switches. */
  mayAsk?: boolean;
  mayBeAsked?: boolean;
  /** Skills of this agent: references to skill folders outside BB (lib/agentSkills.ts). */
  skills?: AgentSkill[];
}

export interface AgentSkill {
  /** Absolute skill folder holding SKILL.md. */
  path: string;
  name: string;
  description: string;
  addedAt: string;
}

export type RouteRule = "reply" | "bound" | "known" | "title" | "confirmed" | "ask";

export interface RouteInfo {
  threadId: string;
  title: string;
  key: string | null;
  rule: RouteRule;
  /** What was sent: the start of the text and the footer, for binding (18.6). */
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
}

export interface PendingRoute {
  candidates: string[];
  message: string;
  key: string;
  attachments: string[];
  userText: string;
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
  | { mode: "reuse"; source: string }
  /** v3 18: a routed message into one of the user's own threads. */
  | { mode: "thread" };

export interface NeedsYou {
  type: "approval" | "native-question" | "question";
  text: string;
  interactionId: string | null;
  /** The user dismissed this mark (tasks.dismissNeeds); the task keeps its state. */
  dismissedAt?: string | null;
}

export interface TaskResult {
  status: "done" | "question" | "failed" | "unclassified";
  text: string;
  turnId: string | null;
}

/** Delivery record of a wake message sent to the front desk (7.5). */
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

export interface Task {
  ref: string;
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
  reasoning: string | null;
  where: Where;
  sources: string[];
  attachments: string[];
  authorised: string[];
  wake: boolean;
  /** The worker drives this agent's browser place in the Agent VM plugin. */
  computer?: { place: string } | null;
  wakeDelivery: WakeDelivery | null;
  /** v3 6.3: the pick the task was started under (also for image tasks). */
  pick?: ModelPick | null;
  /** v3 9: a generated avatar. */
  purpose?: "avatar" | null;
  /** v3 18.5: a routed message; `threadId` stays null (not the plugin's thread). */
  route?: RouteInfo;
  /** v3 19.5: started in an exchange turn; its wake carries the lineage on. */
  exchange?: ExchangeRef;
  /** The front-desk turn (user entry id or wake key) that started it. */
  turn?: string | null;
  /** A run of a routine (automations design §5): quiet cards, its own wake line. */
  routine?: TaskRoutine;
  brief: string;
  lastInstruction: string | null;
  revision: number;
  eventCursor: number;
  needsYou: NeedsYou | null;
  result: TaskResult | null;
  stoppedByPlugin: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  closedAt: string | null;
}

export interface TasksJson {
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

/** A file or link a result declared (v3 10.1). */
export type FileLinkRecord = { label: string; target: FileTarget } | { label: string; url: string };

export type TaskEvent =
  | "queued"
  | "started"
  | "needs_you"
  | "review"
  | "result"
  | "failed"
  | "stopped"
  | "closed";

interface ChatBase {
  id: string;
  ts: string;
  eventKey?: string;
}

export interface UserEntry extends ChatBase {
  kind: "user";
  text: string;
  clientKey: string;
  sender:
    | { kind: "user" }
    | { kind: "agent-thread"; threadId: string }
    /** v3 19.5: another of the user's agents asked, or this is its answer to our ask. */
    | {
        kind: "agent";
        slug: string;
        exchange: ExchangeRef;
        returnOf?: { kind: "answer" | "result"; title: string | null };
      };
  /** The task ref this message continues (from the replied message or a task card). */
  replyTo: string | null;
  /** The chat entry the user replied to, and its quote as it was then. */
  replyEntry?: string | null;
  quote?: ReplyQuote | null;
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
  /** v3 6.3: model chosen for this message. */
  pick?: ModelPick | null;
}

export interface AgentEntry extends ChatBase {
  kind: "agent";
  text: string;
  vis?: string[];
  /** The task this reply is about: its turn's wake, reply target or the one task it started. */
  about?: string;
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
}

export interface TaskEntry extends ChatBase {
  kind: "task";
  task: string;
  thread: string | null;
  event: TaskEvent;
  title: string;
  model: string;
  text?: string;
  needsType?: NeedsYou["type"];
  files?: FileLinkRecord[];
  /** v3 10.5: visualizations of this entry, in text order. */
  vis?: string[];
  /** v3 10.4: how long the work ran, for result, review and failed. */
  ranMs?: number;
  /** v3 18.6: a routed message's thread; never shown as text. */
  link?: { threadId: string; title: string };
}

export interface NoticeEntry extends ChatBase {
  kind: "notice";
  level: "info" | "error";
  text: string;
  action?: "retry-front-desk" | "open-front-desk-interaction";
}

export interface PatchEntry extends ChatBase {
  kind: "patch";
  target: string;
  set: Record<string, unknown>;
}

/** v3 19.5: the asker's own outgoing ask, or a return shown without a wake. */
export interface RelayEntry extends ChatBase {
  kind: "relay";
  dir: "out" | "in";
  peer: string;
  text: string;
  title: string | null;
  /** Never rendered and never given to a model. */
  exchange: string;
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
  resetAtTokens: number;
  chatTailEntries: number;
  notifyResults: boolean;
  notifyNeedsYou: boolean;
  showDiagnostics: boolean;
  /** The agent list: the user's drag order, or the latest message first. */
  agentListOrder: "manual" | "recent";
  /** v3 19.5 */
  agentAsksPerHour: number;
  agentAsksPerDay: number;
  /** Optional: the user's name, given once in the front-desk seed. Empty: "the user". */
  ownerName: string;
  /** Optional extra line in every worker brief (for example a memory skill hint). */
  workerMemoryHint: string;
  /** Routines (automations design §3): "" means the server's zone. */
  routineTimezone: string;
  routinesPerAgent: number;
  routineRunsPerAgentDay: number;
  routineRunsPerDay: number;
}

/**
 * Limits in characters (spec v3 3.6). The parts add up to the whole seed, so
 * nothing is cut while each part is within its limit.
 */
export const LIMITS = {
  identity: 16_000,
  notes: 5_000,
  noteText: 500,
  state: 2_000,
  bindings: 2_000,
  frame: 6_500,
  seed: 31_500,
} as const;

/** Per-file limits in characters; MEMORY.md is no longer written (v3 3.7). */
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

// ----- schema 2 files (spec v3 section 3) ------------------------------------

export interface Section {
  id: string;
  name: string;
  collapsed: boolean;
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

// ----- spec v3 19.2: bindings.json -------------------------------------------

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

// ----- spec v3 19.5: agents talking ------------------------------------------

/** The same four fields everywhere (19.13 finding 4). */
export interface ExchangeRef {
  id: string;
  asker: string;
  depth: number;
  chain: string[];
}

export interface ExchangeItem {
  id: string;
  to: string;
  text: string;
  depth: number;
  chain: string[];
  wake: boolean;
  state: "sent" | "answered" | "closed" | "failed";
  askedAt: string;
  answered: boolean;
  results: number;
  /** Return keys already delivered here (replay is then a no-op). */
  delivered?: string[];
}

/** A return the receiver produced and has not yet handed to the asker (19.5). */
export interface PendingReturn {
  asker: string;
  from: string;
  exchange: string;
  kind: "answer" | "result";
  text: string;
  title: string | null;
  key: string;
}

export interface ExchangesJson {
  schema: 1;
  items: ExchangeItem[];
  /** Receiver side: returns not yet delivered; replayed at reconcile. */
  outbox?: PendingReturn[];
}

// ----- routines (automations design §3) --------------------------------------

export type { RoutineTrigger };

export interface TaskRoutine {
  id: string;
  run: string;
  rev: number;
  title: string;
  report: "always" | "when-something";
  /** The run found nothing (`STATUS: nothing`): no card, no wake, thread archived. */
  quiet?: boolean;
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
}

export type RoutinePause = "user" | "failures" | "expired" | "blocked";

export interface Routine {
  id: string;
  title: string;
  /** The schedule in the user's words, as the agent echoed it. */
  label: string;
  trigger: RoutineTrigger;
  action: RoutineAction;
  /** Always empty in v1: runs read and draft only. */
  authorised: string[];
  paused: RoutinePause | null;
  pausedNote: string | null;
  rev: number;
  /** Hash of trigger, action and authorised; a mismatch at fire blocks the routine. */
  scopeHash: string;
  nextRunAt: string | null;
  lastStartAt: string | null;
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
   * cli: `bb agents routine fire`; thread: a bound thread failed (design §6);
   * panel: "Run now" on the agent's Routines screen (the CLI's checks).
   */
  cause: "schedule" | "catch-up" | "manual" | "cli" | "thread" | "panel";
  scheduledFor: string | null;
  firedAt: string;
  task: string | null;
  status: RoutineRunStatus;
  note: string | null;
}

export interface RoutinesJson {
  schema: 1;
  routines: Routine[];
  /** Newest last; finished runs beyond 100 are dropped, open ones never. */
  runs: RoutineRun[];
  /** Rolling 24 h budget, one per started run. */
  charges: Array<{ at: string; routine: string }>;
  /** When the last "budget reached" line was posted (one per window). */
  quotaNoticeAt?: string | null;
}
