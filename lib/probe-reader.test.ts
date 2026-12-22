import { expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeRuntime } from "./fakes.ts";
import { pushInbox } from "./inbox.ts";
import { BUYER_A, BUYER_B, fastSql, tgArchive, waDb } from "./probe-fixtures.ts";
import {
  confirmedGmailProfile,
  probeHistory,
  type ReaderSubscription,
  readSharedSource,
} from "./probe-reader.ts";
import { GMAIL_KEY, type GwsRunner, inboxRoot, type SqlRunner } from "./probe-sources.ts";
import { Runtime } from "./runtime.ts";

const sqliteJson = fastSql();

const T0 = Date.parse("2026-11-30T00:00:00Z");
const base = () => ({
  cursor: {},
  seen: new Set<string>(),
  coveredUntil: null,
  since: new Date(T0).toISOString(),
});
const noGws: GwsRunner = async () => {
  throw new Error("Unexpected Gmail request");
};

test("one Gmail History pass and one search per predicate feed distinct cursors and native OR filters", async () => {
  const { rt } = await fakeRuntime({});
  let history = 0;
  let nativeSearches = 0;
  let authenticatedMailbox = "test-mailbox@example.invalid";
  const gws: GwsRunner = async (args) => {
    const params = JSON.parse(args.at(-1) ?? "{}");
    if (args.includes("getProfile"))
      return { exit: 0, json: { emailAddress: authenticatedMailbox, historyId: "102" } };
    expect(params.userId).toBe(authenticatedMailbox);
    if (args.includes("history")) {
      history += 1;
      expect(params.startHistoryId).toBe("100");
      return {
        exit: 0,
        json: {
          historyId: "102",
          history: [
            { id: "101", messagesAdded: [{ message: { id: "abc001", labelIds: ["INBOX"] } }] },
            { id: "102", messagesAdded: [{ message: { id: "abc002", labelIds: ["INBOX"] } }] },
          ],
        },
      };
    }
    nativeSearches += 1;
    return {
      exit: 0,
      json: { messages: [{ id: String(params.q).includes("from:") ? "abc001" : "abc002" }] },
    };
  };
  const gmail = { kind: "gmail" as const, from: [], terms: [] };
  const { binding: gmailConnection } = await confirmedGmailProfile(gmail, gws);
  const filter = "test-sender@example.invalid";
  const newer = { ...base(), gmailConnection, cursor: { [GMAIL_KEY]: "101" } };
  const one: ReaderSubscription = {
    source: { kind: "gmail", from: [filter], terms: ["in body"] },
    state: { ...base(), gmailConnection, cursor: { [GMAIL_KEY]: "100" } },
  };
  const two: ReaderSubscription = {
    source: { kind: "gmail", from: [filter], terms: [] },
    state: newer,
  };
  const three: ReaderSubscription = {
    source: { kind: "gmail", from: [], terms: [] },
    state: newer,
  };
  const list = [one, two, three];
  const io = { sql: sqliteJson, gws };
  const [a, b, c] = await Promise.all(list.map((item) => readSharedSource(rt, item, list, T0, io)));
  expect(history).toBe(1);
  expect(nativeSearches).toBe(2);
  expect(a?.fresh.map(({ id }) => id)).toEqual(["gmail|abc001", "gmail|abc002"]);
  expect(b?.fresh).toEqual([]);
  expect(b?.max[GMAIL_KEY]).toBeUndefined(); // Gmail may still be indexing the new event.
  expect(c?.fresh.map(({ id }) => id)).toEqual(["gmail|abc002"]);
  expect(a?.gmailConnection?.mailbox).toBe(authenticatedMailbox);
  if (!a?.gmailConnection) throw new Error("Gmail account not bound");
  const bound = { ...one, state: { ...one.state, gmailConnection: a.gmailConnection } };
  authenticatedMailbox = "other-mailbox@example.invalid";
  await expect(readSharedSource(rt, bound, [bound], T0 + 120_000, io)).rejects.toThrow(
    "Gmail account changed",
  );
  expect(history).toBe(1);
});

test("one WhatsApp scan supplies independent chat and owner filters", async () => {
  const { rt, root } = await fakeRuntime({});
  const wa = await waDb(join(root, "wa"));
  wa.add("first", BUYER_A, T0);
  wa.add("own", BUYER_A, T0, 1);
  wa.add("second", BUYER_B, T0);
  const one: ReaderSubscription = {
    source: { kind: "wa-db", path: wa.path, jids: [BUYER_A] },
    state: base(),
  };
  const two: ReaderSubscription = {
    source: { kind: "wa-db", path: wa.path, jids: [BUYER_A, BUYER_B], includeOwner: true },
    state: { ...base(), cursor: { [`wa:${BUYER_A}`]: "1" } },
  };
  let scans = 0;
  const sql: SqlRunner = (path, query) => {
    if (query.includes("UNION ALL")) scans += 1;
    return sqliteJson(path, query);
  };
  const list = [one, two];
  const io = { sql, gws: noGws };
  const results = await Promise.all(list.map((item) => readSharedSource(rt, item, list, T0, io)));
  expect(scans).toBe(1);
  expect(results.map((result) => result.fresh.map(({ id }) => id.split("|")[1]))).toEqual([
    ["first"],
    ["own", "second"],
  ]);
});

