import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { sha256 } from "./ids.ts";
import { type ProbeMessage, queuedMessage, queueKey } from "./probe-queue.ts";
import {
  chatKey,
  chatsOf,
  GMAIL_KEY,
  type GmailConnection,
  type GwsRunner,
  gmailProfile,
  gmailQuery,
  gwsBinary,
  type ProbeSource,
  type ReadState,
  readSource,
  type SourceIO,
  type SourceRead,
  searchIds,
  telegramSelection,
} from "./probe-sources.ts";
import type { Runtime } from "./runtime.ts";
import { loadTgLive } from "./tgLive.ts";

const RETAIN_MS = 7 * 86400_000;
const LIMIT = 10_000;
const POLL_MS = 120_000;
const PAGE_PROOFS = 500;
const REPLAY_PAGE = 500;
/** Replay pages restored in one source turn. */
const REPLAY_PAGES = 4;
const replayProof = z.object({
  key: z.string(),
  from: z.string(),
  to: z.string(),
  digest: z.string(),
  since: z.number(),
  edit: z.boolean(),
  whatsappReadAt: z.number().optional(),
});
const watermarks = z.record(z.string(), z.string());
const journal = z.object({
  schema: z.literal(1),
  at: z.number(),
  seq: z.number(),
  cursor: watermarks,
  edits: watermarks,
  dropped: watermarks,
  droppedEdits: watermarks,
  origins: watermarks.default({}),
  editOrigins: watermarks.default({}),
  replay: z.array(replayProof).max(PAGE_PROOFS).default([]),
  events: z
    .array(
      queuedMessage.extend({
        seq: z.number(),
        mark: z.string().regex(/^\d+$/).optional(),
        windowAt: z.number().optional(),
      }),
    )
    .max(LIMIT),
});
type Journal = z.infer<typeof journal>;
type Reader = {
  identity: string;
  source: ProbeSource;
  snapshot: Journal;
  read: SourceRead;
  matches: Map<string, Promise<Set<string>>>;
  mailbox?: string;
  recovered: Map<string, ProbeMessage[]>;
  /** Replay pages that could not be restored the last time they were tried. */
  failed: ReadonlySet<string>;
  /** The failed ones the source answered for but no longer has whole, with the rows it still has. */
  broken: ReadonlyMap<string, ProbeMessage[]>;
};
export type ReaderSubscription = { source: ProbeSource; state: ReadState };
type InFlight = { promise: Promise<Reader>; at: number };
const readers = new WeakMap<Runtime, Map<string, InFlight>>();
/** Per journal: when each wanted replay page was last tried and whether it was restored. */
type ReplayTry = { at: number; ok: boolean; left?: ProbeMessage[] };
const replayTries = new WeakMap<Runtime, Map<string, Map<string, ReplayTry>>>();
const recentMailboxes = new WeakMap<Runtime, { connection: string; at: number; mailbox: string }>();

/** Telegram's snapshot link is stable across archive rotations. */
async function connection(source: ProbeSource): Promise<string> {
  if (source.kind === "gmail")
    return JSON.stringify([
      source.kind,
      gwsBinary.path,
      process.env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR ?? "",
    ]);
  if (source.kind === "inbox") return JSON.stringify([source.kind, source.name]);
  const path =
    source.kind === "tg-archive"
      ? join(
          await realpath(dirname(source.path)).catch(() => resolve(dirname(source.path))),
          basename(source.path),
        )
      : await realpath(source.path).catch(() => resolve(source.path));
  return JSON.stringify([source.kind, path]);
}

const watchAliases = new WeakMap<Runtime, Map<string, string>>();

function watchKey(source: ProbeSource): string {
  return JSON.stringify([
    source.kind,
    "path" in source ? source.path : "name" in source ? source.name : "",
  ]);
}

/** A new watcher signal permits one trailing scan even if a scan is in flight. */
export function makeProbeSourceDue(rt: Runtime, source: ProbeSource): void {
  const key = watchAliases.get(rt)?.get(watchKey(source));
  const old = key ? readers.get(rt)?.get(key) : undefined;
  if (old) old.at = Number.NEGATIVE_INFINITY;
}

const after = (a: string, b?: string) => BigInt(a) > BigInt(b ?? "0");
const editedAfter = (a: string, b?: string): boolean => {
  const [stamp, id = "0"] = a.split("|");
  const [old, oldId = "0"] = b?.split("|") ?? [];
  return !old || stamp! > old || (stamp === old && after(id, oldId));
};

function mergeCursor(marks: Record<string, string>, prior: Record<string, string>) {
  for (const [key, mark] of Object.entries(prior))
    if (marks[key] === undefined || after(marks[key]!, mark)) marks[key] = mark;
}

function sourceKey(source: ProbeSource, key: string, target: ProbeSource) {
  if (source.kind === "tg-archive" && target.kind === "tg-archive")
    return chatKey(target, key.slice(`tg:${source.path}:`.length));
  return key;
}

