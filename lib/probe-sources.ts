import { GmailProbeError, type GwsRunner, gmailBody, gmailGateway } from "./gmail-gateway.ts";
// Typed probe sources: read-only checks of local message stores, no model.
// Every query is built here from validated fields (ids, numbers); nothing an
// agent writes reaches SQL. A probe reads ids, row numbers and dates, never text;
// the exception is the text readers for the classifier (AGT-353/354), and nothing
// of it is stored. The `inbox` slot (lib/inbox.ts) holds what an outside script pushed.
//
// SQLite is read through the system `sqlite3` binary in read-only mode with a
// 2 s limit: the plugin process opens no foreign database itself, and a slow
// query is killed instead of stalling the clock.

import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { z } from "zod";
import { INBOX_BATCH, INBOX_BATCH_CHARS, INBOX_NAME, INBOX_TEXT_MAX, readInbox } from "./inbox.ts";
import type { ProbeMessage } from "./probe-queue.ts";
import { tgText } from "./tgLive.ts";

/** A WhatsApp MCP message store (messages.db), watched chats by JID. */
export interface WaSource {
  kind: "wa-db";
  path: string;
  jids: string[];
  /** AGT-354: the user's own messages join the batch, as for Telegram (AGT-353 item 8). */
  includeOwner?: true;
}

const listPath = z
  .string()
  .max(120)
  .regex(/^lists\/[A-Za-z0-9][A-Za-z0-9._-]*\.txt$/);
export const tgChatSelectionZ = z.union([
  z.strictObject({ list: listPath }),
  z.strictObject({ exclude: listPath.optional(), privateOnly: z.literal(true) }),
]);
export type TgChatSelection = z.infer<typeof tgChatSelectionZ>;

/** A Telegram archive (…/imported/latest.db), watched chats by chat id. */
export interface TgSource {
  kind: "tg-archive";
  path: string;
  chatIds: string[];
  chats?: TgChatSelection;
  /** A snapshot older than this is stale (default 30). */
  staleMinutes: number;
  /**
   * AGT-353 item 8: the user's own messages join the batch (marked as theirs).
   * They never hold the batch back as «the user is in the chat»; settle still applies.
   */
  includeOwner?: true;
}

/**
 * Gmail through the gws CLI (the account gws is logged in to), read-only.
 * Watched senders (bare addresses or @domains) and terms; both empty = any
 * incoming mail. The probe reads message ids only, never a header or a body.
 */
export interface GmailSource {
  kind: "gmail";
  from: string[];
  terms: string[];
}

/**
 * AGT-354: items an outside script pushed (`bb agents source push <name>`),
 * kept under the agents root; the cursor is the item's sequence number.
 */
export interface InboxSource {
  kind: "inbox";
  name: string;
}

export type ProbeSource = WaSource | TgSource | GmailSource | InboxSource;

/** Where inbox files live (the agents root); set by the clock and the store. */
export const inboxRoot = { path: "" };

export const MAX_SOURCES = 3;
export const MAX_CHATS = 20;
/** Fresh rows read per check; more only means "more than this". */
const MAX_ROWS = 500;
export const QUERY_TIMEOUT_MS = 2000;
/** WhatsApp back-fill: a row dated older than this never wakes a run. */
export const WA_RECENT_MS = 24 * 60 * 60 * 1000;

const JID = /^[0-9A-Za-z._-]{1,64}@(s\.whatsapp\.net|g\.us|lid|broadcast|newsletter)$/;
export const CHAT_ID = /^-?\d{1,20}$/;
const MARK = /^\d{1,20}$/;
const ADDRESS = /^([A-Za-z0-9._%+-]{1,64}@)?[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
const DOMAIN = /^@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
const TERM = /^[\p{L}\p{N}][\p{L}\p{N} ]{0,39}$/u;
export const MAX_SENDERS = 20;
export const MAX_TERMS = 10;
/** The one "chat" of a Gmail source: the mailbox gws is logged in to. */
export const GMAIL_KEY = "gmail:me";

export const sourceName = (s: ProbeSource) =>
  s.kind === "wa-db"
    ? "WhatsApp"
    : s.kind === "tg-archive"
      ? "Telegram"
      : s.kind === "inbox"
        ? "Inbox"
        : "Gmail";

/** The watched chats of a source (Gmail: the one mailbox). */
export function chatsOf(s: ProbeSource): string[] {
  return s.kind === "wa-db"
    ? s.jids
    : s.kind === "tg-archive"
      ? s.chatIds
      : s.kind === "inbox"
        ? [s.name]
        : ["me"];
}

/** The cursor key of one watched chat. */
export function chatKey(s: ProbeSource, chat: string): string {
  return s.kind === "wa-db"
    ? `wa:${chat}`
    : s.kind === "tg-archive"
      ? `tg:${s.path}:${chat}`
      : s.kind === "inbox"
        ? `inbox:${s.name}`
        : GMAIL_KEY;
}

export function expandTilde(p: string): string {
  const t = p.trim();
  if (t === "~") return homedir();
  return t.startsWith("~/") ? resolve(homedir(), t.slice(2)) : resolve(t);
}

/** `*` in a pattern stands for any part of one folder name. */
function patternRe(pattern: string): RegExp {
  const esc = expandTilde(pattern)
    .split("*")
    .map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]*");
  return new RegExp(`^${esc}$`);
}

export interface SourceSettings {
  whatsappMessagesDb: string;
  telegramArchives: string;
}

/**
 * A source as the agent gave it → the stored shape, or a refusal. Only the
 * files the settings name: a wa-db reads only `messages.db` at the configured
 * path (never the key store next to it), a tg-archive only an
 * `…/imported/latest.db` that matches a configured archive.
 */