test("one Telegram archive scan feeds different chat subscriptions", async () => {
  const { rt, root } = await fakeRuntime({});
  const tg = await tgArchive(root);
  tg.add(100, 1, T0);
  tg.add(200, 1, T0);
  await tg.touch(T0);
  const list: ReaderSubscription[] = [100, 200].map((chat) => ({
    source: { kind: "tg-archive", path: tg.path, chatIds: [String(chat)], staleMinutes: 30 },
    state: base(),
  }));
  let scans = 0;
  const sql: SqlRunner = (path, query) => {
    if (query.includes("UNION ALL")) scans += 1;
    return sqliteJson(path, query);
  };
  const results = await Promise.all(
    list.map((item) => readSharedSource(rt, item, list, T0, { sql, gws: noGws })),
  );
  expect(scans).toBe(1);
  expect(results.map((result) => result.fresh.map(({ id }) => id))).toEqual([["100|1"], ["200|1"]]);
});

test("private Telegram history pages in either direction without polling or advancing the reader", async () => {
  const { rt, root } = await fakeRuntime({});
  const tg = await tgArchive(root);
  tg.add(-100, 1, T0);
  for (let id = 1; id <= 28; id += 1) tg.add(100, id, T0);
  await tg.touch(T0);
  const sub: ReaderSubscription = {
    source: {
      kind: "tg-archive",
      path: tg.path,
      chatIds: [],
      chats: { privateOnly: true },
      staleMinutes: 30,
    },
    state: { ...base(), cursor: { [`tg:${tg.path}:100`]: "0" } },
  };
  await readSharedSource(rt, sub, [sub], T0, { sql: sqliteJson, gws: noGws });
  const latest = await probeHistory(rt, sub.source, undefined, {});
  expect(latest.events[0]).toMatchObject({ seq: 4, id: "100|4" });
  const older = await probeHistory(rt, sub.source, undefined, { before: 4 });
  expect(older.events.map((item) => item.id)).toEqual(["100|1", "100|2", "100|3"]);
  tg.add(100, 29, T0 + 5000);
  const newer = await probeHistory(rt, sub.source, undefined, { after: 3 });
  expect(newer).toEqual(latest);
  expect(newer.highWater).toBe(28);
  expect(sub.state.cursor).toEqual({ [`tg:${tg.path}:100`]: "0" });
});

test("a DM discovered after an archive delay keeps the first post-enrollment event", async () => {
  const { rt, root } = await fakeRuntime({});
  const tg = await tgArchive(root);
  tg.add(100, 1, T0 - 1000);
  await tg.touch(T0);
  const source = {
    kind: "tg-archive" as const,
    path: tg.path,
    chatIds: [],
    chats: { privateOnly: true as const },
    staleMinutes: 30,
  };
  const sub = { source, state: base() };
  const io = { sql: sqliteJson, gws: noGws };
  const head = await readSharedSource(rt, sub, [sub], T0, io, true);
  expect(head.max).toEqual({ [`tg:${tg.path}:100`]: "1" });
  tg.add(200, 1, T0 - 1000);
  tg.add(200, 2, T0 + 1000);
  tg.add(-300, 1, T0 + 1000);
  await tg.touch(T0 + 5000);
  const later = {
    source,
    state: { ...base(), cursor: head.max, lastReadAt: new Date(T0 + 3000).toISOString() },
  };
  const read = await readSharedSource(rt, later, [later], T0 + 5000, io);
  expect(read.fresh.map((item) => item.id)).toEqual(["200|2"]);
});

test("Inbox journal restores source references without copying message text", async () => {
  const { rt, root, store } = await fakeRuntime({});
  inboxRoot.path = root;
  const one: ReaderSubscription = { source: { kind: "inbox", name: "test-forms" }, state: base() };
  const io = { sql: sqliteJson, gws: noGws };
  const firstText = "This is fixture body text.";
  await pushInbox(root, "test-forms", JSON.stringify({ key: "first", text: firstText }), T0);
  const first = await readSharedSource(rt, one, [one], T0, io);
  expect(first.fresh.map(({ id }) => id)).toEqual(["inbox:test-forms|first"]);
  const secondRuntime = new Runtime(rt.bb, store, rt.roles, rt.settings);
  const two: ReaderSubscription = { source: one.source, state: { ...base(), cursor: first.max } };
  await pushInbox(
    root,
    "test-forms",
    JSON.stringify({ key: "second", text: "new fixture" }),
    T0 + 6000,
  );
  const result = await readSharedSource(secondRuntime, two, [one, two], T0 + 6000, io);
  expect(result.fresh.map(({ id }) => id)).toEqual(["inbox:test-forms|second"]);
  const [file] = (await readdir(root)).filter((name) => name.startsWith("probe-reader-"));
  if (!file) throw new Error("No saved source journal");
  const raw = await readFile(join(root, file), "utf8");
  expect(raw).toContain("inbox:test-forms|first");
  expect(raw).not.toContain(firstText);
});

