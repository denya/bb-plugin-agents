// Typed probe sources: read-only checks of local message stores, no model.
// Every query is built here from validated fields (ids, numbers); nothing an
// agent writes reaches SQL. A probe reads ids, row numbers and dates, never text.
//
// SQLite is read through the system `sqlite3` binary in read-only mode with a
// 2 s limit: the plugin process opens no foreign database itself, and a slow
// query is killed instead of stalling the clock.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";

/** A WhatsApp MCP message store (messages.db), watched chats by JID. */
export interface WaSource {
  kind: "wa-db";
  path: string;
  jids: string[];
}

/** A telegram-archive archive (…/imported/latest.db), watched chats by chat id. */
export interface TgSource {
  kind: "tg-archive";
  path: string;
  chatIds: string[];
  /** A snapshot older than this is stale (default 30). */
  staleMinutes: number;
}

export type ProbeSource = WaSource | TgSource;

export const MAX_SOURCES = 3;
export const MAX_CHATS = 20;
/** Fresh rows read per check; more only means "more than this". */
const MAX_ROWS = 500;
export const QUERY_TIMEOUT_MS = 2000;
/** WhatsApp back-fill: a row dated older than this never wakes a run. */
export const WA_RECENT_MS = 24 * 60 * 60 * 1000;

const JID = /^[0-9A-Za-z._-]{1,64}@(s\.whatsapp\.net|g\.us|lid|broadcast|newsletter)$/;
const CHAT_ID = /^-?\d{1,20}$/;
const MARK = /^\d{1,20}$/;

export const sourceName = (s: ProbeSource) => (s.kind === "wa-db" ? "WhatsApp" : "Telegram");