export function checkSource(
  raw: {
    kind: string;
    path?: string | undefined;
    jids?: string[] | undefined;
    chatIds?: Array<string | number> | undefined;
    chats?: TgChatSelection | undefined;
    staleMinutes?: number | undefined;
    from?: string[] | undefined;
    terms?: string[] | undefined;
    includeOwner?: boolean | undefined;
    name?: string | undefined;
  },
  settings: SourceSettings,
): ProbeSource | string {
  if (raw.kind === "inbox") {
    const name = String(raw.name ?? "").trim();
    if (!INBOX_NAME.test(name))
      return "An inbox source needs a name: a-z, 0-9 and -, at most 40 (the name a script pushes to).";
    return { kind: "inbox", name };
  }
  if (raw.kind === "gmail") {
    const from = [
      ...new Set((raw.from ?? []).map((f) => String(f).trim().toLowerCase()).filter(Boolean)),
    ];
    if (from.length > MAX_SENDERS) return `A Gmail probe watches at most ${MAX_SENDERS} senders.`;
    const badFrom = from.find((f) => !(ADDRESS.test(f) || DOMAIN.test(f)));
    if (badFrom !== undefined) return `"${badFrom}" is not a mail address or an @domain.`;
    const terms = [
      ...new Set(
        (raw.terms ?? []).map((t) => String(t).trim().replace(/\s+/g, " ")).filter(Boolean),
      ),
    ];
    if (terms.length > MAX_TERMS) return `A Gmail probe watches at most ${MAX_TERMS} terms.`;
    const badTerm = terms.find((t) => !TERM.test(t));
    if (badTerm !== undefined)
      return `"${badTerm}" is not a term: letters, digits and spaces, at most 40.`;
    return { kind: "gmail", from, terms };
  }
  if (raw.kind === "wa-db") {
    if (!settings.whatsappMessagesDb.trim())
      return "WhatsApp probes are off: the setting whatsappMessagesDb names no messages.db. Ask the user to set it.";
    const want = expandTilde(settings.whatsappMessagesDb);
    const path = raw.path ? expandTilde(raw.path) : want;
    if (path !== want || basename(path) !== "messages.db")
      return `A WhatsApp probe reads only ${settings.whatsappMessagesDb} (the setting whatsappMessagesDb).`;
    const jids = [...new Set((raw.jids ?? []).map((j) => String(j).trim()))];
    if (!jids.length)
      return "A WhatsApp probe needs at least one chat JID (…@s.whatsapp.net or …@g.us).";
    if (jids.length > MAX_CHATS) return `A source watches at most ${MAX_CHATS} chats.`;
    const bad = jids.find((j) => !JID.test(j));
    if (bad !== undefined)
      return `"${bad}" is not a WhatsApp JID (…@s.whatsapp.net, …@g.us or …@lid).`;
    return {
      kind: "wa-db",
      path,
      jids,
      ...(raw.includeOwner === true ? { includeOwner: true as const } : {}),
    };
  }
  if (raw.kind === "tg-archive") {
    if (!settings.telegramArchives.trim())
      return "Telegram probes are off: the setting telegramArchives names no archive. Ask the user to set it.";
    if (!raw.path) return "A Telegram probe needs the archive path (…/imported/latest.db).";
    const path = expandTilde(raw.path);
    const allowed = settings.telegramArchives
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    if (!path.endsWith("/imported/latest.db") || !allowed.some((p) => patternRe(p).test(path)))
      return `A Telegram probe reads only the archives in the setting telegramArchives (${allowed.join(", ") || "none"}).`;
    const chatIds = [...new Set((raw.chatIds ?? []).map((c) => String(c).trim()))];
    const selection = raw.chats === undefined ? null : tgChatSelectionZ.safeParse(raw.chats);
    if (selection && !selection.success)
      return "Telegram chat lists must be in lists/<name>.txt in this agent's folder.";
    if (selection && chatIds.length) return "Use chatIds or chats for a Telegram source.";
    if (!selection && !chatIds.length) return "A Telegram probe needs at least one chat id.";
    if (chatIds.length > MAX_CHATS) return `A source watches at most ${MAX_CHATS} chats.`;
    const bad = chatIds.find((c) => !CHAT_ID.test(c));
    if (bad !== undefined) return `"${bad}" is not a Telegram chat id (digits, may start with -).`;
    const stale = Math.round(raw.staleMinutes ?? 30);
    if (!(stale >= 10 && stale <= 24 * 60)) return "staleMinutes is between 10 and 1440.";
    return {
      kind: "tg-archive",
      path,
      chatIds,
      ...(selection?.success ? { chats: selection.data } : {}),
      staleMinutes: stale,
      ...(raw.includeOwner === true ? { includeOwner: true as const } : {}),
    };
  }
  return `Unknown probe source "${raw.kind}": wa-db, tg-archive, gmail or inbox.`;
}

// ----- sqlite --------------------------------------------------------------

const SQLITE = existsSync("/usr/bin/sqlite3") ? "/usr/bin/sqlite3" : "sqlite3";

export type SqlRunner = (path: string, sql: string) => Promise<Array<Record<string, unknown>>>;

/** One read-only query; rejects on error or after QUERY_TIMEOUT_MS. */
export const sqliteJson: SqlRunner = (path, sql) =>
  new Promise((ok, fail) => {
    execFile(
      SQLITE,
      ["-readonly", "-json", "-cmd", ".timeout 1000", path, sql],
      { timeout: QUERY_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const why = (err as { killed?: boolean }).killed
            ? `timed out after ${QUERY_TIMEOUT_MS / 1000} s`
            : String(stderr || err.message)
                .trim()
                .split("\n")[0];
          fail(new Error(why?.slice(0, 200) || "sqlite3 failed"));
          return;
        }
        const text = stdout.trim();
        if (!text) return ok([]);
        try {
          ok(JSON.parse(text) as Array<Record<string, unknown>>);
        } catch {
          fail(new Error("sqlite3 returned something that is not JSON"));
        }
      },
    );
  });

const q = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * AGT-505: a reaction (👍, a like) reaches the archive as an edit Telegram hides
 * (`edit_hide` in the stored message): its edit_date moves, its text does not.
 * Such an edit starts nothing. A hidden edit still counts when the text or the
 * file differ from the version the probe last saw (a real edit, then a reaction
 * before the next read), judged by the archiver's message_versions.
 * "flag": the archive has no versions, so every hidden edit is skipped; "none":
 * no stored message either, so every edit counts as before.
 */
type ReactionFilter = "versions" | "flag" | "none";
const reactionFilter = new Map<string, ReactionFilter>();
const HIDDEN = `coalesce(CASE WHEN json_valid(messages.raw_json) THEN json_extract(messages.raw_json, '$.edit_hide') END, 0) = 0`;
const SNAP = (field: string) => `json_extract(v.snapshot_json, '$.${field}')`;

function notReactionOnly(level: ReactionFilter): string {
  if (level === "none") return "";
  if (level === "flag") return `\n          AND ${HIDDEN}`;
  // The newest saved version at or before the edit mark is what the probe last saw.
  const seen = `(SELECT coalesce(${SNAP("message_text")}, '') IS NOT coalesce(messages.message_text, '')
              OR coalesce(${SNAP("media_type")}, '') IS NOT coalesce(messages.media_type, '')
              OR coalesce(${SNAP("media_telegram_id")}, 0) IS NOT coalesce(messages.media_telegram_id, 0)
            FROM message_versions v WHERE v.message_row_id = messages.id AND json_valid(v.snapshot_json)
              AND (watch.after IS NULL OR ${SNAP("edit_date")} IS NULL OR julianday(${SNAP("edit_date")}) <= watch.after)
            ORDER BY julianday(${SNAP("edit_date")}) DESC, v.id DESC LIMIT 1)`;
  return `\n          AND (${HIDDEN} OR coalesce(${seen}, 0) = 1)`;
}

// ----- reading -------------------------------------------------------------

export type GmailConnection = { id: string; mailbox: string; confirmed?: true };