test("an unread retention gap holds the subscriber until the boundary is confirmed", async () => {
  const { rt, root } = await fakeRuntime({});
  inboxRoot.path = root;
  const subscription: ReaderSubscription = {
    source: { kind: "inbox", name: "gap-forms" },
    state: base(),
  };
  const io = { sql: sqliteJson, gws: noGws };
  await pushInbox(
    root,
    "gap-forms",
    JSON.stringify({ key: "first", text: "Fixture message." }),
    T0,
  );
  await readSharedSource(rt, subscription, [subscription], T0, io);
  const later = T0 + 8 * 86400_000;
  await pushInbox(
    root,
    "gap-forms",
    JSON.stringify({ key: "recent", text: "Fixture message." }),
    later,
  );
  await expect(readSharedSource(rt, subscription, [subscription], later, io)).rejects.toThrow(
    "retention gap",
  );
  const confirmed: ReaderSubscription = { ...subscription, state: { ...base(), rebaseGap: true } };
  expect(await readSharedSource(rt, confirmed, [confirmed], later, io)).toMatchObject({
    retentionGap: true,
    fresh: [expect.objectContaining({ id: "inbox:gap-forms|recent" })],
    max: { "inbox:gap-forms": String(later) },
  });
});

test("Gmail history expiry captures a fresh boundary before a recovering search", async () => {
  const { rt } = await fakeRuntime({});
  const calls: string[] = [];
  const gws: GwsRunner = async (args) => {
    if (args.includes("getProfile")) {
      calls.push("profile");
      return { exit: 0, json: { emailAddress: "recovery@example.invalid", historyId: "110" } };
    }
    if (args.includes("history")) {
      calls.push("history");
      return { exit: 1, json: { error: { code: 404 } } };
    }
    calls.push("search");
    const params = JSON.parse(args.at(-1) ?? "{}");
    expect(params.q).toContain("in:inbox");
    return { exit: 0, json: { messages: [{ id: "cafe1234" }, { id: "cafe1234" }] } };
  };
  const source = { kind: "gmail" as const, from: [], terms: [] };
  const { binding: gmailConnection } = await confirmedGmailProfile(source, gws);
  calls.length = 0;
  const sub: ReaderSubscription = {
    source,
    state: { ...base(), gmailConnection, cursor: { [GMAIL_KEY]: "90" } },
  };
  const recovered = await readSharedSource(rt, sub, [sub], T0 + 60_000, { gws, sql: sqliteJson });
  expect(recovered.fresh.map(({ id, mark }) => [id, mark])).toEqual([["gmail|cafe1234", "110"]]);
  expect(recovered.max[GMAIL_KEY]).toBe("110");
  expect(calls).toEqual(["profile", "history", "profile", "search"]);
});

test("the archive reader replays a verified evicted page once for two slow subscriptions", async () => {
  const { rt, root } = await fakeRuntime({});
  const tg = await tgArchive(root);
  tg.add(100, 1, T0);
  tg.add(100, 2, T0);
  const source = { kind: "tg-archive" as const, path: tg.path, chatIds: ["100"], staleMinutes: 30 };
  const chat = `tg:${tg.path}:100`;
  const behind = { source, state: base() };
  const partlyRead = { source, state: { ...base(), cursor: { [chat]: "1" } } };
  const current = { source, state: { ...base(), cursor: { [chat]: "2" } } };
  const peers = [behind, partlyRead, current];
  let scans = 0;
  const sql: SqlRunner = (path, query) => {
    if (query.includes("UNION ALL")) scans += 1;
    return sqliteJson(path, query);
  };
  const io = { sql, gws: noGws };
  await readSharedSource(rt, behind, peers, T0, io);
  const later = T0 + 8 * 86400_000;
  tg.add(100, 3, later);
  await tg.touch(later);
  const results = await Promise.all(
    peers.map((peer) => readSharedSource(rt, peer, peers, later, io)),
  );
  expect(scans).toBe(3); // Initial read, one new head and one replay shared by both subscribers.
  expect(results.map((result) => result.fresh.map(({ id }) => id))).toEqual([
    ["100|1", "100|2", "100|3"],
    ["100|2", "100|3"],
    ["100|3"],
  ]);
});

test("replay of a pruned Telegram edit keeps its original version and edit watermark", async () => {
  const { rt, root } = await fakeRuntime({});
  const tg = await tgArchive(root);
  tg.db.run("ALTER TABLE messages ADD COLUMN edit_date TEXT");
  tg.add(100, 1, T0 - 20_000);
  tg.db.run("UPDATE messages SET edit_date = ? WHERE message_id = 1", [new Date(T0).toISOString()]);
  const key = `tg:${tg.path}:100`;
  const source = { kind: "tg-archive" as const, path: tg.path, chatIds: ["100"], staleMinutes: 30 };
  const subscriber = {
    source,
    state: {
      ...base(),
      cursor: { [key]: "1" },
      editMark: { [key]: new Date(T0 - 1000).toISOString() },
    },
  };
  const io = { sql: sqliteJson, gws: noGws };
  const first = await readSharedSource(rt, subscriber, [subscriber], T0, io);
  expect(first.fresh.map(({ id, v }) => [id, v])).toEqual([["100|1", T0]]);
  const later = T0 + 8 * 86400_000;
  await tg.touch(later);
  const replay = await readSharedSource(rt, subscriber, [subscriber], later, io);
  expect(replay.fresh.map(({ id, v }) => [id, v])).toEqual([["100|1", T0]]);
  expect(replay.editMax).toEqual({ [key]: `${new Date(T0).toISOString()}|1` });
});