/** The cursor key of one watched chat. */
export function chatKey(s: ProbeSource, chat: string): string {
  return s.kind === "wa-db" ? `wa:${chat}` : `tg:${s.path}:${chat}`;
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
    staleMinutes?: number | undefined;
  },
  settings: SourceSettings,
): ProbeSource | string {
  if (raw.kind === "wa-db") {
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
    return { kind: "wa-db", path, jids };
  }
  if (raw.kind === "tg-archive") {
    if (!raw.path) return "A Telegram probe needs the archive path (…/imported/latest.db).";
    const path = expandTilde(raw.path);
    const allowed = settings.telegramArchives
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    if (!path.endsWith("/imported/latest.db") || !allowed.some((p) => patternRe(p).test(path)))
      return `A Telegram probe reads only the archives in the setting telegramArchives (${allowed.join(", ") || "none"}).`;
    const chatIds = [...new Set((raw.chatIds ?? []).map((c) => String(c).trim()))];
    if (!chatIds.length) return "A Telegram probe needs at least one chat id.";
    if (chatIds.length > MAX_CHATS) return `A source watches at most ${MAX_CHATS} chats.`;
    const bad = chatIds.find((c) => !CHAT_ID.test(c));
    if (bad !== undefined) return `"${bad}" is not a Telegram chat id (digits, may start with -).`;
    const stale = Math.round(raw.staleMinutes ?? 30);
    if (!(stale >= 10 && stale <= 24 * 60)) return "staleMinutes is between 10 and 1440.";
    return { kind: "tg-archive", path, chatIds, staleMinutes: stale };
  }
  return `Unknown probe source "${raw.kind}": wa-db or tg-archive.`;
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

// ----- reading -------------------------------------------------------------

export interface SourceRead {
  /** Highest row seen per chat key (rowid / message_id). */
  max: Record<string, string>;
  /** Incoming rows after the cursor that no run has covered yet. */
  fresh: Array<{ key: string; id: string }>;
  /** Telegram: rows after the cursor dated at or before coveredUntil, per key (highest id). */
  covered: Record<string, string>;
  /** Telegram: the snapshot file the link points at, and its age. */
  snapshot?: { file: string; ageMs: number } | undefined;
  /** Telegram: the snapshot is older than staleMinutes. */
  stale?: boolean | undefined;
}

export interface ReadState {
  cursor: Record<string, string>;
  /** WhatsApp `chat|id` of rows a settled run covered (rewrites get a new rowid). */
  seen: ReadonlySet<string>;
  /** Telegram rows dated at or before this were read by a settled run. */
  coveredUntil: string | null;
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
  const since = Math.floor((now - WA_RECENT_MS) / 1000);
  const after = s.jids
    .map((j) => `(chat_jid = ${q(j)} AND rowid > ${markOf(st.cursor, chatKey(s, j))})`)
    .join(" OR ");
  const rows = await sql(
    s.path,
    `SELECT 'max' AS k, chat_jid AS c, max(rowid) AS r, NULL AS id FROM messages WHERE chat_jid IN (${inList}) GROUP BY chat_jid
     UNION ALL SELECT * FROM (SELECT 'new', chat_jid, rowid, id FROM messages
       WHERE (${after}) AND is_from_me = 0 AND CAST(strftime('%s', timestamp) AS INTEGER) > ${since}
       ORDER BY rowid LIMIT ${MAX_ROWS})`,
  );
  const out: SourceRead = { max: {}, fresh: [], covered: {} };
  for (const row of rows) {
    const key = chatKey(s, String(row.c));
    if (row.k === "max") out.max[key] = String(row.r);
    else if (!st.seen.has(`${row.c}|${row.id}`)) out.fresh.push({ key, id: `${row.c}|${row.id}` });
  }
  return out;
}

async function readTg(
  s: TgSource,
  st: ReadState,
  now: number,
  sql: SqlRunner,
): Promise<SourceRead> {
  for (const c of s.chatIds) if (!CHAT_ID.test(c)) throw new Error("a stored chat id is not valid");
  const file = await realpath(s.path);
  const ageMs = now - (await stat(file)).mtimeMs;
  const after = s.chatIds
    .map((c) => `(chat_id = ${c} AND message_id > ${markOf(st.cursor, chatKey(s, c))})`)
    .join(" OR ");
  const rows = await sql(
    file,
    `SELECT 'max' AS k, chat_id AS c, max(message_id) AS r, NULL AS d FROM messages WHERE chat_id IN (${s.chatIds.join(",")}) GROUP BY chat_id
     UNION ALL SELECT * FROM (SELECT 'new', chat_id, message_id, message_date FROM messages
       WHERE (${after}) AND coalesce(is_outgoing, 0) = 0 ORDER BY message_id LIMIT ${MAX_ROWS})`,
  );
  const until = st.coveredUntil ? Date.parse(st.coveredUntil) : Number.NEGATIVE_INFINITY;
  const out: SourceRead = {
    max: {},
    fresh: [],
    covered: {},
    snapshot: { file, ageMs },
    stale: ageMs > s.staleMinutes * 60_000,
  };
  for (const row of rows) {
    const key = chatKey(s, String(row.c));
    if (row.k === "max") {
      out.max[key] = String(row.r);
      continue;
    }
    const at = Date.parse(String(row.d));
    // Read ahead by the run through Telegram MCP before the archive had it.
    if (Number.isFinite(at) && at <= until) {
      const prev = Number(out.covered[key] ?? 0);
      out.covered[key] = String(Math.max(prev, Number(row.r)));
    } else out.fresh.push({ key, id: `${row.c}|${row.r}` });
  }
  return out;
}

export function readSource(
  s: ProbeSource,
  st: ReadState,
  now: number,
  sql: SqlRunner = sqliteJson,
): Promise<SourceRead> {
  return s.kind === "wa-db" ? readWa(s, st, now, sql) : readTg(s, st, now, sql);
}

/** Chat names for the save echo and the run's payload; empty when not found. */
export async function chatNames(
  s: ProbeSource,
  sql: SqlRunner = sqliteJson,
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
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