export interface SourceRead {
  retentionGap?: true;
  /** Chats left out of this read: unread messages left the journal and could not be restored. */
  held?: number;
  gmailConnection?: GmailConnection;
  recheckedGmail?: string[];
  /** Highest row seen per chat key (rowid / message_id). */
  max: Record<string, string>;
  /** Incoming rows after the cursor that no run has covered yet; `at` in ms when the store dates it. */
  fresh: ProbeMessage[];
  editMax?: Record<string, string>;
  receivedMax?: Record<string, string>;
  /** B-182: per chat key, when the user last wrote there (ms); absent when unknown or the query failed. */
  lastOut?: Record<string, number>;
  /** AGT-354: an inbox holds more new items than one run takes. */
  more?: true;
  /** Telegram: rows after the cursor dated at or before coveredUntil, per key (highest id). */
  covered: Record<string, string>;
  /** The resolved account-level selection, with a count and any ignored lines. */
  selection?: { chats: string[]; note: string; stale: boolean };
  /** Telegram: the snapshot file the link points at, and its age. */
  snapshot?: { file: string; ageMs: number } | undefined;
  /** Telegram: the snapshot is older than staleMinutes. */
  stale?: boolean | undefined;
  /**
   * B-204: per chat key, the highest message_id a live row (not yet in the
   * archive) added to `fresh`. For the payload's range only: never a cursor.
   */
  liveUpTo?: Record<string, string>;
}

export interface ReadState {
  /** Inclusive rowid of a proven WhatsApp replay page. */
  replayThrough?: string;
  /** Original observation time of that page. */
  replayObservedAt?: number;
  rebaseGap?: true;
  gmailConnection?: GmailConnection;
  recheckGmail?: Array<{ id: string; enq: number }>;
  /** Resuming without catch-up needs the mailbox head after the pause. */
  freshGmail?: true;
  editMark?: Record<string, string>;
  liveAhead?: ReadonlySet<string>;
  cursor: Record<string, string>;
  /** Gmail: when the probe was saved (the search window when no run settled yet). */
  since?: string | null | undefined;
  /** WhatsApp `chat|id` of rows a settled run covered (rewrites get a new rowid). */
  seen: ReadonlySet<string>;
  /** Telegram rows dated at or before this were read by a settled run. */
  coveredUntil: string | null;
  agentDir?: string;
  /** Baseline for newly discovered private chats after a prior successful check. */
  lastReadAt?: string;
  /** Shared reader: earliest enrollment for chats that have no cursor yet. */
  newChatSince?: string;
  /** B-204: Telegram live rows of this source's archive (lib/tgLive.ts). */
  live?: ReadonlyArray<{ chat: string; msg: string; at: number; out?: boolean }>;
}

export function parseBigMark(value: string | undefined): bigint {
  return value !== undefined && /^\d+$/.test(value) ? BigInt(value) : 0n;
}

export function maxMark(a: string | undefined, b: string | undefined): string {
  const ba = parseBigMark(a);
  const bb = parseBigMark(b);
  if (ba >= bb) return ba.toString();
  return bb.toString();
}

function markOf(cursor: Record<string, string>, key: string): string {
  const m = cursor[key];
  return m !== undefined && MARK.test(m) ? m : "0";
}

async function readWa(
  s: WaSource,
  st: ReadState,
  now: number,
  sql: SqlRunner,
): Promise<SourceRead> {
  for (const j of s.jids) if (!JID.test(j)) throw new Error("a stored JID is not valid");
  const inList = s.jids.map(q).join(",");
  const since = Math.floor(((st.replayObservedAt ?? now) - WA_RECENT_MS) / 1000);
  const end = st.replayThrough;
  if (end !== undefined && !MARK.test(end)) throw new Error("Invalid WhatsApp replay boundary");
  const recent = `CAST(strftime('%s', timestamp) AS INTEGER) > ${since}`;
  const window =
    end === undefined
      ? recent
      : st.replayObservedAt === undefined
        ? `rowid <= ${end}`
        : `rowid <= ${end} AND ${recent}`;
  const after = s.jids
    .map((j) => `(chat_jid = ${q(j)} AND rowid > ${markOf(st.cursor, chatKey(s, j))})`)
    .join(" OR ");
  const rows = await sql(
    s.path,
    `SELECT 'max' AS k, chat_jid AS c, max(rowid) AS r, NULL AS id, NULL AS t, NULL AS o FROM messages WHERE chat_jid IN (${inList}) GROUP BY chat_jid
     UNION ALL SELECT * FROM (SELECT 'new', chat_jid, rowid, id, CAST(strftime('%s', timestamp) AS INTEGER), coalesce(is_from_me, 0) FROM messages
       WHERE (${after})${s.includeOwner ? "" : " AND is_from_me = 0"} AND ${window}
       ORDER BY rowid LIMIT ${MAX_ROWS})`,
  );
  const out: SourceRead = { max: {}, fresh: [], covered: {} };
  if (rows.filter((row) => row.k === "new").length === MAX_ROWS) out.receivedMax = {};
  for (const row of rows) {
    const key = chatKey(s, String(row.c));
    if (row.k === "max") out.max[key] = String(row.r);
    else {
      if (out.receivedMax) out.receivedMax[key] = String(row.r);
      if (st.seen.has(`${row.c}|${row.id}`)) continue;
      const mine = Number(row.o ?? 0) === 1;
      const at = secAt(row.t);
      out.fresh.push({
        key,
        id: `${row.c}|${row.id}`,
        ...(st.editMark ? { mark: String(row.r) } : {}),
        ...at,
        ...(mine ? { own: true as const } : {}),
      });
    }
  }
  // B-182: when the user last wrote in each chat. Timestamps only; a failure means no defer.
  if (out.fresh.length)
    out.lastOut = await sql(
      s.path,
      `SELECT chat_jid AS c, max(CAST(strftime('%s', timestamp) AS INTEGER)) AS t FROM messages
       WHERE chat_jid IN (${inList}) AND is_from_me = 1${s.includeOwner ? ` AND NOT (${after})` : ""} GROUP BY chat_jid`,
    )
      .then((r) =>
        outMap(
          r,
          (c) => chatKey(s, c),
          (t) => Number(t) * 1000,
        ),
      )
      .catch(() => ({}));
  return out;
}

const MAX_LIST_IDS = 200;
const MAX_LIST_BYTES = 128 * 1024;

export async function readTgList(
  relative: string,
  agentDir: string | undefined,
): Promise<string[]> {
  if (!agentDir) throw new Error("Telegram chat lists need the agent's folder");
  const root = await realpath(agentDir);
  const path = await realpath(join(root, relative));
  if (!path.startsWith(`${join(root, "lists")}${sep}`))
    throw new Error("Telegram chat list symlink leaves the agent's lists folder");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const bytes = Buffer.alloc(MAX_LIST_BYTES + 1);
  let length: number;
  try {
    if (!(await handle.stat()).isFile())
      throw new Error("Telegram chat list is not a regular file");
    length = (await handle.read(bytes, 0, bytes.length, 0)).bytesRead;
  } finally {
    await handle.close();
  }
  if (length > MAX_LIST_BYTES) throw new Error("Telegram chat list exceeds 128 KiB");
  return bytes
    .toString("utf8", 0, length)
    .split(/\r?\n/)
    .map((line) => line.split("#", 1)[0]?.trim() ?? "")
    .filter(Boolean);
}