test("WhatsApp replays the proven rowid page after the ordinary lookback expires", async () => {
  const { rt, root } = await fakeRuntime({});
  const wa = await waDb(join(root, "wa"));
  wa.add("archived", BUYER_A, T0);
  const source = { kind: "wa-db" as const, path: wa.path, jids: [BUYER_A] };
  const subscriber = { source, state: base() };
  const io = { sql: sqliteJson, gws: noGws };
  const first = await readSharedSource(rt, subscriber, [subscriber], T0, io);
  expect(first.fresh.map(({ id }) => id)).toEqual([`${BUYER_A}|archived`]);
  const later = T0 + 8 * 86400_000;
  wa.add("fresh", BUYER_A, later);
  const replay = await readSharedSource(rt, subscriber, [subscriber], later, io);
  expect(replay.fresh.map(({ id }) => id)).toEqual([`${BUYER_A}|archived`, `${BUYER_A}|fresh`]);
  expect(replay.max).toEqual({ [`wa:${BUYER_A}`]: "2" });
});

test("WhatsApp replay uses each original page's time filter even with older rows between its IDs", async () => {
  const { rt, root } = await fakeRuntime({});
  const wa = await waDb(join(root, "wa"));
  wa.add("first", BUYER_A, T0);
  wa.add("too-old", BUYER_A, T0 - 2 * 86400_000);
  wa.add("third", BUYER_A, T0);
  const source = { kind: "wa-db" as const, path: wa.path, jids: [BUYER_A] };
  const subscriber = { source, state: base() };
  const io = { sql: sqliteJson, gws: noGws };
  const ids = (read: Awaited<ReturnType<typeof readSharedSource>>) =>
    read.fresh.map(({ id }) => id.split("|")[1]);
  const first = await readSharedSource(rt, subscriber, [subscriber], T0, io);
  expect(ids(first)).toEqual(["first", "third"]);

  const secondReadAt = T0 + 2 * 86400_000;
  wa.add("late-old", BUYER_A, T0);
  wa.add("fifth", BUYER_A, secondReadAt);
  await readSharedSource(rt, subscriber, [subscriber], secondReadAt, io);

  const replayAt = T0 + 10 * 86400_000;
  wa.add("new", BUYER_A, replayAt);
  const replay = await readSharedSource(rt, subscriber, [subscriber], replayAt, io);
  expect(ids(replay)).toEqual(["first", "third"]);
  expect(replay.max).toEqual({ [`wa:${BUYER_A}`]: "3" });
  expect(replay.more).toBe(true);
  const following = { source, state: { ...base(), cursor: replay.max } };
  const next = await readSharedSource(rt, following, [following], replayAt + 1000, io);
  expect(ids(next)).toEqual(["fifth", "new"]);
  expect(next.max).toEqual({ [`wa:${BUYER_A}`]: "6" });
});

test("R10: corrupt or invalid-schema probe-reader state is quarantined aside without crashing", async () => {
  const { rt, root } = await fakeRuntime({});
  const inbox = {
    source: { kind: "inbox" as const, name: "alerts" },
    state: base(),
  };
  const first = await readSharedSource(rt, inbox, [inbox], T0, { sql: sqliteJson, gws: noGws });
  expect(first.fresh).toEqual([]);
  const files = await readdir(root);
  const stateName = files.find((f) => f.startsWith("probe-reader-") && f.endsWith(".json"));
  expect(stateName).toBeDefined();
  const statePath = join(root, stateName as string);
  await writeFile(statePath, "{corrupt json");
  const recovered = await probeHistory(rt, inbox.source, undefined, {});
  expect(recovered.events).toEqual([]);
  expect((await readdir(root)).some((f) => f.includes(".json.broken-"))).toBe(true);
});

const DAY_MS = 86400_000;
/** A Telegram archive whose journal has already dropped the first message of every chat. */
async function prunedArchive(chats: number[]) {
  const { rt, root } = await fakeRuntime({});
  const tg = await tgArchive(root);
  const key = (chat: number) => `tg:${tg.path}:${chat}`;
  for (const chat of chats) tg.add(chat, 1, T0);
  const io = { sql: sqliteJson, gws: noGws };
  const fixed: ReaderSubscription = {
    source: { kind: "tg-archive", path: tg.path, chatIds: chats.map(String), staleMinutes: 30 },
    state: base(),
  };
  await readSharedSource(rt, fixed, [fixed], T0, io);
  const later = T0 + 8 * DAY_MS;
  for (const chat of chats) tg.add(chat, 2, later);
  await tg.touch(later);
  return { rt, tg, io, key, later, fixed };
}
const dynamic = (path: string): ReaderSubscription["source"] => ({
  kind: "tg-archive",
  path,
  chatIds: [],
  chats: { privateOnly: true },
  staleMinutes: 30,
});