async function explicit(source: ProbeSource, state: ReadState, io: SourceIO) {
  if (source.kind !== "tg-archive" || !source.chats) return { source };
  const selection = await telegramSelection(source, state.agentDir ?? "", io.sql);
  const { chats: _, ...rest } = source;
  return { source: { ...rest, chatIds: selection?.chats ?? [] }, selection };
}

const mailboxId = (connectionId: string, mailbox: string): string =>
  sha256(JSON.stringify([connectionId, mailbox]));

/** The only enrollment path. The identity and history boundary come from one profile response. */
export async function confirmedGmailProfile(
  source: Extract<ProbeSource, { kind: "gmail" }>,
  run: GwsRunner,
): Promise<{ binding: GmailConnection & { confirmed: true }; historyId: string }> {
  const identity = await connection(source);
  const { mailbox, historyId } = await gmailProfile(run);
  if (!/^[^@\s/]+@[^@\s/]+$/.test(mailbox) || identity !== (await connection(source)))
    throw new Error("The Gmail mailbox identity is unavailable.");
  return { binding: { id: mailboxId(identity, mailbox), mailbox, confirmed: true }, historyId };
}

export function gwsForMailbox(run: GwsRunner, mailbox?: string): GwsRunner {
  if (!mailbox) return run;
  return (args, options) => {
    const index = args.indexOf("--params");
    const params = index < 0 ? null : args[index + 1];
    if (!params) throw new Error("Gmail reader requires an account-scoped request.");
    return run(
      [
        ...args.slice(0, index + 1),
        JSON.stringify({ ...JSON.parse(params), userId: mailbox }),
        ...args.slice(index + 2),
      ],
      options,
    );
  };
}

function emptyJournal(): Journal {
  return {
    schema: 1,
    at: 0,
    seq: 0,
    cursor: {},
    edits: {},
    dropped: {},
    droppedEdits: {},
    origins: {},
    editOrigins: {},
    replay: [],
    events: [],
  };
}

type ReplayProof = z.infer<typeof replayProof>;

async function loadJournal(
  rt: Runtime,
  id: string,
): Promise<{ snapshot: Journal; existed: boolean }> {
  const stored = await rt.store.readProbeReader(id);
  if (stored === null) return { snapshot: emptyJournal(), existed: false };
  const parsed = journal.safeParse(stored);
  if (parsed.success) return { snapshot: parsed.data, existed: true };
  await rt.store.quarantineProbeReader(id);
  rt.bb.log.warn(`probe reader ${id}: quarantined invalid state`);
  return { snapshot: emptyJournal(), existed: false };
}

/** Read the retained connection journal without polling or touching a subscription. */
export async function probeHistory(
  rt: Runtime,
  source: ProbeSource,
  mailbox: GmailConnection | undefined,
  edge: { before?: number; after?: number },
) {
  const identity = await connection(source);
  if (source.kind === "gmail" && !mailbox?.confirmed)
    throw new Error("The Gmail mailbox must be confirmed.");
  const key =
    source.kind === "gmail" && mailbox ? mailboxId(identity, mailbox.mailbox) : sha256(identity);
  if (source.kind === "gmail" && key !== mailbox?.id)
    throw new Error("The Gmail connection has changed.");
  const { snapshot } = await loadJournal(rt, key);
  const pageSize = 25;
  const selected = snapshot.events.filter(
    ({ seq }) =>
      (edge.before === undefined || seq < edge.before) &&
      (edge.after === undefined || seq > edge.after),
  );
  const page = edge.after === undefined ? selected.slice(-pageSize) : selected.slice(0, pageSize);
  return {
    events: page.map(({ seq, id, key, v, own, enq, at }) => ({
      seq,
      id,
      chat: key,
      version: v,
      outgoing: own === true,
      receivedAt: enq,
      messageAt: at,
    })),
    oldest: snapshot.events[0]?.seq ?? null,
    newest: snapshot.events.at(-1)?.seq ?? null,
    // The high water mark can be ahead of the oldest retained event after pruning.
    highWater: snapshot.seq,
  };
}

function editPosition(item: ProbeMessage): string | undefined {
  return item.v ? `${new Date(item.v).toISOString()}|${item.id.split("|").at(-1)}` : undefined;
}

function readPosition(item: ProbeMessage): string | undefined {
  return item.mark ?? (item.live ? item.id.split("|").at(-1) : undefined);
}

function later(edit: boolean, value: string, mark?: string): boolean {
  return edit ? editedAfter(value, mark) : after(value, mark);
}

// The page hash lets us distinguish complete replay from a partially pruned archive.
function pageDigest(items: readonly ProbeMessage[], edit: boolean): string {
  const values = items.map((item) =>
    JSON.stringify([
      queueKey(item),
      edit ? editPosition(item) : readPosition(item),
      item.own === true,
    ]),
  );
  return sha256(JSON.stringify(values.sort()));
}