async function resolveTgSelection(
  file: string,
  config: TgChatSelection,
  agentDir: string | undefined,
  sql: SqlRunner,
): Promise<NonNullable<SourceRead["selection"]>> {
  const parsed = tgChatSelectionZ.parse(config);
  const relative = "list" in parsed ? parsed.list : parsed.exclude;
  const lines = relative ? await readTgList(relative, agentDir) : [];
  const bad = lines.filter((line) => !CHAT_ID.test(line)).length;
  const ids = [...new Set(lines.filter((line) => CHAT_ID.test(line)))];
  const wanted = ids.slice(0, MAX_LIST_IDS);
  const issues: string[] = [];
  if (bad) issues.push(`${bad} invalid line(s) ignored`);
  if (ids.length > MAX_LIST_IDS)
    issues.push(`list over cap: ${MAX_LIST_IDS} of ${ids.length} read`);
  // In exclusion mode a truncated list could admit a chat that was excluded.
  if ("privateOnly" in parsed && wanted.length < ids.length)
    return { chats: [], note: `${issues.join(", ")}; private chats held`, stale: true };
  const existing = new Set(
    wanted.length
      ? (
          await sql(
            file,
            `SELECT DISTINCT CAST(chat_id AS TEXT) AS c FROM messages WHERE chat_id IN (${wanted.join(",")})`,
          )
        ).map((row) => String(row.c))
      : [],
  );
  if (existing.size < wanted.length)
    issues.push(`${wanted.length - existing.size} id(s) absent from this account`);
  const blocked = new Set(wanted);
  const chats =
    "list" in parsed
      ? wanted.filter((id) => existing.has(id))
      : (
          await sql(
            file,
            "SELECT CAST(chat_id AS TEXT) AS c FROM sync_state WHERE chat_type = 'dm'",
          )
        )
          .map((row) => String(row.c))
          .filter((id) => CHAT_ID.test(id) && !blocked.has(id));
  return {
    chats,
    note: [`${chats.length} chat(s) selected`, ...issues].join(", "),
    stale: issues.length > 0,
  };
}

export async function telegramSelection(s: TgSource, agentDir: string, sql: SqlRunner) {
  return s.chats ? resolveTgSelection(await realpath(s.path), s.chats, agentDir, sql) : undefined;
}

export async function watchedTgChats(s: TgSource, agentDir: string, sql: SqlRunner) {
  return s.chats
    ? (await resolveTgSelection(await realpath(s.path), s.chats, agentDir, sql)).chats
    : s.chatIds;
}

async function readTg(
  s: TgSource,
  st: ReadState,
  now: number,
  sql: SqlRunner,
): Promise<SourceRead> {
  const file = await realpath(s.path);
  const ageMs = now - (await stat(file)).mtimeMs;
  const selection = s.chats ? await resolveTgSelection(file, s.chats, st.agentDir, sql) : undefined;
  const chatIds = selection?.chats ?? s.chatIds;
  for (const c of chatIds) if (!CHAT_ID.test(c)) throw new Error("a stored chat id is not valid");
  const out: SourceRead = {
    max: {},
    fresh: [],
    covered: {},
    snapshot: { file, ageMs },
    stale: ageMs > s.staleMinutes * 60_000,
    ...(selection ? { selection } : {}),
  };
  if (!chatIds.length) return out;
  // A list entry added later starts at the archive head; a newly discovered DM
  // can include messages since the preceding check of the private account.
  const watch = chatIds.map((id) => {
    const key = chatKey(s, id);
    const mark = st.cursor[key];
    const since = s.chats && "privateOnly" in s.chats ? st.lastReadAt : st.newChatSince;
    return `(${id},${mark !== undefined ? markOf(st.cursor, key) : (s.chats || st.newChatSince) && !since ? "NULL" : "0"},${since && mark === undefined ? q(since) : "NULL"})`;
  });
  const sqlWatch = `WITH watch(c, mark, since) AS (VALUES ${watch.join(",")})`;
  const isDirect = s.chats && "privateOnly" in s.chats ? " AND messages.chat_type = 'dm'" : "";
  const joined = `FROM watch CROSS JOIN messages ON messages.chat_id = watch.c${isDirect}`;
  const fresh =
    "message_id > mark AND (since IS NULL OR julianday(message_date) > julianday(since))";
  const rows = await sql(
    file,
    `${sqlWatch}
     SELECT 'max' AS k, CAST(c AS TEXT) AS c, CAST((
       SELECT message_id FROM messages WHERE chat_id = watch.c${isDirect}
       ORDER BY message_id DESC LIMIT 1
     ) AS TEXT) AS r, NULL AS d, NULL AS o FROM watch
     UNION ALL SELECT * FROM (SELECT 'new', CAST(chat_id AS TEXT), CAST(message_id AS TEXT), message_date, coalesce(is_outgoing, 0) ${joined}
       WHERE ${fresh}${s.includeOwner ? "" : " AND coalesce(is_outgoing, 0) = 0"} ORDER BY message_id LIMIT ${MAX_ROWS})`,
  );
  if (rows.filter((row) => row.k === "new").length === MAX_ROWS) out.receivedMax = {};
  const until = st.coveredUntil ? Date.parse(st.coveredUntil) : Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    const key = chatKey(s, String(row.c));
    if (row.k === "max") {
      if (row.r != null) out.max[key] = String(row.r);
      continue;
    }
    if (out.receivedMax) out.receivedMax[key] = String(row.r);
    const at = Date.parse(String(row.d));
    // The live Telegram stream covers incoming messages only.
    const own = Number(row.o ?? 0) === 1;
    if (!own && Number.isFinite(at) && at <= until) {
      out.covered[key] = maxMark(out.covered[key], String(row.r ?? "0"));
    } else {
      const id = `${row.c}|${row.r}`;
      if (st.liveAhead?.has(`${key}#${id}@0`)) continue;
      if (st.seen.has(`tg-stream:${key}#${id}`)) continue;
      out.fresh.push({
        key,
        id,
        ...(st.editMark ? { mark: String(row.r) } : {}),
        ...(Number.isFinite(at) ? { at } : {}),
        ...(own ? { own: true as const } : {}),
      });
    }
  }
  if (st.editMark) {
    out.editMax = {};
    const pending = new Map(out.fresh.map((item) => [item.id, item]));
    const watchEdits = chatIds.map((chat) => {
      const [after, id = "0"] = st.editMark?.[chatKey(s, chat)]?.split("|") ?? [];
      return `(${chat},${after ? `julianday(${q(after)})` : "NULL"},${MARK.test(id) ? id : "0"})`;
    });
    const editQuery = (level: ReactionFilter) =>
      `WITH watch(c, after, id) AS (VALUES ${watchEdits.join(",")}), ranked AS (
        SELECT watch.c, CAST(message_id AS TEXT) AS r, edit_date AS d, coalesce(is_outgoing, 0) AS o,
          CASE WHEN watch.after IS NULL THEN 1 ELSE ${MAX_ROWS} END AS cap,
          row_number() OVER (PARTITION BY watch.c ORDER BY
            CASE WHEN watch.after IS NULL THEN julianday(edit_date) END DESC,
            CASE WHEN watch.after IS NULL THEN message_id END DESC,
            julianday(edit_date), message_id) AS n
        FROM watch JOIN messages ON messages.chat_id = watch.c
        WHERE edit_date IS NOT NULL${s.includeOwner ? "" : " AND coalesce(is_outgoing, 0) = 0"}
          AND (watch.after IS NULL OR julianday(edit_date) > watch.after
            OR (julianday(edit_date) = watch.after AND message_id > watch.id))${notReactionOnly(level)}
      ) SELECT CAST(c AS TEXT) AS c, r, d, o FROM ranked WHERE n <= cap ORDER BY c, n`;
    const run = async (level: ReactionFilter): Promise<Array<Record<string, unknown>>> => {
      try {
        const rows = await sql(file, editQuery(level));
        reactionFilter.set(file, level);
        return rows;
      } catch (error) {
        const why = error instanceof Error ? error.message : "";
        if (/no such column: .*edit_date/i.test(why)) return [];
        // An older archive without versions or the raw message: the strongest filter it allows.
        if (level === "versions" && /no such (table|column)/i.test(why)) return run("flag");
        if (level === "flag" && /no such column: .*raw_json/i.test(why)) return run("none");
        throw error;
      }
    };
    const rows = await run(reactionFilter.get(file) ?? "versions");
    const byChat = new Map<string, typeof rows>();
    for (const row of rows) {
      const chat = String(row.c);
      const edits = byChat.get(chat) ?? [];
      edits.push(row);
      byChat.set(chat, edits);
    }
    for (const chat of chatIds) {
      const key = chatKey(s, chat);
      const after = st.editMark[key];
      const edits = byChat.get(chat) ?? [];
      if (!after && !edits.length) out.editMax[key] = new Date(0).toISOString();
      for (const row of edits) {
        const d = String(row.d ?? "");
        const at = Date.parse(d);
        if (!Number.isFinite(at)) continue;
        const id = `${chat}|${String(row.r)}`;
        if (
          after !== undefined &&
          !pending.has(id) &&
          parseBigMark(String(row.r)) > parseBigMark(markOf(st.cursor, key))
        )
          break;
        out.editMax[key] = `${new Date(at).toISOString()}|${row.r}`;
        if (after === undefined) continue;
        const original = pending.get(id);
        if (original) {
          original.v = at;
          original.at = at;
          original.editOf = id;
          continue;
        }
        out.fresh.push({
          key,
          id,
          v: at,
          at,
          editOf: id,
          ...(Number(row.o) === 1 ? { own: true } : {}),
        });
      }
    }
  }
  // B-204: live rows the archive does not hold yet join `fresh` (deduplicated by
  // this archive's key, so per account). They never touch max or covered: only
  // archive rows move the cursor, and a run's coveredUntil drops them later.
  const watched = new Set(chatIds);
  const have = new Set(out.fresh.map((f) => `${f.key}#${f.id}`));
  for (const r of st.live ?? []) {
    if (!watched.has(r.chat) || (r.out && !s.includeOwner)) continue;
    const key = chatKey(s, r.chat);
    if (s.chats && st.cursor[key] === undefined && !st.lastReadAt) continue;
    if (parseBigMark(r.msg) <= parseBigMark(markOf(st.cursor, key))) continue;
    if (parseBigMark(r.msg) <= parseBigMark(out.max[key])) continue;
    if (r.at <= until) continue;
    const id = `${r.chat}|${r.msg}`;
    if (st.liveAhead?.has(`${key}#${id}@0`)) continue;
    if (have.has(`${key}#${id}`) || st.seen.has(`tg-stream:${key}#${id}`)) continue;
    have.add(`${key}#${id}`);
    out.fresh.push({ key, id, at: r.at, live: true, ...(r.out ? { own: true } : {}) });
    out.liveUpTo ??= {};
    out.liveUpTo[key] = maxMark(out.liveUpTo[key], r.msg);
  }
  if (out.fresh.length)
    out.lastOut = await sql(
      file,
      // AGT-353: with the user's own rows in the batch, only their earlier messages hold it.
      `${sqlWatch}
       SELECT CAST(chat_id AS TEXT) AS c, max(message_date) AS t ${joined}
       WHERE coalesce(is_outgoing, 0) = 1${s.includeOwner ? ` AND (mark IS NULL OR NOT (${fresh}))` : ""} GROUP BY chat_id`,
    )
      .then((r) =>
        outMap(
          r,
          (c) => chatKey(s, c),
          (t) => Date.parse(String(t)),
        ),
      )
      .catch(() => ({}));
  return out;
}