test("AGT-602: a chat that joins a dynamic list after its history left the journal does not stop the archive", async () => {
  const { rt, root } = await fakeRuntime({});
  const tg = await tgArchive(root);
  tg.db.run("ALTER TABLE messages ADD COLUMN edit_date TEXT");
  const key = (chat: number) => `tg:${tg.path}:${chat}`;
  const io = { sql: sqliteJson, gws: noGws };
  for (const chat of [100, 200]) for (const id of [1, 2]) tg.add(chat, id, T0);
  tg.db.run("UPDATE messages SET edit_date = ? WHERE message_id = 1", [new Date(T0).toISOString()]);
  // Another probe watched both chats from message 1 on, so the journal cannot replay from 0.
  const marks = <T>(value: T) => ({ [key(100)]: value, [key(200)]: value });
  const other: ReaderSubscription = {
    source: { kind: "tg-archive", path: tg.path, chatIds: ["100", "200"], staleMinutes: 30 },
    state: {
      ...base(),
      cursor: marks("1"),
      editMark: marks(new Date(T0 - 1000).toISOString()),
    },
  };
  await readSharedSource(rt, other, [other], T0, io);
  const later = T0 + 8 * DAY_MS;
  for (const chat of [100, 200]) tg.add(chat, 3, later);
  await tg.touch(later);
  // Chat 200 is behind and must be replayed; chat 100 has no cursor in this probe yet.
  const sub: ReaderSubscription = {
    source: dynamic(tg.path),
    state: {
      ...base(),
      cursor: { [key(200)]: "1" },
      editMark: { [key(200)]: `${new Date(T0).toISOString()}|1` },
    },
  };
  const before = structuredClone(sub.state);
  const read = await readSharedSource(rt, sub, [other, sub], later, io);
  expect(read.fresh.map(({ id }) => id).sort()).toEqual(["100|3", "200|2", "200|3"]);
  expect(read.max).toEqual(marks("3"));
  expect(read.held).toBeUndefined();
  expect(sub.state).toEqual(before);
});

test("AGT-602: a real loss in one chat holds that chat only and keeps its cursor", async () => {
  const { rt, tg, io, key, later, fixed } = await prunedArchive([100, 200]);
  // The archive no longer has the message the journal dropped, so its page cannot be proven.
  tg.db.run("DELETE FROM messages WHERE chat_id = 100 AND message_id = 1");
  const sub: ReaderSubscription = {
    source: dynamic(tg.path),
    state: { ...base(), cursor: { [key(100)]: "0", [key(200)]: "1" } },
  };
  for (const at of [later, later + 2000]) {
    const read = await readSharedSource(rt, sub, [fixed, sub], at, io);
    expect(read.fresh.map(({ id }) => id)).toEqual(["200|2"]);
    expect(read.max).toEqual({ [key(200)]: "2" });
    expect(read.held).toBe(1);
    expect(read.more).toBeUndefined(); // No minute-by-minute retry of a page that is gone.
  }
});

test("AGT-602: a subscriber behind in more than four chats catches up, even past chats it cannot replay", async () => {
  const chats = Array.from({ length: 12 }, (_, index) => 100 + index);
  const { rt, tg, io, key, later, fixed } = await prunedArchive(chats);
  const gone = chats.slice(0, 5);
  tg.db.run(`DELETE FROM messages WHERE message_id = 1 AND chat_id IN (${gone.join(",")})`);
  const cursor: Record<string, string> = Object.fromEntries(chats.map((c) => [key(c), "0"]));
  const got: string[] = [];
  let passes = 0;
  for (let more = true; more && passes < 10; passes += 1) {
    const sub: ReaderSubscription = {
      source: dynamic(tg.path),
      state: { ...base(), cursor: { ...cursor } },
    };
    // The other subscriber is as far behind and must not use up this one's pages.
    const read = await readSharedSource(rt, sub, [fixed, sub], later + passes * 60_000, io);
    got.push(...read.fresh.map(({ id }) => id));
    Object.assign(cursor, read.max);
    more = read.more === true;
  }
  const alive = chats.slice(5);
  expect(got.sort()).toEqual(alive.flatMap((chat) => [`${chat}|1`, `${chat}|2`]).sort());
  for (const chat of alive) expect(cursor[key(chat)]).toBe("2");
  for (const chat of gone) expect(cursor[key(chat)]).toBe("0");
  expect(passes).toBeLessThanOrEqual(4);
});

