// Shared data shapes for the plain-file store (spec section 4).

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
}

export interface AgentJson {
  schema: 1;
  slug: string;
  name: string;
  createdAt: string;
  archivedAt: string | null;
  frontDesk: FrontDesk;
  bindings: Binding[];
  stateCursor: string | null;
  readCursor: string | null;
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
  | { mode: "reuse"; source: string };

export interface NeedsYou {
  type: "approval" | "native-question" | "question";
  text: string;
  interactionId: string | null;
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
  wakeDelivery: WakeDelivery | null;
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

export interface FileLinkRecord {
  label: string;
  target: FileTarget;
}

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
  sender: { kind: "user" } | { kind: "agent-thread"; threadId: string };
  replyTo: string | null;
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
}

export interface AgentEntry extends ChatBase {
  kind: "agent";
  text: string;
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

export type ChatEntry = UserEntry | AgentEntry | TaskEntry | NoticeEntry | PatchEntry;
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
  workerPermissionMode: "auto" | "accept-edits";
  maxWorkers: number;
  resetAtTokens: number;
  chatTailEntries: number;
  notifyResults: boolean;
  notifyNeedsYou: boolean;
  showDiagnostics: boolean;
}

export const FILE_LIMITS = { identity: 16384, memory: 16384, state: 2048 } as const;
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