const secAt = (t: unknown): { at?: number } => {
  const n = Number(t);
  return t !== null && t !== undefined && Number.isFinite(n) && n > 0 ? { at: n * 1000 } : {};
};

function outMap(
  rows: Array<Record<string, unknown>>,
  key: (chat: string) => string,
  ms: (t: unknown) => number,
): Record<string, number> {
  const m: Record<string, number> = {};
  for (const r of rows) {
    const v = r.t === null || r.t === undefined ? Number.NaN : ms(r.t);
    if (Number.isFinite(v) && v > 0) m[key(String(r.c))] = v;
  }
  return m;
}

export function readSource(
  s: ProbeSource,
  st: ReadState,
  now: number,
  sql: SqlRunner = sqliteJson,
  gws: GwsRunner = gwsJson,
): Promise<SourceRead> {
  return adapterOf(s).check(s, st, now, { sql, gws });
}

/** What an adapter reads through (the test seams of probes.ts). */
export interface SourceIO {
  sql: SqlRunner;
  gws: GwsRunner;
  agentDir?: string;
}

/**
 * AGT-354/368 (D-043): one slot per source kind. `check` reads ids, marks and
 * dates (never text); `texts` reads the text of given ids for the classifier
 * only; `scope` is the account-level name an approval uses. The daemons that
 * fill the stores (archivers, bridges, gws auth) stay outside the plugin.
 */
export interface SourceAdapter<S extends ProbeSource = ProbeSource> {
  kind: S["kind"];
  name: string;
  scope(s: S): string;
  check(s: S, st: ReadState, now: number, io: SourceIO): Promise<SourceRead>;
  texts(s: S, ids: readonly string[], io: SourceIO): Promise<SourceText[]>;
}

const ADAPTERS: { [K in ProbeSource["kind"]]: SourceAdapter<Extract<ProbeSource, { kind: K }>> } = {
  "tg-archive": {
    kind: "tg-archive",
    name: "Telegram",
    scope: (s) => `tg:${s.path}`,
    check: (s, st, now, io) => readTg(s, st, now, io.sql),
    texts: (s, ids, io) => readTgTexts(s, ids, io.sql, io.agentDir),
  },
  "wa-db": {
    kind: "wa-db",
    name: "WhatsApp",
    scope: (s) => `wa:${s.path}`,
    check: (s, st, now, io) => readWa(s, st, now, io.sql),
    texts: (s, ids, io) => readWaTexts(s, ids, io.sql),
  },
  gmail: {
    kind: "gmail",
    name: "Gmail",
    scope: () => "gmail",
    check: (s, st, now, io) => readGmail(s, st, now, io.gws),
    texts: (_s, ids, io) => readGmailTexts(ids, io.gws),
  },
  inbox: {
    kind: "inbox",
    name: "Inbox",
    scope: (s) => `inbox:${s.name}`,
    check: (s, st) => readInboxSource(s, st),
    texts: (s, ids) => readInboxTexts(s, ids),
  },
};