test("AGT-602: a chat without a mark on a dynamic list still gets the pages the journal can prove from its start", async () => {
  for (const edit of [false, true]) {
    const { rt, root } = await fakeRuntime({});
    const tg = await tgArchive(root);
    tg.db.run("ALTER TABLE messages ADD COLUMN edit_date TEXT");
    const key = `tg:${tg.path}:100`;
    const io = { sql: sqliteJson, gws: noGws };
    tg.add(100, 1, T0 + 1000);
    if (edit) tg.db.run("UPDATE messages SET edit_date = ?", [new Date(T0 + 2000).toISOString()]);
    const state = { ...base(), cursor: edit ? { [key]: "1" } : {} };
    const fixed: ReaderSubscription = {
      source: { kind: "tg-archive", path: tg.path, chatIds: ["100"], staleMinutes: 30 },
      state: { ...state, editMark: edit ? { [key]: new Date(0).toISOString() } : {} },
    };
    const sub: ReaderSubscription = { source: dynamic(tg.path), state };
    // Only the other probe reads while this one is down, and the journal drops message 1.
    await readSharedSource(rt, fixed, [fixed, sub], T0 + 5000, io);
    const later = T0 + 8 * DAY_MS;
    tg.add(100, 2, later);
    await tg.touch(later);
    const read = await readSharedSource(rt, sub, [fixed, sub], later, io);
    expect(read.fresh.map(({ id, editOf }) => [id, !!editOf]).sort()).toEqual([
      ["100|1", edit],
      ["100|2", false],
    ]);
    expect(read.max).toEqual({ [key]: "2" });
  }
});

test("AGT-602: a chat new to a list is not held by an edit page when its messages cannot be proven", async () => {
  const { rt, root } = await fakeRuntime({});
  const tg = await tgArchive(root);
  tg.db.run("ALTER TABLE messages ADD COLUMN edit_date TEXT");
  const key = `tg:${tg.path}:100`;
  const io = { sql: sqliteJson, gws: noGws };
  for (const id of [1, 2]) tg.add(100, id, T0 + 1000);
  tg.db.run("UPDATE messages SET edit_date = ? WHERE message_id = 1", [
    new Date(T0 + 2000).toISOString(),
  ]);
  // The journal starts at message 1 but at the first edit, and loses both.
  const other: ReaderSubscription = {
    source: { kind: "tg-archive", path: tg.path, chatIds: ["100"], staleMinutes: 30 },
    state: { ...base(), cursor: { [key]: "1" }, editMark: { [key]: new Date(0).toISOString() } },
  };
  await readSharedSource(rt, other, [other], T0 + 5000, io);
  const later = T0 + 8 * DAY_MS;
  tg.add(100, 3, later);
  // The edited row is gone, so the edit page could never be restored.
  tg.db.run("DELETE FROM messages WHERE message_id = 1");
  await tg.touch(later);
  const sub: ReaderSubscription = { source: dynamic(tg.path), state: base() };
  const read = await readSharedSource(rt, sub, [other, sub], later, io);
  expect(read.held).toBeUndefined();
  expect(read.fresh.map(({ id }) => id)).toEqual(["100|3"]);
});

test("AGT-602: a restorable edit reaches a chat without a mark, and its unproven messages stay held", async () => {
  const { rt, root } = await fakeRuntime({});
  const tg = await tgArchive(root);
  tg.db.run("ALTER TABLE messages ADD COLUMN edit_date TEXT");
  const key = `tg:${tg.path}:100`;
  const edited = new Date(T0 + 2000).toISOString();
  for (const id of [1, 2]) tg.add(100, id, T0 + 1000);
  tg.db.run("UPDATE messages SET edit_date = ? WHERE message_id = 1", [edited]);
  // As in the test above, but the edited row is still in the archive.
  const other: ReaderSubscription = {
    source: { kind: "tg-archive", path: tg.path, chatIds: ["100"], staleMinutes: 30 },
    state: { ...base(), cursor: { [key]: "1" }, editMark: { [key]: new Date(0).toISOString() } },
  };
  const io = { sql: sqliteJson, gws: noGws };
  await readSharedSource(rt, other, [other], T0 + 5000, io);
  const later = T0 + 8 * DAY_MS;
  tg.add(100, 3, later);
  await tg.touch(later);
  const sub: ReaderSubscription = {
    source: dynamic(tg.path),
    state: { ...base(), editMark: {} },
  };

  // A read that fails for a moment proves nothing: both marks stay.
  let scans = 0;
  const flaky: SqlRunner = async (path, query) => {
    if (query.includes("UNION ALL") && ++scans > 1) throw new Error("database is locked");
    return sqliteJson(path, query);
  };
  await expect(
    readSharedSource(rt, sub, [other, sub], later, { sql: flaky, gws: noGws }),
  ).rejects.toThrow("retention gap");

  const first = await readSharedSource(rt, sub, [other, sub], later + 60_000, io);
  expect(first.fresh.map(({ id, editOf }) => [id, editOf])).toEqual([["100|1", "100|1"]]);
  expect(first.max).toEqual({});
  expect(first.editMax).toEqual({ [key]: `${edited}|1` });
  expect(first.held).toBe(1);

  // The next pass must not take the chat for a new one; new edits still arrive.
  const edited2 = new Date(later + 90_000).toISOString();
  tg.db.run("UPDATE messages SET edit_date = ? WHERE message_id = 2", [edited2]);
  const next = { ...sub, state: { ...sub.state, editMark: { ...first.editMax } } };
  const second = await readSharedSource(rt, next, [other, next], later + 120_000, io);
  expect(second.fresh.map(({ id, editOf }) => [id, editOf])).toEqual([["100|2", "100|2"]]);
  expect(second.max).toEqual({});
  expect(second.held).toBe(1);

  // The owner's confirmed boundary is the way out.
  const confirmed = { ...next, state: { ...next.state, rebaseGap: true as const } };
  const resumed = await readSharedSource(rt, confirmed, [other, confirmed], later + 180_000, io);
  expect(resumed.retentionGap).toBe(true);
  expect(resumed.max).toEqual({ [key]: "3" });
});

