import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  constants,
  readFileSync,
  renameSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
// Plain-file store: one folder per agent, one writer, a
// per-agent queue, atomic JSON/Markdown writes and an append-only chat.

import {
  access,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { addressedHistory } from "./audience.ts";
import { markCarried } from "./chatReturn.ts";
import { chatId, chatNum, sha256 } from "./ids.ts";
import { markAnswers } from "./oneAnswer.ts";
import { markSuperseded } from "./peerLine.ts";
import { isLive, migrate } from "./requestLife.ts";
import { emptyRoutines, parseRoutinesFile, schemaFor } from "./routines-file.ts";
import { saysNothing } from "./saysNothing.ts";
import {
  type AgentFile,
  type AgentJson,
  type ArtifactsJson,
  type BindingsJson,
  type ChatEntry,
  charCount,
  type ExchangeItem,
  type ExchangeReply,
  type ExchangesJson,
  FILE_LIMITS,
  FILE_NAMES,
  type NewEntry,
  type NotesJson,
  type PublicEntry,
  type RoutesJson,
  type RoutinesJson,
  type SectionsJson,
  type StarredJson,
  type Task,
  type TasksJson,
} from "./types.ts";

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

export interface AgentRecord {
  agent: AgentJson;
  tasks: TasksJson;
  chat: ChatEntry[];
  keys: Set<string>;
  nextNum: number;
  fileMtimes: Record<AgentFile, number>;
  notes: NotesJson;
  routes: RoutesJson;
  exchanges: ExchangesJson;
  artifacts: ArtifactsJson;
  starred: StarredJson;
  routines: RoutinesJson;
  /** A broken or future-schema routines.json moved aside at load (path), for one notice. */
  routinesQuarantined?: string | null;
}

/** What `handoffText` gives for a text too long to carry: only where its file is. */
export const isHandoffPointer = (text: string) =>
  /^Full text \(\d+ characters\): [^\n]+$/.test(text);

export const emptyNotes = (): NotesJson => ({ schema: 1, notes: [], retractions: [] });
export const emptyRoutesFile = (): RoutesJson => ({ schema: 1, routes: [] });
export const emptyExchanges = (): ExchangesJson => ({ schema: 1, items: [] });
export const emptyArtifacts = (): ArtifactsJson => ({ schema: 1, items: [] });
export const emptyStarred = (): StarredJson => ({ schema: 1, items: [] });

/** Test hooks; never set in normal operation. */
export const testHooks: {
  afterChatAppend?: (entry: ChatEntry) => void;
  /** Between a write's temp file and the check that lets it replace the file. */
  beforeCommit?: () => Promise<void>;
} = {};

/** A write through a store whose plugin instance was reloaded or disabled. */
export class StoreClosedError extends Error {
  constructor() {
    super("The plugin was reloaded while this was running; the change was not saved. Try again.");
    this.name = "StoreClosedError";
  }
}

/** For files the plugin never writes (user inputs): any failure reads as absent. */
async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Where a state file that does not parse is moved, so no later save replaces it. */
const brokenPath = (path: string) =>
  `${path}.broken-${new Date().toISOString().replace(/[:.]/g, "-")}`;

/**
 * Reads a state file the plugin writes. Missing → null. Present but not JSON →
 * moved aside (its path pushed to `aside`) and null, so the caller's empty
 * default is saved next to the kept bytes, never over them. Other read errors
 * (permissions, I/O) are thrown: an empty default would overwrite the file.
 */
/**
 * R13 (review cycle 2): what a state file must hold. A file without its list
 * (`{}`) or of a newer schema is moved aside like broken JSON, never written over.
 */
type StateShape = { schema: number } & ({ list: string } | { records: readonly string[] });

async function readState<T>(path: string, aside: string[], shape?: StateShape): Promise<T | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  // Every state file is an object; `null`, a number or an array is as unreadable as bad JSON.
  const fits = (v: Record<string, unknown>) =>
    !shape ||
    (!(typeof v.schema === "number" && v.schema > shape.schema) &&
      ("list" in shape
        ? Array.isArray(v[shape.list])
        : shape.records.every((key) => {
            const field = v[key];
            return field !== null && typeof field === "object" && !Array.isArray(field);
          })));
  if (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    fits(value as Record<string, unknown>)
  )
    return value as T;
  const to = brokenPath(path);
  await rename(path, to);
  aside.push(to);
  return null;
}

async function mtime(path: string): Promise<number> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * routines.json: missing → empty; broken or of a
 * future schema → moved aside as routines.json.broken-<ts>, never overwritten.
 */
async function loadRoutines(
  dir: string,
): Promise<{ routines: RoutinesJson; routinesQuarantined: string | null }> {
  const path = join(dir, "routines.json");
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT")
      return { routines: emptyRoutines(), routinesQuarantined: null };
    throw err;
  }
  const parsed = parseRoutinesFile(text);
  if (parsed) return { routines: parsed, routinesQuarantined: null };
  const aside = brokenPath(path);
  await rename(path, aside);
  return { routines: emptyRoutines(), routinesQuarantined: aside };
}

export function emptyFrontDesk(): AgentJson["frontDesk"] {
  return {
    threadId: null,
    spawnTicket: null,
    spawnTicketAt: null,
    generation: 0,
    baselineTokens: null,
    turnsSinceReset: 0,
    eventCursor: 0,
    pendingReset: null,
    historySentForGeneration: -1,
    lastOpenTasksHash: null,
    countedTurns: [],
    turnEntryId: null,
    turnPick: null,
  };
}