/** The adapter of a source. */
export function adapterOf<S extends ProbeSource>(s: S): SourceAdapter<S> {
  return ADAPTERS[s.kind] as unknown as SourceAdapter<S>;
}

/** Chat names for the save echo and the run's payload; empty when not found. */
export async function chatNames(
  s: ProbeSource,
  sql: SqlRunner = sqliteJson,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (s.kind === "gmail") {
    out.me = "Gmail";
    return out;
  }
  if (s.kind === "inbox") {
    out[s.name] = `inbox ${s.name}`;
    return out;
  }
  if (s.kind === "wa-db") {
    const rows = await sql(
      s.path,
      `SELECT jid AS c, name AS n FROM chats WHERE jid IN (${s.jids.map(q).join(",")})`,
    );
    for (const r of rows) if (r.n) out[String(r.c)] = String(r.n).slice(0, 80);
  } else {
    const file = await realpath(s.path);
    const rows = await sql(
      file,
      `SELECT chat_id AS c, chat_title AS n FROM messages WHERE id IN (SELECT max(id) FROM messages WHERE chat_id IN (${s.chatIds.join(",")}) GROUP BY chat_id)`,
    );
    for (const r of rows) if (r.n) out[String(r.c)] = String(r.n).slice(0, 80);
  }
  return out;
}

/** The newest row of the whole WhatsApp store is older than this: maybe the bridge is down. */
export const WA_SILENT_MS = 6 * 60 * 60 * 1000;

/** Where the WhatsApp MCP bridge listens; closed together with a silent store = bridge down. */
export const WA_BRIDGE = { host: "127.0.0.1", port: 8765 };

