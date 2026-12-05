import { realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { sha256 } from "./ids.ts";
import { queuedMessage, queueKey } from "./probe-queue.ts";
import {
  chatKey,
  chatsOf,
  GMAIL_KEY,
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
const watermarks = z.record(z.string(), z.string());
const journal = z.object({
  schema: z.literal(1),
  at: z.number(),
  seq: z.number(),
  cursor: watermarks,
  edits: watermarks,
  dropped: watermarks,
  droppedEdits: watermarks,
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
};
export type ReaderSubscription = { source: ProbeSource; state: ReadState };
type InFlight = { promise: Promise<Reader>; at: number };
const readers = new WeakMap<Runtime, Map<string, InFlight>>();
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
    events: [],
  };
}

async function poll(
  rt: Runtime,
  connectionId: string,
  peers: ReaderSubscription[],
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
    peers = peers.filter(({ state }) => !state.gmailConnection || state.gmailConnection.id === id);
    if (!peers.length)
      throw new Error(
        "Gmail account changed. Rebind this source and approve decision maker access.",
      );
  }
  const saved = await rt.store.readProbeReader(id);
  const prior = saved === null ? emptyJournal() : journal.parse(saved);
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
      ...(live ? { live } : {}),
    },
    now,
    io.sql,
    gwsForMailbox(io.gws, mailbox),
  );
  if (rt.disposed || rt.settings.probesStopped) throw new Error("The probe reader stopped.");
  const keys = new Map(prior.events.map((event, index) => [event.k, index]));
  const next = { ...prior, at: read.more ? prior.at : now, events: [...prior.events] };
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
  // Old entries only leave the journal after their per-chat boundary is recorded.
  while (next.events.length > LIMIT || (next.events[0]?.enq ?? now) < now - RETAIN_MS) {
    const item = next.events.shift();
    if (!item) break;
    const mark = item.mark ?? (item.live ? item.id.split("|").at(-1) : undefined);
    if (mark && (!next.dropped[item.key] || after(mark, next.dropped[item.key])))
      next.dropped[item.key] = mark;
    if (item.v) {
      const edit = `${new Date(item.v).toISOString()}|${item.id.split("|").at(-1)}`;
      if (editedAfter(edit, next.droppedEdits[item.key])) next.droppedEdits[item.key] = edit;
    }
  }
  await rt.store.saveProbeReader(id, next);
  return {
    identity: id,
    source,
    snapshot: next,
    read,
    matches: new Map(),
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
      return poll(rt, id, matching.length ? matching : [subscription], now, io);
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
  for (const key of watched) {
    const targetKey = sourceKey(shared.source, key, source);
    if (shared.snapshot.cursor[key] !== undefined) max[targetKey] = shared.snapshot.cursor[key]!;
    if (shared.snapshot.edits[key] !== undefined) editMax[targetKey] = shared.snapshot.edits[key]!;
    if (shared.read.lastOut?.[key] !== undefined) lastOut[targetKey] = shared.read.lastOut[key]!;
    const lost = shared.snapshot.dropped[key];
    const lostEdit = shared.snapshot.droppedEdits[key];
    if (
      (lost && after(lost, state.cursor[targetKey])) ||
      (lostEdit && editedAfter(lostEdit, state.editMark?.[targetKey]))
    ) {
      if (!headOnly && !state.rebaseGap)
        throw new Error(
          "Probe source retention gap. To confirm the new boundary, pause and resume without catch-up.",
        );
      retentionGap = true;
    }
  }
  if (
    source.kind === "gmail" &&
    state.gmailConnection &&
    state.gmailConnection.id !== shared.identity
  )
    throw new Error("Gmail account changed. Rebind this source and approve decision maker access.");
  const gmailConnection = shared.mailbox
    ? { id: shared.identity, mailbox: shared.mailbox }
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
  let fresh = shared.snapshot.events
    .filter(
      (item) =>
        watched.has(item.key) && (!item.own || ("includeOwner" in source && source.includeOwner)),
    )
    .map(({ seq: _, k: _key, enq: _enq, windowAt: _windowAt, ...item }) => ({
      ...item,
      key: sourceKey(shared.source, item.key, source),
    }))
    .filter((item) => {
      if (source.kind === "tg-archive" && source.chats && state.cursor[item.key] === undefined) {
        if (
          !("exclude" in source.chats) ||
          !state.lastReadAt ||
          (item.at ?? 0) <= Date.parse(state.lastReadAt)
        )
          return false;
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
        now - (shared.snapshot.events.find((event) => event.id === item.id)?.enq ?? now) < POLL_MS,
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
    ...(gmailConnection ? { gmailConnection } : {}),
    ...(selection ? { selection } : {}),
    ...(shared.read.snapshot ? { snapshot: shared.read.snapshot } : {}),
    ...(source.kind === "tg-archive" && shared.read.snapshot
      ? { stale: shared.read.snapshot.ageMs > source.staleMinutes * 60_000 }
      : {}),
    ...(shared.read.more || shared.read.receivedMax ? { more: true } : {}),
  };
}