function recordEvictions(
  next: Journal,
  evicted: Journal["events"],
  now: number,
  whatsapp: boolean,
) {
  const groups = new Map<string, Journal["events"]>();
  for (const item of evicted) {
    for (const edit of [false, true]) {
      const position = edit ? editPosition(item) : readPosition(item);
      if (!position) continue;
      const key = JSON.stringify([item.key, edit]);
      const group = groups.get(key) ?? [];
      group.push(item);
      groups.set(key, group);
    }
  }
  for (const [group, items] of groups) {
    const [key, edit] = JSON.parse(group) as [string, boolean];
    const dropped = edit ? next.droppedEdits : next.dropped;
    const origin = edit ? next.editOrigins : next.origins;
    const position = (item: ProbeMessage) => (edit ? editPosition(item) : readPosition(item))!;
    const cutoff = dropped[key];
    const sorted = items
      .filter((item) => later(edit, position(item), cutoff))
      .sort((a, b) =>
        later(edit, position(a), position(b)) ? 1 : later(edit, position(b), position(a)) ? -1 : 0,
      );
    let from = cutoff ?? origin[key];
    for (let offset = 0; offset < sorted.length; ) {
      const whatsappReadAt = whatsapp ? sorted[offset]!.enq : undefined;
      let end = Math.min(offset + REPLAY_PAGE, sorted.length);
      if (whatsappReadAt !== undefined) {
        end = offset + 1;
        while (
          end < Math.min(offset + REPLAY_PAGE, sorted.length) &&
          Math.floor(sorted[end]!.enq / 1000) === Math.floor(whatsappReadAt / 1000)
        )
          end += 1;
      } else {
        while (end < sorted.length && position(sorted[end - 1]!) === position(sorted[end]!))
          end += 1;
      }
      const page = sorted.slice(offset, end);
      const to = position(page.at(-1)!);
      // A legacy journal without a proven origin still exposes the gap to its subscriber.
      if (from !== undefined)
        next.replay.push({
          key,
          edit,
          from,
          to,
          digest: pageDigest(page, edit),
          since: Math.min(now, ...page.map((item) => item.windowAt ?? item.at ?? item.enq)),
          ...(whatsappReadAt === undefined ? {} : { whatsappReadAt }),
        });
      dropped[key] = to;
      from = to;
      offset = end;
    }
  }
  next.replay = next.replay.slice(-PAGE_PROOFS);
}

function replayId(proof: ReplayProof): string {
  return JSON.stringify([proof.key, proof.edit, proof.from, proof.to, proof.digest]);
}

/** One direction (messages or edits) where the journal dropped rows past a subscriber's mark. */
type Missed = { edit: boolean; lost: string; unmarked: boolean; proof?: ReplayProof };
type MissedChat = {
  missed: Missed[];
  /** The chat has no mark and one direction has no proof: it is new if the other's pages give nothing. */
  unsure?: true;
  /** Dropped messages have no proof: they keep their missing mark, the edits go on. */
  holdMessages?: true;
};

/** When a chat without a mark counts as enrolled; undefined when its rows are never delivered. */
function enrolledAt(target: ProbeSource, state: ReadState): string | undefined {
  if (target.kind !== "tg-archive" || !target.chats || !("privateOnly" in target.chats)) return;
  return state.since ?? state.lastReadAt ?? undefined;
}

/**
 * What a subscriber missed in one chat. A chat of a dynamic Telegram list without
 * a mark gets the pages the journal can prove from its very start. Without any such
 * proof it is new to this subscriber and starts at the journal's present edge, so
 * rows dropped before it joined are no loss (AGT-602). With a proof in one direction
 * only, that direction is replayed. Messages without a proof are then held, and an
 * edit mark without a message mark says so to the next pass. Edits without a proof
 * start at the edge: the replayed messages are read as they stand now, so only edits
 * of messages older than those pages are skipped, and the log says so.
 */