function portOpen(host: string, port: number, ms = 800): Promise<boolean> {
  return new Promise((ok) => {
    const sock = connect({ host, port });
    const done = (open: boolean) => {
      sock.destroy();
      ok(open);
    };
    sock.setTimeout(ms, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

/**
 * Whether the WhatsApp bridge looks down: the store was not written for
 * WA_SILENT_MS (file or its WAL) and the bridge's port is closed. A quiet
 * night alone is not a failure.
 */
export async function waSilent(path: string, now: number): Promise<boolean> {
  const times = await Promise.all(
    [path, `${path}-wal`].map((p) =>
      stat(p)
        .then((x) => x.mtimeMs)
        .catch(() => 0),
    ),
  );
  if (now - Math.max(...times) <= WA_SILENT_MS) return false;
  return !(await portOpen(WA_BRIDGE.host, WA_BRIDGE.port));
}

// ----- Gmail through gws -------------------------------------------------------

/** gws: parsed stdout JSON and the exit code; rejects only when the binary cannot run. */
export type { GwsRunner } from "./gmail-gateway.ts";
export { GmailProbeError } from "./gmail-gateway.ts";

export const GWS_TIMEOUT_MS = 10_000;
/** Where gws is (the setting gwsBinary; "gws" means the PATH). */
export const gwsBinary: { path: string; log?: (line: string) => void } = { path: "gws" };

/** stdout of gws: JSON, maybe after a line that is not ("Using keyring backend…"). */
export function parseGwsOut(text: string): unknown {
  const t = text.trim();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    const i = t.indexOf("{");
    if (i < 0) return null;
    try {
      return JSON.parse(t.slice(i));
    } catch {
      return null;
    }
  }
}

const gwsExec: GwsRunner = (args) =>
  new Promise((ok, fail) => {
    execFile(
      gwsBinary.path,
      args,
      { timeout: GWS_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { killed?: boolean; code?: unknown }) | null;
        if (e?.killed) {
          fail(
            new GmailProbeError(
              "transient",
              `Gmail gws timed out after ${GWS_TIMEOUT_MS / 1000} s`,
            ),
          );
          return;
        }
        if (e && typeof e.code === "string") {
          fail(new GmailProbeError("transient", "Gmail gws executable unavailable"));
          return;
        }
        const retryAfter = /^\s*retry-after:\s*([^\r\n]+)$/im.exec(String(stderr))?.[1];
        ok({
          exit: e ? Number(e.code ?? 1) : 0,
          json: parseGwsOut(String(stdout)) ?? (e ? parseGwsOut(String(stderr)) : null),
          ...(retryAfter ? { retryAfter } : {}),
        });
      },
    );
  });

export const gwsJson = gmailGateway(gwsExec, {
  scope: () => `${gwsBinary.path}\n${process.env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR ?? ""}`,
  log: (line) => gwsBinary.log?.(line),
});

/** Gmail's history and search: ids and labels only. */
const EXCLUDED_LABELS = ["SENT", "DRAFT", "SPAM", "TRASH"];
export function isIncoming(labelIds: unknown): boolean {
  return (
    Array.isArray(labelIds) &&
    labelIds.includes("INBOX") &&
    !labelIds.some((l) => EXCLUDED_LABELS.includes(String(l)))
  );
}

type Json = Record<string, unknown>;
const obj = (x: unknown): Json => (x && typeof x === "object" ? (x as Json) : {});
const ID = /^[0-9a-f]{6,32}$/;
const HISTORY = /^\d{1,20}$/;
/** history pages per check; more = "changed", the last page's id is the mark. */
const MAX_PAGES = 5;

async function gwsCall(run: GwsRunner, args: string[]): Promise<Json> {
  return gmailBody(await run(args), args);
}

const params = (p: Json) => ["--params", JSON.stringify({ userId: "me", ...p })];

export async function gmailProfile(
  run: GwsRunner,
): Promise<{ historyId: string; mailbox: string }> {
  const body = await gwsCall(run, ["gmail", "users", "getProfile", ...params({})]);
  const historyId = String(body.historyId ?? "");
  if (!HISTORY.test(historyId))
    throw new GmailProbeError("transient", "Gmail profile has no historyId");
  return {
    historyId,
    mailbox: String(body.emailAddress ?? "")
      .trim()
      .toLowerCase(),
  };
}

async function profileHistoryId(run: GwsRunner): Promise<string> {
  return (await gmailProfile(run)).historyId;
}

/** The search query, built only from validated senders and terms. */
export function gmailQuery(s: GmailSource, afterSec: number): string {
  const parts = [...s.from.map((f) => `from:${f}`), ...s.terms.map((t) => `"${t}"`)];
  const scope = parts.length ? ` (${parts.join(" OR ")})` : " -from:me";
  return `in:inbox -in:drafts after:${Math.max(0, Math.floor(afterSec))}${scope}`;
}

export async function searchIds(run: GwsRunner, q: string, complete = false): Promise<string[]> {
  const ids: string[] = [];
  let pageToken: string | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    const body = await gwsCall(run, [
      "gmail",
      "users",
      "messages",
      "list",
      ...params({ q, maxResults: 100, ...(pageToken ? { pageToken } : {}) }),
    ]);
    for (const m of Array.isArray(body.messages) ? body.messages : []) {
      const id = String(obj(m).id ?? "");
      if (ID.test(id)) ids.push(id);
    }
    pageToken = typeof body.nextPageToken === "string" ? body.nextPageToken : undefined;
    if (!pageToken) break;
  }
  if (complete && pageToken)
    throw new GmailProbeError("transient", "Gmail search window is incomplete");
  return ids;
}

/**
 * New incoming mail since the mark (a Gmail historyId). One `history list`
 * when nothing came; when something did, Gmail's own search picks the watched
 * senders and terms since the last settled run (10 min overlap), and only ids
 * the seen ring does not hold count. An expired mark (404) falls back to the
 * search alone with a new mark from the profile.
 */
async function readGmail(
  s: GmailSource,
  st: ReadState,
  now: number,
  run: GwsRunner,
): Promise<SourceRead> {
  const read: GwsRunner = st.freshGmail ? (args) => run(args, { uncached: true }) : run;
  const out: SourceRead = { max: {}, fresh: [], covered: {} };
  const mark = st.cursor[GMAIL_KEY];
  const sinceIso = st.coveredUntil ?? st.since ?? null;
  const afterSec = ((sinceIso ? Date.parse(sinceIso) : now) - 10 * 60_000) / 1000;
  if (mark === undefined || !HISTORY.test(mark) || mark === "0") {
    // First read: the mark is "now"; nothing before the save wakes a run.
    out.max[GMAIL_KEY] = await profileHistoryId(read);
    return out;
  }
  let incoming: string[] = [];
  let recoveredBySearch = false;
  const historyIds = new Map<string, string>();
  let last = mark;
  try {
    let pageToken: string | undefined;
    for (let i = 0; i < (st.editMark ? 100 : MAX_PAGES); i++) {
      const body = await gwsCall(read, [
        "gmail",
        "users",
        "history",
        "list",
        ...params({
          startHistoryId: mark,
          historyTypes: ["messageAdded"],
          labelId: "INBOX",
          maxResults: 500,
          ...(pageToken ? { pageToken } : {}),
        }),
      ]);
      const hid = String(body.historyId ?? "");
      if (HISTORY.test(hid)) last = hid;
      for (const raw of Array.isArray(body.history) ? body.history : []) {
        const h = obj(raw);
        const eventId = String(h.id ?? "");
        for (const entry of Array.isArray(h.messagesAdded) ? h.messagesAdded : []) {
          const message = obj(obj(entry).message);
          const id = String(message.id ?? "");
          if (!ID.test(id) || !isIncoming(message.labelIds)) continue;
          incoming.push(id);
          if (HISTORY.test(eventId) && !historyIds.has(id)) historyIds.set(id, eventId);
        }
      }
      pageToken = typeof body.nextPageToken === "string" ? body.nextPageToken : undefined;
      if (!pageToken) break;
    }
    if (st.editMark && pageToken)
      throw new GmailProbeError("transient", "Gmail history window is incomplete; cursor held");
  } catch (err) {
    if (!(err instanceof GmailProbeError && err.httpCode === 404)) throw err;
    // The mark expired: a new one first, so nothing between the two calls is lost.
    last = await profileHistoryId(read);
    incoming = await searchIds(read, gmailQuery(s, afterSec), !!st.editMark);
    recoveredBySearch = true;
  }
  out.max[GMAIL_KEY] = last;
  incoming = [...new Set(incoming)];
  if (!incoming.length) return out;
  let watched =
    !recoveredBySearch && (s.from.length || s.terms.length)
      ? await searchIds(read, gmailQuery(s, afterSec), !!st.editMark)
      : incoming;
  if (st.editMark) {
    const matches = new Set(watched);
    watched = incoming.filter((id) => matches.has(id));
  }
  for (const id of new Set(watched)) {
    const seenId = `gmail|${id}`;
    const mark = st.editMark && (historyIds.get(id) ?? (recoveredBySearch ? last : undefined));
    if (!st.seen.has(seenId))
      out.fresh.push({ key: GMAIL_KEY, id: seenId, ...(mark ? { mark } : {}) });
  }
  return out;
}

/** AGT-354: rows per text query; a batch is read in chunks of this size. */
export const TEXT_CHUNK = 30;
/** A batch larger than this is not read at all (the classifier stays off for it). */
export const TEXT_MAX_ROWS = 300;
const TEXT_MAX = 800;
/** Gmail: at most this many messages' headers per batch (one gws call each). */
export const GMAIL_TEXT_MAX = 10;

/** One message read for the classifier: never stored. */
export interface SourceText {
  id: string;
  chat: string;
  from: string;
  at: string;
  text: string;
  out: boolean;
}

const chunks = <T>(xs: readonly T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
};

/**
 * AGT-353/354: the text of the given archive messages («chat|message» ids),
 * for the classifier only: read-only, named columns, cut, in chunks of 30.
 * Nothing of it is stored.
 */
export async function readTgTexts(
  s: TgSource,
  ids: readonly string[],
  sql: SqlRunner,
  agentDir?: string,
): Promise<SourceText[]> {
  const file = await realpath(s.path);
  const allowed = s.chats
    ? (await resolveTgSelection(file, s.chats, agentDir, sql)).chats
    : s.chatIds;
  const pairs = ids
    .map((id) => id.split("|"))
    .filter(
      (p): p is [string, string] =>
        p.length === 2 && CHAT_ID.test(p[0] ?? "") && /^\d{1,12}$/.test(p[1] ?? ""),
    )
    .filter(([c]) => allowed.includes(c))
    .slice(0, TEXT_MAX_ROWS);
  if (!pairs.length) return [];
  const out: SourceText[] = [];
  for (const part of chunks(pairs, TEXT_CHUNK)) {
    const where = part.map(([c, m]) => `(chat_id = ${c} AND message_id = ${m})`).join(" OR ");
    const select = `SELECT chat_id, message_id, chat_title, sender_name, message_date, coalesce(is_outgoing, 0) AS o, substr(coalesce(message_text, ''), 1, ${TEXT_MAX}) AS t`;
    const rows = await sql(file, `${select}, media_type FROM messages WHERE ${where}`).catch(
      (error: unknown) => {
        if (error instanceof Error && /no such column: .*media_type/i.test(error.message))
          return sql(file, `${select} FROM messages WHERE ${where}`);
        throw error;
      },
    );
    for (const r of rows) {
      out.push({
        id: `${r.chat_id}|${r.message_id}`,
        chat: String(r.chat_title ?? ""),
        from: String(r.sender_name ?? ""),
        at: String(r.message_date ?? ""),
        text: tgText(r.media_type, String(r.t ?? "")),
        out: Number(r.o ?? 0) === 1,
      });
    }
  }
  return out;
}

const WA_MSG_ID = /^[0-9A-Za-z._:-]{1,128}$/;
/** A chat name that is only a number or a JID would put a phone number in the prompt. */
const NUMBERISH = /^[+\d\s()@._:-]*$|@(s\.whatsapp\.net|g\.us|lid)$/;

/**
 * AGT-354: WhatsApp texts («jid|message id»), for the classifier only. No JID
 * or phone number leaves here: a chat without a real name is «a WhatsApp
 * chat», a group member is «member N» (by first appearance in the batch), a
 * direct chat's other side is «the contact». A media-only row still returns an
 * item («[image]»), or the batch would never be read whole.
 */
export async function readWaTexts(
  s: WaSource,
  ids: readonly string[],
  sql: SqlRunner,
): Promise<SourceText[]> {
  const pairs = ids
    .map((id) => {
      const i = id.indexOf("|");
      return i > 0 ? ([id.slice(0, i), id.slice(i + 1)] as [string, string]) : null;
    })
    .filter(
      (p): p is [string, string] =>
        !!p && JID.test(p[0]) && WA_MSG_ID.test(p[1]) && s.jids.includes(p[0]),
    )
    .slice(0, TEXT_MAX_ROWS);
  if (!pairs.length) return [];
  const members = new Map<string, number>();
  const out: SourceText[] = [];
  for (const part of chunks(pairs, TEXT_CHUNK)) {
    const where = part.map(([c, m]) => `(m.chat_jid = ${q(c)} AND m.id = ${q(m)})`).join(" OR ");
    const rows = await sql(
      s.path,
      `SELECT m.chat_jid AS c, m.id AS i, m.sender AS s, c.name AS n, m.timestamp AS t, coalesce(m.is_from_me, 0) AS o, m.media_type AS mt, substr(coalesce(m.content, ''), 1, ${TEXT_MAX}) AS x FROM messages m LEFT JOIN chats c ON c.jid = m.chat_jid WHERE ${where}`,
    );
    for (const r of rows) {
      const jid = String(r.c ?? "");
      const name = String(r.n ?? "").trim();
      const mine = Number(r.o ?? 0) === 1;
      let from = "the user";
      if (!mine) {
        if (jid.endsWith("@g.us")) {
          const who = String(r.s ?? "");
          if (!members.has(who)) members.set(who, members.size + 1);
          from = `member ${members.get(who)}`;
        } else from = "the contact";
      }
      const text = String(r.x ?? "").trim();
      const media = String(r.mt ?? "").trim();
      out.push({
        id: `${jid}|${String(r.i ?? "")}`,
        chat: name && !NUMBERISH.test(name) ? name : "a WhatsApp chat",
        from,
        at: String(r.t ?? ""),
        text: text || (media ? `[${media.slice(0, 20)}]` : "[no text]"),
        out: mine,
      });
    }
  }
  return out;
}

/** «Name <addr>» → Name; a bare address → its domain (no mailbox names in the prompt). */
export function senderLabel(from: string): string {
  const m = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(from);
  const name = m?.[1]?.trim();
  if (name && !name.includes("@")) return name.slice(0, 60);
  const addr = (m?.[2] ?? from).trim();
  const at = addr.lastIndexOf("@");
  return at >= 0 ? `someone at ${addr.slice(at + 1).slice(0, 60)}` : "a sender";
}

/**
 * AGT-354: Gmail From, Subject and Gmail's snippet of the given messages
 * («gmail|id»), through gws. At most 10; the caller keeps the classifier off
 * for a bigger batch. Gmail leaves the snippet out of «metadata» and «minimal»
 * (AGT-578), so this asks for «full» with a field mask: the body never leaves
 * Google. No snippet in the answer is a failed read, not a mail to judge by its
 * subject alone: the mail waits and the user hears of it.
 */
export async function readGmailTexts(
  ids: readonly string[],
  run: GwsRunner,
): Promise<SourceText[]> {
  const want = ids
    .map((id) => (id.startsWith("gmail|") ? id.slice(6) : ""))
    .filter((id) => ID.test(id));
  if (want.length > GMAIL_TEXT_MAX) throw new Error(`more than ${GMAIL_TEXT_MAX} mails`);
  const out: SourceText[] = [];
  for (const id of want) {
    const body = await gwsCall(run, [
      "gmail",
      "users",
      "messages",
      "get",
      ...params({ id, format: "full", fields: "id,internalDate,snippet,payload/headers" }),
    ]);
    if ((body.id !== undefined && body.id !== id) || typeof body.snippet !== "string")
      throw new GmailProbeError("transient", "Gmail gave no text preview of a message");
    const headers = Array.isArray(obj(body.payload).headers)
      ? (obj(body.payload).headers as unknown[]).map(obj)
      : [];
    const h = (n: string) =>
      String(headers.find((x) => String(x.name ?? "").toLowerCase() === n)?.value ?? "");
    const ms = Number(body.internalDate ?? 0);
    const subject = h("subject").slice(0, 200);
    const snippet = body.snippet.slice(0, TEXT_MAX);
    out.push({
      id: `gmail|${id}`,
      chat: "Gmail",
      from: senderLabel(h("from")),
      at: ms > 0 ? new Date(ms).toISOString() : "",
      text: `${subject ? `Subject: ${subject}. ` : ""}${snippet}`.trim() || "[no text]",
      out: false,
    });
  }
  return out;
}

/** AGT-354: an inbox's new items (seq after the cursor); ids `inbox:<name>|<key>`. */
async function readInboxSource(s: InboxSource, st: ReadState): Promise<SourceRead> {
  if (!inboxRoot.path) throw new Error("the agents root is not known yet");
  const key = chatKey(s, s.name);
  const items = await readInbox(inboxRoot.path, s.name);
  const mark = Number(markOf(st.cursor, key));
  const out: SourceRead = { max: {}, fresh: [], covered: {} };
  // At most INBOX_BATCH items per run, all of them in its brief; the mark stops
  // at the last one taken, so the rest wake the next run. Settling counts from
  // when an item was pushed (a script's own date is for display).
  let last = mark;
  let chars = 0;
  for (const i of items)
    if (i.seq > mark) {
      const n = [...i.text].length + i.chat.length + i.from.length + 80;
      if (
        out.fresh.length >= INBOX_BATCH ||
        (out.fresh.length > 0 && chars + n > INBOX_BATCH_CHARS)
      ) {
        out.more = true;
        break;
      }
      const at = Date.parse(i.pushedAt);
      out.fresh.push({
        key,
        id: `${key}|${i.key}`,
        ...(st.editMark ? { mark: String(i.seq) } : {}),
        ...(Number.isFinite(at) ? { at } : {}),
      });
      chars += n;
      last = i.seq;
    }
  if (last > 0) out.max[key] = String(last);
  return out;
}

/** AGT-354: inbox items for the classifier and the run's brief, by id. */
export async function readInboxTexts(
  s: InboxSource,
  ids: readonly string[],
): Promise<SourceText[]> {
  if (!inboxRoot.path) return [];
  const prefix = `inbox:${s.name}|`;
  const want = new Set(ids.filter((i) => i.startsWith(prefix)).map((i) => i.slice(prefix.length)));
  return (await readInbox(inboxRoot.path, s.name))
    .filter((i) => want.has(i.key))
    .map((i) => ({
      id: `${prefix}${i.key}`,
      chat: i.chat,
      from: i.from || "someone",
      at: i.at,
      text: [...i.text].slice(0, INBOX_TEXT_MAX).join(""),
      out: false,
    }));
}