/** A new agent record in schema 2. */
export function newAgentJson(fields: {
  slug: string;
  name: string;
  bindings?: AgentJson["bindings"];
  order?: number;
  sectionId?: string | null;
}): AgentJson {
  return {
    schema: 2,
    slug: fields.slug,
    name: fields.name,
    createdAt: new Date().toISOString(),
    archivedAt: null,
    frontDesk: emptyFrontDesk(),
    bindings: fields.bindings ?? [],
    stateCursor: null,
    readCursor: null,
    sectionId: fields.sectionId ?? null,
    order: fields.order ?? 1,
    avatar: null,
    model: null,
    workerModel: null,
    hindsightTags: [],
    hindsightSync: false,
    seedDirty: false,
    pendingRoute: null,
    mayAsk: true,
    mayBeAsked: true,
  };
}

/** Applies patch lines in order and returns the public entries. */
/** The newest agent.json schema this plugin writes (lib/migrate.ts). */
export const AGENT_SCHEMA = 2;

export function materialize(lines: readonly ChatEntry[]): PublicEntry[] {
  const out: PublicEntry[] = [];
  const index = new Map<string, number>();
  for (const line of lines) {
    if (line.kind === "patch") {
      const at = index.get(line.target);
      if (at === undefined) continue;
      const current = out[at];
      if (current) out[at] = { ...current, ...line.set } as PublicEntry;
      continue;
    }
    // AGT-636: stored before the word "null" was read as no result. Never shown.
    if (line.kind === "agent" && line.eventKey?.startsWith("confirmed:") && saysNothing(line.text))
      continue;
    index.set(line.id, out.length);
    out.push(line);
  }
  return out;
}

export class Store {
  readonly root: string;
  private readonly records = new Map<string, AgentRecord>();
  private readonly locks = new Map<string, SlugLock>();
  /** The agents whose queue the running work holds. */
  private readonly holding = new AsyncLocalStorage<ReadonlyMap<string, Hold>>();
  private readonly appends = new Map<string, Promise<unknown>>();
  /** Deleted agents (deep archive): folders kept on disk, never loaded. */
  private readonly deletedSlugs = new Set<string>();
  sections: SectionsJson = { schema: 1, sections: [] };
  /** Which agent each thread and project belongs to. */
  bindings: BindingsJson = { schema: 1, threads: {}, projects: {} };
  /**
   * Set when the plugin instance that owns this store was reloaded or disabled.
   * The new instance has read the files since: this one's copy is older, and
   * a late event must not write it over theirs (B-109). A write then throws
   * StoreClosedError: a silent no-op would tell a caller that was mid-way (a
   * message being sent, a file being saved) that its change was kept.
   */
  private closed = false;

  close(): void {
    this.closed = true;
  }