function missedIn(
  snapshot: Journal,
  key: string,
  target: ProbeSource,
  targetKey: string,
  state: ReadState,
): MissedChat {
  const missed: Missed[] = [];
  for (const edit of [false, true]) {
    const lost = (edit ? snapshot.droppedEdits : snapshot.dropped)[key];
    if (!lost) continue;
    const mark = edit ? state.editMark?.[targetKey] : state.cursor[targetKey];
    const from = mark ?? (edit ? new Date(0).toISOString() : "0");
    if (!later(edit, lost, from)) continue;
    const proof = snapshot.replay.find(
      (entry) =>
        entry.key === key &&
        entry.edit === edit &&
        !later(edit, entry.from, from) &&
        later(edit, entry.to, from),
    );
    missed.push({ edit, lost, unmarked: mark === undefined, ...(proof ? { proof } : {}) });
  }
  const unproven = missed.filter(({ unmarked, proof }) => unmarked && !proof);
  if (target.kind !== "tg-archive" || !target.chats || !unproven.length) return { missed };
  const marked = missed.filter(({ unmarked }) => !unmarked);
  const enrolled = enrolledAt(target, state);
  const messages = unproven.some(({ edit }) => !edit);
  if (enrolled && messages && state.editMark?.[targetKey] !== undefined)
    return { missed: marked, holdMessages: true };
  const provable = missed.find(({ unmarked, proof }) => unmarked && proof);
  // Edits from before the enrollment are never delivered, so they decide nothing.
  if (
    !enrolled ||
    !provable ||
    (provable.edit && Date.parse(provable.lost.split("|")[0]!) <= Date.parse(enrolled))
  )
    return { missed: marked };
  const { edit, lost } = provable;
  const chain: ReplayProof[] = [];
  for (let page = provable.proof; page && chain.length < REPLAY_PAGES; ) {
    const { to } = page;
    chain.push(page);
    page = snapshot.replay.find(
      (entry) =>
        entry.key === key && entry.edit === edit && entry.from === to && later(edit, entry.to, to),
    );
  }
  return {
    missed: chain.map((proof, index) => ({
      ...provable,
      proof,
      lost: index < chain.length - 1 ? proof.to : lost,
    })),
    unsure: true,
    ...(messages ? { holdMessages: true as const } : {}),
  };
}

function sliceSource(source: ProbeSource, key: string): ProbeSource {
  if (source.kind === "wa-db") return { ...source, jids: [key.slice("wa:".length)] };
  if (source.kind === "tg-archive")
    return { ...source, chatIds: [key.slice(`tg:${source.path}:`.length)] };
  return source;
}

/**
 * The page's rows when its digest matches. Otherwise `left`: the rows the source still
 * has there, and for edits every later one too, because a new edit or a reaction moves
 * a row out of its page. No `left` when the read was cut and cannot tell.
 */
async function recoverPage(
  source: ProbeSource,
  proof: ReplayProof,
  snapshot: Journal,
  now: number,
  io: SourceIO,
): Promise<{ items?: ProbeMessage[]; left?: ProbeMessage[] }> {
  const cursor = { [proof.key]: proof.edit ? (snapshot.cursor[proof.key] ?? "0") : proof.from };
  const read = await readSource(
    sliceSource(source, proof.key),
    {
      cursor,
      seen: new Set(),
      coveredUntil: null,
      editMark: proof.edit ? { [proof.key]: proof.from } : {},
      since: new Date(proof.since).toISOString(),
      ...(source.kind === "wa-db" && !proof.edit
        ? {
            replayThrough: proof.to,
            ...(proof.whatsappReadAt === undefined
              ? {}
              : { replayObservedAt: proof.whatsappReadAt }),
          }
        : {}),
    },
    now,
    io.sql,
    io.gws,
  );
  const position = (item: ProbeMessage) => (proof.edit ? editPosition(item) : readPosition(item));
  const rows = read.fresh.filter((item) => {
    const value = position(item);
    return item.key === proof.key && !!value && later(proof.edit, value, proof.from);
  });
  const items = rows.filter((item) => !later(proof.edit, position(item)!, proof.to));
  if (pageDigest(items, proof.edit) === proof.digest) return { items };
  if (!proof.edit) return { left: items };
  return rows.length < REPLAY_PAGE ? { left: rows } : {};
}