test("AGT-602: an edit the probe would not deliver does not hold a chat new to its list", async () => {
  // Made before the probe existed, or the user's own on a probe without their messages.
  for (const [at, out] of [
    [T0 - 3000, 0],
    [T0 + 1000, 1],
  ] as const) {
    const { rt, root } = await fakeRuntime({});
    const tg = await tgArchive(root);
    tg.db.run("ALTER TABLE messages ADD COLUMN edit_date TEXT");
    const key = `tg:${tg.path}:100`;
    const io = { sql: sqliteJson, gws: noGws };
    for (const id of [1, 2]) tg.add(100, id, at, out);
    tg.db.run("UPDATE messages SET edit_date = ? WHERE message_id = 1", [
      new Date(at + 1000).toISOString(),
    ]);
    const other: ReaderSubscription = {
      source: { kind: "tg-archive", path: tg.path, chatIds: ["100"], staleMinutes: 30 },
      state: { ...base(), cursor: { [key]: "1" }, editMark: { [key]: new Date(0).toISOString() } },
    };
    await readSharedSource(rt, other, [other], T0 + 5000, io);
    const later = T0 + 8 * DAY_MS;
    tg.add(100, 3, later);
    await tg.touch(later);
    const sub: ReaderSubscription = { source: dynamic(tg.path), state: base() };
    const read = await readSharedSource(rt, sub, [other, sub], later, io);
    expect(read.held).toBeUndefined();
    expect(read.fresh.map(({ id }) => id)).toEqual(["100|3"]);
    expect(read.max).toEqual({ [key]: "3" });
  }
});

test("AGT-602: a chat without a mark is judged by all its edit pages, not by the first one", async () => {
  // The user's own edits only: nothing to deliver. Or the first edited row is gone, the second is not.
  for (const own of [true, false]) {
    const { rt, root } = await fakeRuntime({});
    const tg = await tgArchive(root);
    tg.db.run("ALTER TABLE messages ADD COLUMN edit_date TEXT");
    const key = `tg:${tg.path}:100`;
    const io = { sql: sqliteJson, gws: noGws };
    for (const id of [1, 2]) tg.add(100, id, T0 + 1000, own ? 1 : 0);
    const edit = (id: number, at: number) =>
      tg.db.run("UPDATE messages SET edit_date = ? WHERE message_id = ?", [
        new Date(at).toISOString(),
        id,
      ]);
    const other: ReaderSubscription = {
      source: { kind: "tg-archive", path: tg.path, chatIds: ["100"], staleMinutes: 30 },
      state: { ...base(), cursor: { [key]: "1" }, editMark: { [key]: new Date(0).toISOString() } },
    };
    // Two edits read a day apart leave the journal a day apart: two pages.
    edit(1, T0 + 2000);
    await readSharedSource(rt, other, [other], T0 + 5000, io);
    edit(2, T0 + DAY_MS);
    await readSharedSource(rt, other, [other], T0 + DAY_MS + 5000, io);
    const current = { ...other, state: { ...other.state, rebaseGap: true as const } };
    await readSharedSource(rt, current, [current], T0 + 7.5 * DAY_MS, io);
    const later = T0 + 9 * DAY_MS;
    tg.add(100, 3, later);
    if (!own) tg.db.run("DELETE FROM messages WHERE message_id = 1");
    await tg.touch(later);
    const sub: ReaderSubscription = { source: dynamic(tg.path), state: base() };
    const read = await readSharedSource(rt, sub, [other, sub], later, io);
    expect(read.fresh.map(({ id }) => id)).toEqual([own ? "100|3" : "100|2"]);
    expect(read.max).toEqual(own ? { [key]: "3" } : {});
    expect(read.held).toBe(own ? undefined : 1);
    expect(read.editMax).toEqual({ [key]: `${new Date(T0 + DAY_MS).toISOString()}|2` });
  }
});