  /**
   * AGT-604: the temp file is written first; the check of the mark and the rename
   * that replaces the file are then one step with no await between them. A write
   * that a close or a newer copy's claim overtook is refused there.
   */
  private async write(path: string, content: string, mode?: number): Promise<void> {
    this.assertWriter();
    // Unique per write: two writes of one file in the same millisecond must not share a
    // temp file. The token says which copy left it.
    const tmp = `${path}.tmp-${this.writerToken ?? process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
    try {
      await writeFile(tmp, content, { encoding: "utf8", mode });
      await testHooks.beforeCommit?.();
      this.assertWriter();
      renameSync(tmp, path);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
  }

  /**
   * AGT-272, AGT-604: the token of the plugin copy that claimed the agents folder
   * last. Two copies alive at once (a reload that left the old one running) wrote the
   * same chat record numbers and old snapshots over new ones; a copy whose token is not
   * the folder's writes nothing. Null (never claimed, as in tests) checks nothing.
   */
  private writerToken: string | null = null;
  /** The mark this copy's claim replaced: put back when BB gives this copy up. */
  private replacedToken: string | null = null;
  /** The plugin's log; set by server.ts. */
  warn: ((text: string) => void) | null = null;
  private markUnreadable = false;

  private writerPath(): string {
    return join(this.root, ".writer");
  }

  /**
   * Claims the agents folder for this copy. Called BEFORE its files are loaded: what an
   * older copy saved until now is read by the load, and nothing it saves later lands.
   * The rename is synchronous so that it never falls inside another copy's check. A copy
   * BB gave up meanwhile (its start took too long) does not take the place any more.
   */
  async claimWriter(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    if (this.closed) throw new StoreClosedError();
    this.writerToken = `${process.pid}-${randomBytes(6).toString("hex")}`;
    try {
      this.replacedToken = readFileSync(this.writerPath(), "utf8");
    } catch {
      this.replacedToken = null;
    }
    this.mark(this.writerToken);
  }

  private mark(token: string): void {
    const tmp = `${this.writerPath()}.tmp-${this.writerToken}`;
    writeFileSync(tmp, token);
    renameSync(tmp, this.writerPath());
  }

  /**
   * AGT-604: this copy ends. BB starts a replacement beside the running copy and keeps
   * that one when the start fails, so the place goes back to the copy it was taken from.
   * After an ordinary reload the mark is already the newer copy's and stays.
   */
  releaseWriter(): void {
    this.closed = true;
    if (this.replacedToken !== null && this.holdsMark()) this.mark(this.replacedToken);
  }

  /** Whether the folder's mark is this copy's. One that cannot be read is not (AGT-604). */
  private holdsMark(): boolean {
    try {
      const own = readFileSync(this.writerPath(), "utf8") === this.writerToken;
      this.markUnreadable = false;
      return own;
    } catch (err) {
      if (!this.markUnreadable)
        this.warn?.(
          `${this.writerPath()} cannot be read (${(err as NodeJS.ErrnoException).code ?? err}): nothing is saved until it can; reload the plugin to write it again`,
        );
      this.markUnreadable = true;
      return false;
    }
  }

  /**
   * Throws while the folder is not this copy's to write. Synchronous: the caller writes in
   * the same step. Files written outside the store ask here too. Only close() is final:
   * a replacement that fails to start gives the place back.
   */
  assertWriter(): void {
    if (this.closed || (this.writerToken && !this.holdsMark())) throw new StoreClosedError();
  }

  private async appendTo(path: string, text: string, encoding?: "utf8"): Promise<void> {
    this.assertWriter();
    appendFileSync(path, text, encoding ?? "utf8");
    this.chatBytes.set(path, (this.chatBytes.get(path) ?? 0) + Buffer.byteLength(text));
  }

  /** How much of each chat file (by path) this copy has read or written. */
  private readonly chatBytes = new Map<string, number>();

  /**
   * AGT-604: a replacement that failed to start may have written chat records before the
   * place came back: they are taken in, or the next record would reuse their numbers.
   */
  private catchUpChat(path: string, record: AgentRecord): void {
    const known = this.chatBytes.get(path);
    if (known === undefined || (statSync(path, { throwIfNoEntry: false })?.size ?? 0) <= known)
      return;
    const bytes = readFileSync(path);
    for (const text of bytes.subarray(known).toString("utf8").split("\n")) {
      if (text.trim() === "") continue;
      let line: ChatEntry;
      try {
        line = JSON.parse(text) as ChatEntry;
      } catch {
        this.skippedLines += 1;
        continue;
      }
      record.chat.push(line);
      if (line.eventKey) record.keys.add(line.eventKey);
      record.nextNum = Math.max(record.nextNum, chatNum(line.id) + 1);
    }
    this.chatBytes.set(path, bytes.length);
  }

  /**
   * AGT-272 (doctor --fix): later records that reuse an earlier record's number get
   * fresh numbers; the chat file is written again from memory. Returns how many.
   */
  repairDuplicateIds(slug: string): Promise<number> {
    const work = async (): Promise<number> => {
      const record = this.require(slug);
      this.catchUpChat(join(this.dir(slug), "chat.jsonl"), record);
      const seen = new Set<string>();
      let fixed = 0;
      for (const line of record.chat) {
        if (seen.has(line.id)) {
          (line as { id: string }).id = chatId(record.nextNum);
          record.nextNum += 1;
          fixed += 1;
        }
        seen.add(line.id);
      }
      if (fixed) {
        const path = join(this.dir(slug), "chat.jsonl");
        const text = record.chat.map((l) => `${JSON.stringify(l)}\n`).join("");
        await this.write(path, text);
        this.chatBytes.set(path, Buffer.byteLength(text));
      }
      return fixed;
    };
    const prev = this.appends.get(slug) ?? Promise.resolve();
    const next = prev.then(work, work);
    this.appends.set(
      slug,
      next.catch(() => undefined),
    );
    return next;
  }

  /** Corrupt chat lines skipped while loading (reported by doctor). */
  skippedLines = 0;
  /** AGT-36 (L8): the same, per agent, for the doctor's notes. */
  readonly skippedBySlug = new Map<string, number>();
  /** State files that did not parse and were moved aside while loading (reported by doctor). */
  readonly quarantined: string[] = [];
  /**
   * Agents whose agent.json exists but does not parse: not loaded, folder left
   * as it is, slug kept taken so a new agent cannot write over its files.
   */
  readonly unreadable: string[] = [];
  /** Slugs chosen by a create that has not finished: taken from the choice on, with no await between. */
  readonly reserved = new Set<string>();

  constructor(root: string) {
    this.root = expandHome(root);
  }

  dir(slug: string): string {
    return join(this.root, slug);
  }

  private lock(slug: string): SlugLock {
    let l = this.locks.get(slug);
    if (!l) {
      l = new SlugLock();
      this.locks.set(slug, l);
    }
    return l;
  }

  /** Serialises all work for one agent, first come first served. */
  async run<T>(slug: string, work: () => Promise<T>): Promise<T> {
    const lock = this.lock(slug);
    await lock.acquire();
    // One hold per acquisition: work this run leaves behind (a detached
    // promise, a timer) inherits it, but cannot let go of a queue it no longer has.
    const hold: Hold = { live: true, out: false };
    try {
      const held = new Map(this.holding.getStore());
      held.set(slug, hold);
      return await this.holding.run(held, work);
    } finally {
      hold.live = false;
      // A wait it left running (detached) has the queue let go: it gives it back.
      if (!hold.out) lock.release();
    }
  }

  /** True while the running work holds the agent's queue (and has not let it go). */
  holds(slug: string): boolean {
    const h = this.holding.getStore()?.get(slug);
    return !!h && h.live && !h.out;
  }

  /**
   * B-114 (AGT-103): a slow wait (a model check, a thread stopping) lets the
   * agent's queue go while it runs, so chat reads, drains and reconcile of the
   * agent do not wait with it; the queue is taken back, in line, before the
   * work goes on. Whatever was read before the wait may have changed after it:
   * the caller checks again before it commits. Not holding the queue (outside
   * it, after its run ended, or already let go): just runs.
   */
  async outside<T>(slug: string, wait: () => Promise<T>): Promise<T> {
    const held = this.holding.getStore();
    const hold = held?.get(slug);
    if (!held || !hold?.live || hold.out) return wait();
    const lock = this.lock(slug);
    const rest = new Map(held);
    rest.delete(slug);
    hold.out = true;
    lock.release();
    try {
      return await this.holding.run(rest, wait);
    } finally {
      await lock.acquire();
      hold.out = false;
      // The run ended while this wait was out: nothing goes on in it.
      if (!hold.live) lock.release();
    }
  }

  slugs(): string[] {
    return [...this.records.keys()].sort();
  }

  get(slug: string): AgentRecord | undefined {
    return this.records.get(slug);
  }

  /** Slugs of deleted agents (deep archive), sorted. */
  deleted(): string[] {
    return [...this.deletedSlugs].sort();
  }

  /** A slug a new agent may not take: a loaded or deleted agent has its folder. */
  taken(slug: string): boolean {
    return (
      this.records.has(slug) ||
      this.deletedSlugs.has(slug) ||
      this.unreadable.includes(slug) ||
      this.reserved.has(slug)
    );
  }

  /**
   * Deep archive: marks agent.json deleted and forgets the agent. Every list,
   * routine sweep, event and tool goes through `slugs()`/`get()`, so nothing of
   * it runs or shows again. Run inside the agent's queue.
   */
  async markDeleted(slug: string, at: string): Promise<void> {
    const record = this.require(slug);
    record.agent.deletedAt = at;
    await this.saveAgent(slug);
    this.records.delete(slug);
    this.deletedSlugs.add(slug);
  }

  /** Undoes markDeleted: clears the mark and loads the agent again. */
  async restoreDeleted(slug: string): Promise<AgentRecord> {
    if (!this.deletedSlugs.has(slug)) throw new Error(`No deleted agent "${slug}".`);
    const file = join(this.dir(slug), "agent.json");
    const agent = await readJson<AgentJson>(file);
    if (!agent || agent.slug !== slug) throw new Error(`Cannot read ${file}.`);
    agent.deletedAt = null;
    await this.write(file, `${JSON.stringify(agent, null, 2)}\n`);
    // The slug stays taken until the agent is loaded: a failed load must not free it.
    const record = await this.load(slug);
    if (!record) throw new Error(`Cannot load "${slug}".`);
    this.records.set(slug, record);
    this.deletedSlugs.delete(slug);
    return record;
  }

  require(slug: string): AgentRecord {
    const record = this.records.get(slug);
    if (!record) throw new Error(`No agent "${slug}".`);
    return record;
  }

  async loadAll(): Promise<void> {
    await mkdir(this.root, { recursive: true });
    const q = this.quarantined;
    this.sections = (await readState<SectionsJson>(join(this.root, "sections.json"), q, {
      list: "sections",
      schema: 1,
    })) ?? { schema: 1, sections: [] };
    this.bindings = (await readState<BindingsJson>(join(this.root, "bindings.json"), q, {
      records: ["threads", "projects"],
      schema: 1,
    })) ?? { schema: 1, threads: {}, projects: {} };
    const names = await readdir(this.root, { withFileTypes: true });
    for (const entry of names) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      try {
        const record = await this.load(entry.name);
        if (record) this.records.set(entry.name, record);
      } catch (err) {
        if (err instanceof StoreClosedError) throw err;
        // One agent's unreadable file (permissions, I/O) must not stop the others loading;
        // its folder is left as it is and its slug stays taken.
        this.unreadable.push(entry.name);
      }
    }
    await this.migrateRequests();
  }

  /**
   * B-220: requests written before the request state machine get its fields.
   * Run once all agents are loaded: whether an old answer was only a receipt
   * depends on the receiver's work. The old file is kept beside the new one.
   */
  private async migrateRequests(now = Date.now()): Promise<void> {
    const working = ["queued", "starting", "running", "needs_you"];
    for (const [slug, record] of this.records) {
      const items = record.exchanges.items as unknown as Record<string, unknown>[];
      if (!items.some((i) => typeof i.due !== "number")) continue;
      record.exchanges.items = items.map((i) => {
        if (typeof i.due === "number") return i as unknown as ExchangeItem;
        const live = !!this.records
          .get(i.to as string)
          ?.tasks.tasks.some((t) => t.exchange?.id === i.id && working.includes(t.state));
        const next = migrate(i as never, live, now) as unknown as Record<string, unknown>;
        delete next.answered;
        delete next.workFailed;
        return next as unknown as ExchangeItem;
      });
      const dir = this.dir(slug);
      await writeFile(
        join(dir, "exchanges.pre-b220.json"),
        `${JSON.stringify({ items }, null, 2)}\n`,
      ).catch(() => {});
      await this.saveExchanges(slug);
    }
  }

  private async load(slug: string): Promise<AgentRecord | null> {
    const dir = this.dir(slug);
    let agent: AgentJson | null;
    try {
      agent = JSON.parse(await readFile(join(dir, "agent.json"), "utf8")) as AgentJson;
    } catch (err) {
      // A folder without agent.json is not an agent; one that does not parse is kept as it is.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      if (!(err instanceof SyntaxError)) throw err;
      this.unreadable.push(slug);
      return null;
    }
    if (!agent || typeof agent !== "object" || agent.slug !== slug) {
      // Parsed but not this agent's record: keep the folder and its slug, as for bad JSON.
      this.unreadable.push(slug);
      return null;
    }
    // R13 (review cycle 2): agent.json from a newer plugin is left as it is:
    // loading it here would migrate it down and write it over.
    if (typeof agent.schema === "number" && agent.schema > AGENT_SCHEMA) {
      this.unreadable.push(slug);
      return null;
    }
    if (agent.deletedAt) {
      this.deletedSlugs.add(slug);
      return null;
    }
    agent.frontDesk = { ...emptyFrontDesk(), ...agent.frontDesk };
    const q = this.quarantined;
    const before = q.length;
    const tasks = (await readState<TasksJson>(join(dir, "tasks.json"), q, {
      list: "tasks",
      schema: 1,
    })) ?? {
      schema: 1,
      tasks: [],
    };
    const skippedBefore = this.skippedLines;
    const chat = await this.loadChat(join(dir, "chat.jsonl"));
    if (this.skippedLines > skippedBefore)
      this.skippedBySlug.set(slug, this.skippedLines - skippedBefore);
    const keys = new Set<string>();
    let maxNum = 0;
    for (const line of chat) {
      if (line.eventKey) keys.add(line.eventKey);
      maxNum = Math.max(maxNum, chatNum(line.id));
    }
    const record: AgentRecord = {
      agent,
      tasks,
      chat,
      keys,
      nextNum: maxNum + 1,
      fileMtimes: await this.fileMtimes(slug),
      notes:
        (await readState<NotesJson>(join(dir, "notes.json"), q, { list: "notes", schema: 1 })) ??
        emptyNotes(),
      routes:
        (await readState<RoutesJson>(join(dir, "routes.json"), q, { list: "routes", schema: 1 })) ??
        emptyRoutesFile(),
      exchanges:
        (await readState<ExchangesJson>(join(dir, "exchanges.json"), q, {
          list: "items",
          schema: 1,
        })) ?? emptyExchanges(),
      artifacts:
        (await readState<ArtifactsJson>(join(dir, "artifacts.json"), q, {
          list: "items",
          schema: 1,
        })) ?? emptyArtifacts(),
      starred:
        (await readState<StarredJson>(join(dir, "starred.json"), q, {
          list: "items",
          schema: 1,
        })) ?? emptyStarred(),
      ...(await loadRoutines(dir)),
    };
    // Write the empty default of each file moved aside now, so migration does
    // not take the missing file for an old agent and rebuild it from MEMORY.md.
    for (const aside of q.slice(before)) {
      const name = basename(aside).replace(/\.broken-.*$/, "");
      const key = name.replace(/\.json$/, "") as keyof AgentRecord;
      await this.saveJson(slug, name, record[key]);
    }
    return record;
  }

  /** With `now` (fireRoutine's clock) charges older than 24 h are dropped. */
  async saveRoutines(slug: string, now?: number): Promise<void> {
    const file = this.require(slug).routines;
    const open = (r: { status: string }) => r.status === "reserved" || r.status === "running";
    const closed = file.runs.filter((r) => !open(r));
    if (closed.length > 100) {
      const drop = new Set(closed.slice(0, closed.length - 100));
      file.runs = file.runs.filter((r) => !drop.has(r));
    }
    if (now !== undefined) {
      const cutoff = now - 86_400_000;
      file.charges = file.charges.filter((c) => Date.parse(c.at) > cutoff);
    }
    file.schema = schemaFor(file);
    await this.saveJson(slug, "routines.json", file);
  }

  /** Whether a schema-2 file exists on disk (migration steps are skipped then). */
  async exists(slug: string, file: string): Promise<boolean> {
    try {
      await stat(join(this.dir(slug), file));
      return true;
    } catch {
      return false;
    }
  }

  async saveNotes(slug: string): Promise<void> {
    await this.saveJson(slug, "notes.json", this.require(slug).notes);
  }

  async saveExchanges(slug: string): Promise<void> {
    const file = this.require(slug).exchanges;
    const removedBodies = new Set<string>();
    if (file.items.length > 50) {
      // An open exchange still waits for its answer, and the ask caps count the last day:
      // only closed items older than a day and outside the last 50 are dropped.
      const day = Date.now() - 86_400_000;
      const keepFrom = file.items.length - 50;
      file.items = file.items.filter((item, index) => {
        if (index >= keepFrom || isLive(item) || Date.parse(item.askedAt) > day) return true;
        for (const reply of item.replies ?? [])
          if (reply.archivedBody) removedBodies.add(reply.key);
        return false;
      });
    }
    for (const item of file.items) {
      for (const reply of item.replies ?? []) {
        if (reply.archivedBody || reply.text.length <= 420) continue;
        try {
          await this.write(this.replyBodyPath(slug, reply.key), reply.text, 0o600);
          reply.text = `${reply.text.slice(0, 420)}…`;
          reply.archivedBody = true;
        } catch (error) {
          if (error instanceof StoreClosedError) throw error;
          // Keep the entire inline copy if the separate write cannot be made.
        }
      }
    }
    await this.saveJson(slug, "exchanges.json", file);
    if (removedBodies.size) {
      for (const item of file.items)
        for (const reply of item.replies ?? []) removedBodies.delete(reply.key);
      for (const key of removedBodies)
        await unlink(this.replyBodyPath(slug, key)).catch(() => undefined);
    }
  }

  private replyBodyPath(slug: string, key: string): string {
    return join(this.dir(slug), `exchange-reply.${sha256(key)}.txt`);
  }

  /**
   * AGT-511: where a routine's per-run data goes: the same path every run (the
   * brief names it, and the brief must not change for the prompt cache). Beside
   * the agents folder, like hand-offs, never inside it.
   */
  runFilePath(slug: string, routineId: string): string {
    const safe = (x: string) => x.replace(/[^A-Za-z0-9_-]/g, "_");
    return join(`${resolve(this.root)}-runs`, safe(slug), `${safe(routineId)}.md`);
  }

  /** AGT-511: writes a routine run's data file (0600, folder 0700). */
  async writeRunFile(path: string, text: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await this.write(path, text, 0o600);
  }

  async handoffText(slug: string, text: string, max = 30_000, workRef?: string): Promise<string> {
    if (text.length <= max) return text;
    const scope = workRef && /^t_[a-z0-9_]+$/i.test(workRef) ? workRef : "exchanges";
    const dir = join(`${resolve(this.root)}-handoffs`, slug);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const name = `${scope}.${sha256(text)}.txt`;
    const path = join(dir, name);
    await this.write(path, text, 0o600);
    await this.pruneHandoffs(dir, name).catch(() => undefined);
    return `Full text (${text.length} characters): ${path}`;
  }

  /**
   * The words behind a pointer this plugin wrote (handoffText) for one of `slugs`; any other
   * text comes back as it is: a worker can write a line that looks like a pointer to any file.
   */
  async readHandoff(slugs: readonly string[], text: string): Promise<string> {
    if (!isHandoffPointer(text.trim())) return text;
    const path = text.trim().replace(/^[^:]+: /, "");
    const ours = slugs.some((slug) => {
      const dir = join(`${resolve(this.root)}-handoffs`, slug);
      const name = path.slice(dir.length + 1);
      return (
        path === join(dir, name) && /^(?:exchanges|t_[a-z0-9_]+)\.[0-9a-f]{64}\.txt$/i.test(name)
      );
    });
    if (!ours) return text;
    return readFile(path, {
      encoding: "utf8",
      flag: constants.O_RDONLY | constants.O_NOFOLLOW,
    }).catch(() => text);
  }

  private async pruneHandoffs(dir: string, keepName: string): Promise<void> {
    const cutoff = Date.now() - 7 * 86_400_000;
    const maxFiles = 100;
    const files: Array<{ name: string; mtime: number }> = [];
    for (const name of await readdir(dir)) {
      if (name === keepName || !/^(?:exchanges|t_[a-z0-9_]+)\.[0-9a-f]{64}\.txt$/i.test(name))
        continue;
      const info = await stat(join(dir, name)).catch(() => null);
      if (!info?.isFile()) continue;
      if (info.mtimeMs < cutoff) {
        await unlink(join(dir, name)).catch(() => undefined);
        continue;
      }
      files.push({ name, mtime: info.mtimeMs });
    }
    if (files.length >= maxFiles) {
      files.sort((a, b) => b.mtime - a.mtime);
      for (const old of files.slice(maxFiles - 1))
        await unlink(join(dir, old.name)).catch(() => undefined);
    }
  }

  async readReplyText(slug: string, reply: ExchangeReply): Promise<string> {
    if (!reply.archivedBody) return reply.text;
    return readFile(this.replyBodyPath(slug, reply.key), {
      encoding: "utf8",
      flag: constants.O_RDONLY | constants.O_NOFOLLOW,
    }).catch(() => `${reply.text} (full reply unavailable)`);
  }

  async saveRoutes(slug: string): Promise<void> {
    await this.saveJson(slug, "routes.json", this.require(slug).routes);
  }

  async saveArtifacts(slug: string): Promise<void> {
    await this.saveJson(slug, "artifacts.json", this.require(slug).artifacts);
  }

  async saveStarred(slug: string): Promise<void> {
    await this.saveJson(slug, "starred.json", this.require(slug).starred);
  }

  private async saveJson(slug: string, name: string, value: unknown): Promise<void> {
    await this.write(join(this.dir(slug), name), `${JSON.stringify(value, null, 2)}\n`);
  }

  /** probes.json (lib/probes.ts owns its shape and its check). */
  async saveProbesFile(slug: string, value: unknown): Promise<void> {
    await this.saveJson(slug, "probes.json", value);
  }

  /** AGT-406: thread push levels the plugin changed, and the last push keys. */
  async readPushState(): Promise<unknown> {
    return readJson<unknown>(join(this.root, "push-state.json"));
  }

  async savePushState(value: unknown): Promise<void> {
    await this.write(join(this.root, "push-state.json"), JSON.stringify(value), 0o600);
  }

  async snapshotProbeUpgrade(snapshot: () => Promise<unknown>): Promise<void> {
    const path = join(this.root, "probe-reader-upgrade-v1.json");
    try {
      await access(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await this.write(path, JSON.stringify(await snapshot()), 0o600);
    }
  }

  async quarantineProbeReader(id: string): Promise<string | null> {
    const path = join(this.root, `probe-reader-${id}.json`);
    const aside = brokenPath(path);
    try {
      await rename(path, aside);
      this.quarantined.push(aside);
      return aside;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async readProbeReader(id: string): Promise<unknown> {
    const path = join(this.root, `probe-reader-${id}.json`);
    const value = await readFile(path, "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (value === null) return null;
    try {
      return JSON.parse(value);
    } catch {
      await this.quarantineProbeReader(id);
      return null;
    }
  }

  async saveProbeReader(id: string, value: unknown): Promise<void> {
    await this.write(join(this.root, `probe-reader-${id}.json`), JSON.stringify(value), 0o600);
  }

  /** bindings.json, written inside the global queue of lib/bindings.ts. */
  async saveBindings(): Promise<void> {
    await this.write(
      join(this.root, "bindings.json"),
      `${JSON.stringify(this.bindings, null, 2)}\n`,
    );
  }

  /** sections.json is written inside one global queue. */
  async saveSections(): Promise<void> {
    await this.write(
      join(this.root, "sections.json"),
      `${JSON.stringify(this.sections, null, 2)}\n`,
    );
  }

  async sectionsFileExists(): Promise<boolean> {
    try {
      await stat(join(this.root, "sections.json"));
      return true;
    } catch {
      return false;
    }
  }

  private async loadChat(path: string): Promise<ChatEntry[]> {
    let raw: string;
    try {
      const bytes = await readFile(path);
      this.chatBytes.set(path, bytes.length);
      raw = bytes.toString("utf8");
    } catch (err) {
      // Only a missing chat is empty: a chat read as empty would reuse ids and lose dedup keys.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const out: ChatEntry[] = [];
    const lines = raw.split("\n");
    // The last segment has no newline after it: a torn write if non-empty.
    const torn = lines.pop() ?? "";
    for (const line of lines) {
      if (line.trim() === "") continue;
      try {
        out.push(JSON.parse(line) as ChatEntry);
      } catch {
        // A complete but corrupt line is skipped; the lines after it stay.
        this.skippedLines += 1;
      }
    }
    if (torn.trim() !== "") {
      let entry: ChatEntry | null = null;
      try {
        entry = JSON.parse(torn) as ChatEntry;
      } catch {
        // A torn append (crash mid-write): cut it off so the next line is clean.
        // Not once a newer copy has claimed the folder: it may have appended since.
        this.assertWriter();
        const kept = Buffer.byteLength(raw, "utf8") - Buffer.byteLength(torn, "utf8");
        truncateSync(path, kept);
        this.chatBytes.set(path, kept);
      }
      if (entry) {
        out.push(entry);
        // Valid but unterminated: terminate it so the next append starts clean.
        // A failure here is thrown, never answered by cutting a valid line.
        await this.appendTo(path, "\n", "utf8");
      }
    }
    return out;
  }

  async fileMtimes(slug: string): Promise<Record<AgentFile, number>> {
    const dir = this.dir(slug);
    return {
      identity: await mtime(join(dir, FILE_NAMES.identity)),
      memory: await mtime(join(dir, FILE_NAMES.memory)),
      state: await mtime(join(dir, FILE_NAMES.state)),
    };
  }

  async create(agent: AgentJson, identity: string): Promise<AgentRecord> {
    const dir = this.dir(agent.slug);
    await mkdir(join(dir, "log"), { recursive: true });
    await this.write(join(dir, "agent.json"), `${JSON.stringify(agent, null, 2)}\n`);
    await this.write(
      join(dir, "tasks.json"),
      `${JSON.stringify({ schema: 1, tasks: [] }, null, 2)}\n`,
    );
    await this.write(join(dir, FILE_NAMES.identity), identity);
    await this.write(join(dir, FILE_NAMES.memory), "");
    await this.write(join(dir, FILE_NAMES.state), "");
    await this.appendTo(join(dir, "chat.jsonl"), "");
    const record: AgentRecord = {
      agent,
      tasks: { schema: 1, tasks: [] },
      chat: [],
      keys: new Set(),
      nextNum: 1,
      fileMtimes: await this.fileMtimes(agent.slug),
      notes: emptyNotes(),
      routes: emptyRoutesFile(),
      exchanges: emptyExchanges(),
      artifacts: emptyArtifacts(),
      starred: emptyStarred(),
      routines: emptyRoutines(),
    };
    this.records.set(agent.slug, record);
    await this.saveNotes(agent.slug);
    await this.saveRoutes(agent.slug);
    await this.saveArtifacts(agent.slug);
    await this.saveStarred(agent.slug);
    await this.saveRoutines(agent.slug);
    return record;
  }

  async saveAgent(slug: string): Promise<void> {
    const record = this.require(slug);
    await this.write(
      join(this.dir(slug), "agent.json"),
      `${JSON.stringify(record.agent, null, 2)}\n`,
    );
  }

  async saveTasks(slug: string): Promise<void> {
    const record = this.require(slug);
    await this.write(
      join(this.dir(slug), "tasks.json"),
      `${JSON.stringify(record.tasks, null, 2)}\n`,
    );
    // B-142: tasks.json is the commit point; questions it no longer waits on settle.
    if (this.afterTasksSaved) await this.afterTasksSaved(slug);
  }

  /** Set by the runtime: runs after every tasks.json write (lib/questions.ts sweep). */
  afterTasksSaved: ((slug: string) => Promise<void>) | null = null;

  hasKey(slug: string, key: string): boolean {
    return this.require(slug).keys.has(key);
  }

  /**
   * Appends one chat line; a line whose eventKey exists is skipped (returns null).
   * The chat only grows at the end, in the order appends are called: id, key
   * check, file write and the in-memory line are one step per agent, on a
   * chain of their own (not `run`, which callers already hold).
   */
  append(slug: string, input: NewEntry | (() => NewEntry | null)): Promise<ChatEntry | null> {
    const work = async (): Promise<ChatEntry | null> => {
      const entry = typeof input === "function" ? input() : input;
      if (!entry) return null;
      const record = this.require(slug);
      const path = join(this.dir(slug), "chat.jsonl");
      this.catchUpChat(path, record);
      if (entry.eventKey && record.keys.has(entry.eventKey)) return null;
      const full = {
        ...entry,
        id: chatId(record.nextNum),
        ts: new Date().toISOString(),
      } as ChatEntry;
      await this.appendTo(path, `${JSON.stringify(full)}\n`, "utf8");
      record.nextNum += 1;
      record.chat.push(full);
      if (full.eventKey) record.keys.add(full.eventKey);
      testHooks.afterChatAppend?.(full);
      return full;
    };
    const prev = this.appends.get(slug) ?? Promise.resolve();
    const next = prev.then(work, work);
    this.appends.set(
      slug,
      next.catch(() => undefined),
    );
    return next;
  }

  async patch(
    slug: string,
    target: string,
    set: Record<string, unknown>,
    eventKey?: string,
  ): Promise<void> {
    await this.append(slug, { kind: "patch", target, set, ...(eventKey ? { eventKey } : {}) });
  }

  /**
   * B-115: the materialised chat per agent, kept until its log grows. The log
   * only grows (append is the one writer: entries and patches), so its length
   * says whether the cache is current. Callers get their own array.
   */
  private readonly viewCache = new WeakMap<ChatEntry[], { length: number; out: PublicEntry[] }>();

  view(slug: string): PublicEntry[] {
    const chat = this.require(slug).chat;
    const hit = this.viewCache.get(chat);
    if (hit && hit.length === chat.length) return hit.out.slice();
    const { items } = this.require(slug).exchanges;
    const entries = addressedHistory(materialize(chat), this.require(slug).tasks.tasks, items);
    // AGT-637: what stands between two parts of an answer is what the page draws.
    const out = markAnswers(entries, markCarried(markSuperseded(entries), items));
    this.viewCache.set(chat, { length: chat.length, out });
    return out.slice();
  }

  entry(slug: string, id: string): PublicEntry | undefined {
    return this.view(slug).find((e) => e.id === id);
  }

  task(slug: string, ref: string): Task | undefined {
    return this.require(slug).tasks.tasks.find((t) => t.ref === ref);
  }

  async readFileText(slug: string, file: AgentFile): Promise<string> {
    try {
      return await readFile(join(this.dir(slug), FILE_NAMES[file]), "utf8");
    } catch {
      return "";
    }
  }

  async writeFileText(slug: string, file: AgentFile, content: string): Promise<string> {
    const used = charCount(content);
    if (used > FILE_LIMITS[file]) {
      throw new Error(
        `Too long: ${used.toLocaleString("en")} of ${FILE_LIMITS[file].toLocaleString("en")} characters.`,
      );
    }
    await this.write(join(this.dir(slug), FILE_NAMES[file]), content);
    const record = this.require(slug);
    record.fileMtimes = await this.fileMtimes(slug);
    return sha256(content);
  }

  /** AGT-263: a file kept next to the monthly logs (log/<name>), e.g. a text before a change. */
  async writeLogFile(slug: string, name: string, content: string): Promise<string> {
    if (!/^[a-z0-9][a-z0-9._-]{0,80}$/i.test(name) || name.includes(".."))
      throw new Error("Bad log file name.");
    await mkdir(join(this.dir(slug), "log"), { recursive: true });
    const path = join(this.dir(slug), "log", name);
    await this.write(path, content);
    return path;
  }

  async appendLog(slug: string, line: string): Promise<void> {
    const now = new Date();
    const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    await mkdir(join(this.dir(slug), "log"), { recursive: true });
    await this.appendTo(
      join(this.dir(slug), "log", `${month}.md`),
      `- ${now.toISOString()} ${line}\n`,
      "utf8",
    );
  }

  async readRoutingDefaults(): Promise<Record<
    string,
    { provider?: string; model?: string }
  > | null> {
    return readJson(join(this.root, "routing-defaults.json"));
  }
}

interface Hold {
  /** The run that took the queue has not ended. */
  live: boolean;
  /** Let go for a slow wait (outside) and not taken back yet. */
  out: boolean;
}

/** A first-come-first-served lock; a release hands it straight to the next in line. */
class SlugLock {
  private held = false;
  private readonly waiters: Array<() => void> = [];

  acquire(): Promise<void> {
    if (!this.held) {
      this.held = true;
      return Promise.resolve();
    }
    return new Promise((r) => this.waiters.push(r));
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.held = false;
  }
}