async function poll(
  rt: Runtime,
  connectionId: string,
  peers: ReaderSubscription[],
  caller: ReaderSubscription,
  now: number,
  io: SourceIO,
): Promise<Reader> {
  const first = peers[0];
  if (!first) throw new Error("Missing probe reader subscription");
  const original = first.source;
  let identity = connectionId;
  let mailbox: string | undefined;
  if (original.kind === "gmail") {
    const previous = recentMailboxes.get(rt);
    mailbox =
      previous?.connection === connectionId && now - previous.at < POLL_MS
        ? previous.mailbox
        : (await gmailProfile(io.gws)).mailbox;
    if (!mailbox) throw new Error("The Gmail mailbox identity is unavailable.");
    recentMailboxes.set(rt, { connection: connectionId, at: now, mailbox });
    identity = JSON.stringify([connectionId, mailbox]);
  }
  const id = sha256(identity);
  if (mailbox) {
    peers = peers.filter(
      ({ state }) => state.gmailConnection?.confirmed === true && state.gmailConnection.id === id,
    );
    if (!peers.length)
      throw new Error(
        "Gmail account changed. Rebind this source and approve decision maker access.",
      );
  }
  const { snapshot: prior, existed } = await loadJournal(rt, id);
  const marks: Record<string, string> = {};
  const edits: Record<string, string> = {};
  const lists = await Promise.all(
    peers.map(async ({ source, state }) => ({
      ...(await explicit(source, state, io)),
      original: source,
      state,
    })),
  );
  const chats = new Set(lists.flatMap(({ source }) => chatsOf(source)));
  let source: ProbeSource = original;
  const canonicalPath = (JSON.parse(connectionId) as [string, string])[1];
  if (original.kind === "wa-db")
    source = { ...original, path: canonicalPath, jids: [...chats], includeOwner: true };
  else if (original.kind === "tg-archive") {
    const { chats: _, ...plain } = original;
    source = { ...plain, path: canonicalPath, chatIds: [...chats], includeOwner: true };
  } else if (original.kind === "gmail") source = { ...original, from: [], terms: [] };
  for (const list of lists) {
    for (const chat of chatsOf(list.source)) {
      const key = chatKey(source, chat);
      const oldKey = chatKey(list.original, chat);
      const headOnly =
        list.original.kind === "gmail" ||
        (list.original.kind === "tg-archive" && list.original.chats);
      const mark = list.state.cursor[oldKey] ?? (headOnly ? undefined : "0");
      if (mark !== undefined) mergeCursor(marks, { [key]: mark });
      const edit = list.state.editMark?.[oldKey];
      if (edit && (!edits[key] || editedAfter(edits[key]!, edit))) edits[key] = edit;
    }
  }
  const cursor = { ...marks, ...prior.cursor };
  const editMark = { ...edits, ...prior.edits };
  const dynamicChats = peers.filter(({ source }) => source.kind === "tg-archive" && source.chats);
  const newChatSince = dynamicChats
    .map(({ source, state }) =>
      source.kind === "tg-archive" && source.chats && "privateOnly" in source.chats
        ? state.since
        : undefined,
    )
    .filter((value): value is string => !!value)
    .sort()[0];
  const since = prior.at
    ? new Date(prior.at).toISOString()
    : peers
        .map(({ state }) => state.since)
        .filter((value): value is string => !!value)
        .sort()[0];
  const windowAt = since ? Date.parse(since) : now;
  const live =
    source.kind === "tg-archive"
      ? (await loadTgLive(source.path).catch(() => [])).filter((row) => row.out !== undefined)
      : undefined;
  const read = await readSource(
    source,
    {
      cursor,
      seen: new Set(),
      coveredUntil: null,
      editMark,
      since,
      ...(dynamicChats.length ? { newChatSince: newChatSince ?? new Date(now).toISOString() } : {}),
      ...(live ? { live } : {}),
    },
    now,
    io.sql,
    gwsForMailbox(io.gws, mailbox),
  );
  if (rt.disposed || rt.settings.probesStopped) throw new Error("The probe reader stopped.");
  const keys = new Map(prior.events.map((event, index) => [event.k, index]));
  const next = {
    ...prior,
    at: read.more ? prior.at : now,
    events: [...prior.events],
    replay: [...prior.replay],
    dropped: { ...prior.dropped },
    droppedEdits: { ...prior.droppedEdits },
    origins: { ...prior.origins },
    editOrigins: { ...prior.editOrigins },
  };
  if (!existed || Object.keys(prior.cursor).length) {
    for (const chat of chatsOf(source)) {
      const key = chatKey(source, chat);
      if (!existed || prior.cursor[key] === undefined)
        next.origins[key] ??= cursor[key] ?? read.max[key] ?? "0";
      if (!existed || prior.edits[key] === undefined)
        if (editMark[key] ?? read.editMax?.[key])
          next.editOrigins[key] ??= (editMark[key] ?? read.editMax?.[key])!;
    }
  }
  const sessionMax = read.receivedMax ?? read.max;
  next.cursor = { ...cursor, ...sessionMax };
  next.edits = { ...editMark, ...read.editMax };
  for (const item of read.fresh) {
    const k = queueKey(item);
    const index = keys.get(k);
    if (index !== undefined) {
      const previous = next.events[index];
      if (previous?.live && !item.live)
        next.events[index] = { ...previous, ...item, live: undefined };
      continue;
    }
    keys.set(k, next.events.length);
    next.events.push({
      ...item,
      v: item.v ?? 0,
      k,
      seq: ++next.seq,
      enq: now,
      ...(mailbox ? { windowAt } : {}),
    });
  }
  // Persist the proof and boundary atomically with removing the references.
  const evicted: Journal["events"] = [];
  while (next.events.length > LIMIT || (next.events[0]?.enq ?? now) < now - RETAIN_MS) {
    const item = next.events.shift();
    if (!item) break;
    evicted.push(item);
    // A single Gmail historyId can contain multiple messages. Never split that boundary.
    if (source.kind === "gmail" && item.mark)
      while (next.events[0]?.mark === item.mark) evicted.push(next.events.shift()!);
  }
  recordEvictions(next, evicted, now, source.kind === "wa-db");
  await rt.store.saveProbeReader(id, next);
  const recovered = new Map<string, ProbeMessage[]>();
  // The account reader alone replays a bounded number of pages, after committing its head.
  // One entry per subscriber and chat: its message and edit pages are useful only together.
  const old = replayTries.get(rt)?.get(id);
  const tries: NonNullable<typeof old> = new Map();
  const wanted: Array<{ mine: boolean; at: number; pages: Array<[string, ReplayProof]> }> = [];
  for (const { source: subscribed, original, state } of lists) {
    if (state.rebaseGap) continue;
    for (const chat of chatsOf(subscribed)) {
      const key = chatKey(source, chat);
      const { missed } = missedIn(next, key, original, sourceKey(source, key, original), state);
      const pages = missed.flatMap(
        ({ proof }): Array<[string, ReplayProof]> => (proof ? [[replayId(proof), proof]] : []),
      );
      if (!pages.length || pages.length < missed.length) continue;
      for (const [page] of pages) {
        const tried = old?.get(page);
        if (tried) tries.set(page, tried);
      }
      const at = Math.max(
        ...pages.map(([page]) => {
          const tried = old?.get(page);
          return tried && !tried.ok ? tried.at : 0;
        }),
      );
      wanted.push({ mine: original === caller.source, at, pages });
    }
  }
  // Pages that have not failed come first, then the ones that failed longest ago, so
  // pages that cannot be restored block nobody's; the caller goes first among equals.
  wanted.sort((a, b) => a.at - b.at || Number(b.mine) - Number(a.mine));
  const turn = new Map<string, ReplayProof>();
  for (const { pages } of wanted) {
    const added = pages.filter(([page]) => !turn.has(page));
    if (turn.size + added.length > REPLAY_PAGES) continue;
    for (const [page, proof] of added) turn.set(page, proof);
  }
  const scopedIO = { ...io, gws: gwsForMailbox(io.gws, mailbox) };
  for (const [page, proof] of turn) {
    if (rt.disposed || rt.settings.probesStopped) break;
    // Neither items nor left: the source did not answer.
    const { items, left } = await recoverPage(source, proof, next, now, scopedIO).catch(
      (): Awaited<ReturnType<typeof recoverPage>> => ({}),
    );
    if (items) recovered.set(page, items);
    tries.set(page, { at: now, ok: !!items, ...(left ? { left } : {}) });
  }
  const perJournal = replayTries.get(rt) ?? new Map<string, typeof tries>();
  replayTries.set(rt, perJournal.set(id, tries));
  return {
    identity: id,
    source,
    snapshot: next,
    read,
    matches: new Map(),
    recovered,
    failed: new Set([...tries].flatMap(([page, { ok }]) => (ok ? [] : [page]))),
    broken: new Map([...tries].flatMap(([page, { left }]) => (left ? [[page, left]] : []))),
    ...(mailbox ? { mailbox } : {}),
  };
}