test("AGT-602: a page that lost one row holds a chat without a mark while another of its rows is still there", async () => {
  for (const kind of ["edit", "message", "reaction", "own"]) {
    const { rt, root } = await fakeRuntime({});
    const tg = await tgArchive(root);
    for (const column of ["edit_date TEXT", "raw_json TEXT", "media_type TEXT"])
      tg.db.run(`ALTER TABLE messages ADD COLUMN ${column}`);
    tg.db.run("ALTER TABLE messages ADD COLUMN media_telegram_id INTEGER");
    tg.db.run("CREATE TABLE message_versions (id INTEGER, message_row_id INTEGER, snapshot_json)");
    const key = (chat: number) => `tg:${tg.path}:${chat}`;
    const io = { sql: sqliteJson, gws: noGws };
    const edit = (id: number, at: number, text: string, hidden = false) => {
      // As the archiver does: keep the old row as a version, then write the new one.
      tg.db.run(
        `INSERT INTO message_versions SELECT ?, id, json_object('message_text', message_text,
          'edit_date', edit_date) FROM messages WHERE message_id = ?`,
        [at, id],
      );
      tg.db.run(
        "UPDATE messages SET edit_date = ?, message_text = ?, raw_json = ? WHERE message_id = ?",
        [new Date(at).toISOString(), text, JSON.stringify({ edit_hide: hidden }), id],
      );
    };
    // Message 3 is the one the journal drops without a proof when the edits have one.
    for (const id of [1, 2, 3]) tg.add(100, id, T0 + 1000, kind === "own" ? 1 : 0);
    const messages = kind === "message";
    // The journal can prove one direction from its start and not the other.
    const other: ReaderSubscription = {
      source: {
        kind: "tg-archive",
        path: tg.path,
        chatIds: ["100"],
        staleMinutes: 30,
        includeOwner: true,
      },
      state: {
        ...base(),
        cursor: { [key(100)]: messages ? "0" : "2" },
        editMark: { [key(100)]: new Date(messages ? T0 + 500 : 0).toISOString() },
      },
    };
    if (messages) await readSharedSource(rt, other, [other], T0 + 1500, io);
    edit(1, T0 + 2000, "edited");
    edit(2, T0 + 3000, "edited");
    await readSharedSource(rt, other, [other], T0 + 5000, io);

    // One page holds both rows. A reaction moves the edit of row 2 out of the page.
    tg.db.run("DELETE FROM messages WHERE message_id = 1");
    if (kind === "reaction") edit(2, T0 + DAY_MS, "edited", true);
    const later = T0 + 8 * DAY_MS;
    tg.add(200, 1, later);
    await tg.touch(later);
    const sub: ReaderSubscription = { source: dynamic(tg.path), state: base() };
    for (const at of [later, later + 60_000]) {
      const read = await readSharedSource(rt, sub, [other, sub], at, io);
      expect([kind, read.fresh.map(({ id }) => id)]).toEqual([kind, ["200|1"]]);
      // The user's own row is nothing this probe would deliver, so that chat is just new.
      expect([kind, read.held]).toEqual([kind, kind === "own" ? undefined : 1]);
      expect(key(100) in read.max).toBe(kind === "own");
      expect(key(100) in read.editMax!).toBe(kind === "own");
      expect(read.more).toBeUndefined();
    }
  }
});

test("AGT-602: messages the journal can prove reach a chat without a mark even when its edits cannot be proven", async () => {
  const { rt, root } = await fakeRuntime({});
  const tg = await tgArchive(root);
  tg.db.run("ALTER TABLE messages ADD COLUMN edit_date TEXT");
  const key = `tg:${tg.path}:100`;
  const io = { sql: sqliteJson, gws: noGws };
  for (const id of [1, 2]) tg.add(100, id, T0 + 1000);
  // The other probe already had an edit mark, so the journal's edits start above the epoch.
  const other: ReaderSubscription = {
    source: { kind: "tg-archive", path: tg.path, chatIds: ["100"], staleMinutes: 30 },
    state: {
      ...base(),
      cursor: { [key]: "0" },
      editMark: { [key]: new Date(T0 + 500).toISOString() },
    },
  };
  await readSharedSource(rt, other, [other], T0 + 2000, io);
  tg.db.run("UPDATE messages SET edit_date = ? WHERE message_id = 1", [
    new Date(T0 + 3000).toISOString(),
  ]);
  await readSharedSource(rt, other, [other], T0 + 5000, io);
  const later = T0 + 8 * DAY_MS;
  tg.add(100, 3, later);
  await tg.touch(later);
  const sub: ReaderSubscription = { source: dynamic(tg.path), state: base() };
  const read = await readSharedSource(rt, sub, [other, sub], later, io);
  expect(read.fresh.map(({ id }) => id).sort()).toEqual(["100|1", "100|2", "100|3"]);
  expect(read.max).toEqual({ [key]: "3" });
  // The edits start at the journal's edge: message 1 was just delivered as it stands now.
  expect(read.editMax).toEqual({ [key]: `${new Date(T0 + 3000).toISOString()}|1` });
});

test("AGT-602: pages one subscriber cannot restore do not use up another subscriber's turn", async () => {
  const dead = [100, 101, 102, 103];
  const { rt, tg, io, key, later } = await prunedArchive([...dead, 200]);
  tg.db.run(`DELETE FROM messages WHERE message_id = 1 AND chat_id IN (${dead.join(",")})`);
  const on = (chats: number[]): ReaderSubscription => ({
    source: { kind: "tg-archive", path: tg.path, chatIds: chats.map(String), staleMinutes: 30 },
    state: { ...base(), cursor: Object.fromEntries(chats.map((chat) => [key(chat), "0"])) },
  });
  const stuck = on(dead);
  const live = on([200]);
  const got: string[] = [];
  // The stuck subscriber always calls first, and both share one source turn.
  for (let pass = 0; pass < 3 && !got.length; pass += 1) {
    const at = later + pass * 60_000;
    await readSharedSource(rt, stuck, [stuck, live], at, io).catch(() => null);
    const read = await readSharedSource(rt, live, [stuck, live], at, io).catch(() => null);
    got.push(...(read?.fresh ?? []).map(({ id }) => id));
  }
  expect(got).toEqual(["200|1", "200|2"]);
});
