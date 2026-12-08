// Synthetic WhatsApp and Telegram stores for probe tests: no real chat data.
import { Database } from "bun:sqlite";
import { mkdir, symlink, utimes } from "node:fs/promises";
import { join } from "node:path";

import { pushInbox } from "./inbox.ts";
import type { SqlRunner } from "./probe-sources.ts";
import { setProbeApproval, sweepProbes } from "./probes.ts";
import { bindProbe } from "./routines.ts";
import type { Runtime } from "./runtime.ts";

/** Direct read-only bun:sqlite SqlRunner to avoid sqlite3 subprocess overhead in orchestration tests. */
export function fastSql(): SqlRunner {
  return async (path, sql) => {
    const db = new Database(path, { readonly: true });
    try {
      db.run("PRAGMA busy_timeout = 1000");
      return db.query(sql).all() as Array<Record<string, unknown>>;
    } finally {
      db.close();
    }
  };
}

export const fixtureTrigger = {
  rules: ["Any new fixture message"],
  mode: "on" as const,
  model: "codex/w",
};

export function fixtureClassifier(rt: Runtime) {
  rt.classify = async () => ({
    text: '{"decision":"run","why":"fixture match","evidence":[{"id":"m1","rule":1}]}',
    model: "fixture",
    ms: 1,
  });
}

export async function fixtureProbeRun(rt: Runtime, id: string, at: number, body: string) {
  fixtureClassifier(rt);
  const name = "fixture-probe";
  await bindProbe(
    rt,
    "s",
    {
      routine: id,
      probe: { trigger: fixtureTrigger, sources: [{ kind: "inbox", name }], everyMinutes: 1 },
    },
    at - 240_000,
  );
  await setProbeApproval(rt, "s", id, true, "all", at - 240_000);
  await pushInbox(
    rt.store.root,
    name,
    JSON.stringify({ key: "fixture-event", text: body }),
    at - 180_000,
  );
  await sweepProbes(rt, at);
}

export const BUYER_A = "34600000001@s.whatsapp.net";
export const BUYER_B = "34600000002@s.whatsapp.net";

/** `2026-11-30 18:42:32+01:00`, as the WhatsApp bridge writes it. */
const waTime = (ms: number) => {
  const d = new Date(ms + 3_600_000).toISOString();
  return `${d.slice(0, 10)} ${d.slice(11, 19)}+01:00`;
};

export async function waDb(dir: string) {
  await mkdir(dir, { recursive: true });
  const path = join(dir, "messages.db");
  const db = new Database(path);
  db.run("CREATE TABLE chats (jid TEXT PRIMARY KEY, name TEXT, last_message_time TIMESTAMP)");
  db.run(`CREATE TABLE messages (id TEXT, chat_jid TEXT, sender TEXT, content TEXT,
    timestamp TIMESTAMP, is_from_me BOOLEAN, media_type TEXT, PRIMARY KEY (id, chat_jid))`);
  db.run("INSERT INTO chats VALUES (?, 'Buyer One', NULL), (?, 'Buyer Two', NULL)", [
    BUYER_A,
    BUYER_B,
  ]);
  const add = (id: string, chat: string, at: number, mine = 0) =>
    db.run(
      "INSERT OR REPLACE INTO messages (id, chat_jid, sender, content, timestamp, is_from_me) VALUES (?, ?, 'x', 'synthetic', ?, ?)",
      [id, chat, waTime(at), mine],
    );
  return { path, db, add };
}

export async function tgArchive(root: string, account = "tg-archive") {
  const dir = join(root, account, "imported");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "messages-snapshot.db");
  const db = new Database(file);
  db.run(`CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, message_id INTEGER NOT NULL,
    chat_id INTEGER NOT NULL, message_text TEXT, message_date TEXT NOT NULL, chat_title TEXT, sender_name TEXT,
    is_outgoing INTEGER DEFAULT 0, chat_type TEXT DEFAULT 'dm', UNIQUE(chat_id, message_id))`);
  db.run("CREATE TABLE sync_state (chat_id INTEGER PRIMARY KEY, chat_type TEXT)");
  const link = join(dir, "latest.db");
  await symlink(file, link);
  const add = (chat: number, mid: number, at: number, out = 0, text = "synthetic") => {
    const kind = chat > 0 ? "dm" : "group";
    db.run(
      "INSERT INTO messages (message_id, chat_id, message_text, message_date, chat_title, sender_name, is_outgoing, chat_type) VALUES (?, ?, ?, ?, 'Buyer TG', 'Buyer', ?, ?)",
      [mid, chat, text, new Date(at).toISOString().replace(".000Z", "+00:00"), out, kind],
    );
    db.run("INSERT OR REPLACE INTO sync_state VALUES (?, ?)", [chat, kind]);
  };
  const touch = (ms: number) => utimes(file, ms / 1000, ms / 1000);
  return { path: link, file, db, add, touch };
}