/** One source read feeds all subscriptions. Per-routine filters and cursors stay local. */
export async function readSharedSource(
  rt: Runtime,
  subscription: ReaderSubscription,
  subscriptions: ReaderSubscription[],
  now: number,
  io: SourceIO,
  headOnly = false,
): Promise<SourceRead> {
  if (subscription.source.kind === "gmail" && !subscription.state.gmailConnection?.confirmed)
    throw new Error(
      "Gmail mailbox is unconfirmed. Save the probe for the connected mailbox and obtain a new grant.",
    );
  const id = await connection(subscription.source);
  let aliases = watchAliases.get(rt);
  if (!aliases) {
    aliases = new Map();
    watchAliases.set(rt, aliases);
  }
  aliases.set(watchKey(subscription.source), id);
  let registry = readers.get(rt);
  if (!registry) {
    registry = new Map();
    readers.set(rt, registry);
  }
  if (rt.disposed || rt.settings.probesStopped) throw new Error("The probe reader stopped.");
  let flight = registry.get(id);
  const span = subscription.source.kind === "gmail" ? POLL_MS : 1000;
  if (!flight || now >= flight.at + span) {
    const previous = flight;
    const promise = (async () => {
      if (previous) await previous.promise.catch(() => {});
      const peers = await Promise.all(
        subscriptions.map(async (sub) => ((await connection(sub.source)) === id ? sub : null)),
      );
      const matching = peers.filter((peer) => peer !== null);
      return poll(rt, id, matching.length ? matching : [subscription], subscription, now, io);
    })();
    flight = { promise, at: now };
    registry.set(id, flight);
    promise.catch(() => {
      if (registry?.get(id)?.promise === promise) registry.delete(id);
    });
  }
  const shared = await flight.promise;
  const source = subscription.source;
  const state = subscription.state;
  const { source: explicitSource, selection } = await explicit(source, state, io);
  const watched = new Set(chatsOf(explicitSource).map((chat) => chatKey(shared.source, chat)));
  const max: Record<string, string> = {};
  const editMax: Record<string, string> = {};
  const lastOut: Record<string, number> = {};
  let retentionGap = false;
  let recoveryPending = false;
  /** Chats that wait for a replay page; `lost` of them cannot be restored now. */
  const held = new Set<string>();
  /** Chats that deliver edits only: their dropped messages have no proof. */
  const heldMessages = new Set<string>();
  let lost = 0;
  let joined = 0;
  let editsAtEdge = 0;
  const replayed: ProbeMessage[] = [];
  const replayAges = new Map<string, number>();
  const bounds = new Map<string, { cursor?: string; edit?: string }>();
  for (const key of watched) {
    const targetKey = sourceKey(shared.source, key, source);
    if (shared.read.lastOut?.[key] !== undefined) lastOut[targetKey] = shared.read.lastOut[key]!;
    let { missed, unsure, holdMessages } = missedIn(shared.snapshot, key, source, targetKey, state);
    const pages: Array<Missed & { proof: ReplayProof; items: ProbeMessage[] }> = [];
    if (headOnly || state.rebaseGap) retentionGap ||= missed.length > 0 || !!holdMessages;
    else {
      const enrolled = Date.parse(enrolledAt(source, state) ?? "");
      const due = (item: ProbeMessage): boolean =>
        (!item.own || ("includeOwner" in source && source.includeOwner === true)) &&
        (item.at ?? 0) > enrolled;
      // Rows this read delivers anyway: a broken page need not account for them.
      const known = new Set(
        unsure
          ? [
              ...shared.snapshot.events.filter((item) => item.key === key),
              ...missed.flatMap(
                ({ proof }) => (proof && shared.recovered.get(replayId(proof))) ?? [],
              ),
            ].map(queueKey)
          : [],
      );
      // A page that is no longer whole counts as empty only when the source answered
      // and has no row left that this subscriber would still have to get (R31).
      const restored = (proof?: ReplayProof): ProbeMessage[] | undefined => {
        if (!proof) return;
        const page = replayId(proof);
        const whole = shared.recovered.get(page);
        if (whole || !unsure) return whole;
        const left = shared.broken.get(page);
        return left && !left.some((item) => due(item) && !known.has(queueKey(item)))
          ? []
          : undefined;
      };
      // A chat without a mark is new to this subscriber when its provable pages are
      // empty or hold nothing it would get.
      const nothing = ({ edit, lost, proof }: Missed): boolean => {
        const items = restored(proof);
        return !!proof && !!items && !later(edit, lost, proof.to) && !items.some(due);
      };
      if (unsure && missed.every(nothing)) {
        missed = [];
        holdMessages = undefined;
      }
      if (unsure && missed.length && !holdMessages) editsAtEdge += 1;
      if (
        state.cursor[targetKey] === undefined &&
        !missed.length &&
        !holdMessages &&
        shared.snapshot.dropped[key]
      )
        joined += 1;
      for (const miss of missed) {
        const items = restored(miss.proof);
        if (miss.proof && items) pages.push({ ...miss, proof: miss.proof, items });
      }
      // The chat keeps its marks and delivers nothing, so nothing in it is skipped;
      // the other chats of the source go on.
      if (pages.length < missed.length) {
        held.add(key);
        if (missed.some(({ proof }) => !proof || shared.failed.has(replayId(proof)))) lost += 1;
        else recoveryPending = true;
        continue;
      }
      if (holdMessages) {
        heldMessages.add(key);
        lost += 1;
      }
    }
    if (shared.snapshot.cursor[key] !== undefined && !heldMessages.has(key))
      max[targetKey] = shared.snapshot.cursor[key]!;
    if (shared.snapshot.edits[key] !== undefined) editMax[targetKey] = shared.snapshot.edits[key]!;
    for (const { edit, lost: dropped, proof, items } of pages) {
      replayed.push(...items);
      for (const item of items) replayAges.set(item.id, proof.since);
      if (later(edit, dropped, proof.to)) {
        recoveryPending = true;
        const position = bounds.get(key) ?? {};
        if (edit) {
          editMax[targetKey] = proof.to;
          position.edit = proof.to;
        } else {
          max[targetKey] = proof.to;
          position.cursor = proof.to;
        }
        bounds.set(key, position);
      }
    }
  }
  if (joined)
    rt.bb.log.info(`probe reader: ${joined} chat(s) new to a list start at the journal's edge`);
  if (editsAtEdge)
    rt.bb.log.info(
      `probe reader: messages of ${editsAtEdge} chat(s) new to a list are replayed, edits of older messages start at the journal's edge`,
    );
  if (lost && lost === watched.size && !heldMessages.size)
    throw new Error(
      "Probe source retention gap: messages left the reader's journal unread and could not be restored. The cursor is kept.",
    );
  if (
    source.kind === "gmail" &&
    state.gmailConnection &&
    state.gmailConnection.id !== shared.identity
  )
    throw new Error("Gmail account changed. Rebind this source and approve decision maker access.");
  const gmailConnection = shared.mailbox
    ? { id: shared.identity, mailbox: shared.mailbox, confirmed: true as const }
    : undefined;
  if (headOnly)
    return {
      max,
      editMax,
      lastOut,
      fresh: [],
      covered: {},
      ...(gmailConnection ? { gmailConnection } : {}),
      ...(selection ? { selection } : {}),
    };
  let recheckedGmail: string[] | undefined;
  const stored = shared.snapshot.events.filter((item) => {
    const limit = bounds.get(item.key);
    if (!limit) return true;
    const edit = editPosition(item);
    const mark = readPosition(item);
    return (
      (!limit.edit || !edit || !later(true, edit, limit.edit)) &&
      (!limit.cursor || (!!mark && !later(false, mark, limit.cursor)))
    );
  });
  const distinct = new Map<string, ProbeMessage>();
  const references = stored.map(
    ({ seq: _, k: _key, enq: _enq, windowAt: _windowAt, ...item }) => item,
  );
  for (const item of [...replayed, ...references]) distinct.set(queueKey(item), item);
  let fresh = [...distinct.values()]
    .filter(
      (item) =>
        watched.has(item.key) &&
        !held.has(item.key) &&
        (!!item.v || !heldMessages.has(item.key)) &&
        (!item.own || ("includeOwner" in source && source.includeOwner)),
    )
    .map((item) => ({
      ...item,
      key: sourceKey(shared.source, item.key, source),
    }))
    .filter((item) => {
      if (source.kind === "tg-archive" && source.chats && state.cursor[item.key] === undefined) {
        const enrolled = enrolledAt(source, state);
        if (!enrolled || (item.at ?? 0) <= Date.parse(enrolled)) return false;
      }
      if (item.v) {
        const edit = `${new Date(item.v).toISOString()}|${item.id.split("|").at(-1)}`;
        return editedAfter(edit, state.editMark?.[item.key]);
      }
      if (item.live)
        return (
          !state.liveAhead?.has(queueKey(item)) &&
          after(item.id.split("|").at(-1)!, state.cursor[item.key])
        );
      return (
        item.mark !== undefined &&
        after(item.mark, state.cursor[item.key]) &&
        !state.seen.has(item.id)
      );
    });
  const recheck = state.recheckGmail;
  if (source.kind === "gmail" && recheck && !source.from.length && !source.terms.length)
    recheckedGmail = recheck.map((item) => item.id);
  if (
    source.kind === "gmail" &&
    (fresh.length || recheck?.length) &&
    (source.from.length || source.terms.length)
  ) {
    const window =
      Math.max(
        0,
        Math.min(
          now,
          ...shared.snapshot.events.map((item) => item.windowAt ?? item.enq),
          ...replayAges.values(),
          ...(recheck?.map((item) => item.enq) ?? []),
        ) - 600_000,
      ) / 1000;
    const atoms = [
      ...source.from.map((from) => ({ ...source, from: [from], terms: [] })),
      ...source.terms.map((term) => ({ ...source, from: [], terms: [term] })),
    ];
    const matched = new Set<string>();
    for (const atom of atoms) {
      const query = gmailQuery(atom, window);
      let flight = shared.matches.get(query);
      if (!flight) {
        flight = searchIds(gwsForMailbox(io.gws, shared.mailbox), query, true).then(
          (ids) => new Set(ids),
        );
        shared.matches.set(query, flight);
        flight.catch(() => shared.matches.delete(query));
      }
      for (const item of await flight) matched.add(`gmail|${item}`);
    }
    const waiting = fresh.some(
      (item) =>
        !matched.has(item.id) &&
        now -
          (shared.snapshot.events.find((event) => event.id === item.id)?.enq ??
            replayAges.get(item.id) ??
            now) <
          POLL_MS,
    );
    fresh = fresh.filter((item) => matched.has(item.id));
    if (recheck && !waiting)
      recheckedGmail = recheck.filter((item) => matched.has(item.id)).map((item) => item.id);
    if (waiting) {
      delete max[GMAIL_KEY];
      for (const item of fresh) delete item.mark;
      return {
        max,
        editMax,
        lastOut,
        fresh,
        covered: {},
        more: true,
        ...(gmailConnection ? { gmailConnection } : {}),
        ...(retentionGap ? { retentionGap: true as const } : {}),
      };
    }
  }
  return {
    max,
    fresh,
    editMax,
    ...(retentionGap ? { retentionGap: true as const } : {}),
    ...(recheckedGmail ? { recheckedGmail } : {}),
    lastOut,
    covered: {},
    ...(lost ? { held: lost } : {}),
    ...(gmailConnection ? { gmailConnection } : {}),
    ...(selection ? { selection } : {}),
    ...(shared.read.snapshot ? { snapshot: shared.read.snapshot } : {}),
    ...(source.kind === "tg-archive" && shared.read.snapshot
      ? { stale: shared.read.snapshot.ageMs > source.staleMinutes * 60_000 }
      : {}),
    ...(recoveryPending || shared.read.more || shared.read.receivedMax ? { more: true } : {}),
  };
}
