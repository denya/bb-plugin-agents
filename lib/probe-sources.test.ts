// Probe sources on synthetic databases: no real chat data is ever read here.
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tgArchive, waDb } from "./probe-fixtures.ts";
import {
  checkSource,
  maxMark,
  parseBigMark,
  readSource,
  type TgSource,
  type WaSource,
} from "./probe-sources.ts";
import { validKeys } from "./probes.ts";

const NOW = Date.parse("2026-11-30T18:00:00Z");
const A = "34600000001@s.whatsapp.net";
const B = "34600000002@s.whatsapp.net";
const GROUP = "34600000003-1600000000@g.us";

const fresh = (
  cursor: Record<string, string> = {},
  seen: string[] = [],
  coveredUntil: string | null = null,
) => ({
  cursor,
  seen: new Set(seen),
  coveredUntil,
});

describe("checkSource", () => {
  const settings = {
    whatsappMessagesDb: "/data/wa/messages.db",
    telegramArchives: "/Users/x/tg-archive-data*/imported/latest.db",
  };
  test("WhatsApp: only messages.db at the configured path, valid JIDs", () => {
    expect(checkSource({ kind: "wa-db", jids: [A, GROUP] }, settings)).toEqual({
      kind: "wa-db",
      path: "/data/wa/messages.db",
      jids: [A, GROUP],
    });
    expect(
      checkSource({ kind: "wa-db", path: "/data/wa/whatsapp.db", jids: [A] }, settings),
    ).toMatch(/reads only/);
    expect(checkSource({ kind: "wa-db", jids: ["x' OR 1=1 --"] }, settings)).toMatch(
      /not a WhatsApp JID/,
    );
    expect(checkSource({ kind: "wa-db", jids: [] }, settings)).toMatch(/at least one/);
    expect(checkSource({ kind: "wa-db", jids: [""] }, settings)).toMatch(/not a WhatsApp JID/);
  });
  test("Telegram: only an imported/latest.db matching a configured archive; numeric chat ids", () => {
    const ok = checkSource(
      {
        kind: "tg-archive",
        path: "/Users/x/tg-archive-data-second/imported/latest.db",
        chatIds: [123, "-100200"],
      },
      settings,
    );
    expect(ok).toMatchObject({ kind: "tg-archive", chatIds: ["123", "-100200"], staleMinutes: 30 });
    expect(
      checkSource(
        { kind: "tg-archive", path: "/Users/x/other/imported/latest.db", chatIds: [1] },
        settings,
      ),
    ).toMatch(/telegramArchives/);
    expect(
      checkSource(
        {
          kind: "tg-archive",
          path: "/Users/x/tg-archive-data/imported/messages-x.db",
          chatIds: [1],
        },
        settings,
      ),
    ).toMatch(/telegramArchives/);
    expect(
      checkSource(
        {
          kind: "tg-archive",
          path: "/Users/x/tg-archive-data/imported/latest.db",
          chatIds: ["1;DROP"],
        },
        settings,
      ),
    ).toMatch(/not a Telegram chat id/);
  });
});

describe("WhatsApp messages.db", () => {
  test("incoming rows after the cursor are fresh; mine, other chats and old back-fill are not", async () => {
    const root = await mkdtemp(join(tmpdir(), "probe-wa-"));
    const wa = await waDb(root);
    wa.add("m1", A, NOW - 60_000);
    wa.add("m2", A, NOW - 50_000, 1);
    const src: WaSource = { kind: "wa-db", path: wa.path, jids: [A, B] };
    const first = await readSource(src, fresh(), NOW);
    expect(first.max).toEqual({ [`wa:${A}`]: "2" });
    expect(first.fresh.map((f) => f.id)).toEqual([`${A}|m1`]);
    const cursor = { [`wa:${A}`]: "2" };
    expect((await readSource(src, fresh(cursor), NOW)).fresh).toEqual([]);
    wa.add("m3", B, NOW - 10_000);
    wa.add("m4", "34699999999@s.whatsapp.net", NOW - 10_000);
    wa.add("old", A, NOW - 3 * 86_400_000); // history sync back-fill: a new rowid, an old date
    const after = await readSource(src, fresh(cursor), NOW);
    expect(after.fresh.map((f) => f.id)).toEqual([`${B}|m3`]);
    expect(after.max[`wa:${A}`]).toBe("5");
  });
  test("a rewritten row (new rowid, same id) that a run covered does not wake again", async () => {
    const root = await mkdtemp(join(tmpdir(), "probe-wa-"));
    const wa = await waDb(root);
    wa.add("m1", A, NOW - 60_000);
    const src: WaSource = { kind: "wa-db", path: wa.path, jids: [A] };
    wa.add("m1", A, NOW - 60_000); // INSERT OR REPLACE: same message, new rowid
    const st = fresh({ [`wa:${A}`]: "1" }, [`${A}|m1`]);
    expect((await readSource(src, st, NOW)).fresh).toEqual([]);
  });
  test("a store without the messages table fails the read", async () => {
    const root = await mkdtemp(join(tmpdir(), "probe-wa-"));
    const path = join(root, "messages.db");
    new Database(path).run("CREATE TABLE other (x)");
    await expect(readSource({ kind: "wa-db", path, jids: [A] }, fresh(), NOW)).rejects.toThrow(
      /messages/,
    );
  });
});

describe("Telegram archive", () => {
  test("per-chat message_id marks; outgoing ignored; rows read ahead by a run are covered", async () => {
    const root = await mkdtemp(join(tmpdir(), "probe-tg-"));
    const tg = await tgArchive(root);
    tg.add(100, 10, NOW - 600_000);
    tg.add(100, 11, NOW - 500_000, 1);
    tg.add(-200, 5, NOW - 400_000);
    await tg.touch(NOW - 60_000);
    const src: TgSource = {
      kind: "tg-archive",
      path: tg.path,
      chatIds: ["100", "-200"],
      staleMinutes: 30,
    };
    const k100 = `tg:${tg.path}:100`;
    const k200 = `tg:${tg.path}:-200`;
    const first = await readSource(src, fresh(), NOW);
    expect(first.max).toEqual({ [k100]: "11", [k200]: "5" });
    expect(first.stale).toBe(false);
    const cursor = { [k100]: "11", [k200]: "5" };
    tg.add(100, 12, NOW - 300_000); // read by the run through MCP before the archive had it
    tg.add(-200, 6, NOW - 30_000);
    const after = await readSource(
      src,
      fresh(cursor, [], new Date(NOW - 120_000).toISOString()),
      NOW,
    );
    expect(after.fresh.map((f) => f.id)).toEqual(["-200|6"]);
    expect(after.covered).toEqual({ [k100]: "12" });
  });
  test("a snapshot older than staleMinutes is stale", async () => {
    const root = await mkdtemp(join(tmpdir(), "probe-tg-"));
    const tg = await tgArchive(root);
    tg.add(1, 1, NOW - 3_600_000);
    await tg.touch(NOW - 45 * 60_000);
    const src: TgSource = { kind: "tg-archive", path: tg.path, chatIds: ["1"], staleMinutes: 30 };
    const r = await readSource(src, fresh(), NOW);
    expect(r.stale).toBe(true);
    expect(r.snapshot?.file).toBe(await realpath(tg.file));
  });
});

test("Telegram resolver limits a list to its bound archive and reports invalid or excess lines", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "probe-lists-"));
  await mkdir(join(agentDir, "lists"));
  const file = join(agentDir, "lists", "include.txt");
  await writeFile(file, "# comments\n100\n200 # other account\nmalformed chat\n");
  const tg = await tgArchive(agentDir, "one");
  const other = await tgArchive(agentDir, "two");
  tg.add(100, 1, NOW);
  tg.add(300, 1, NOW);
  other.add(200, 1, NOW);
  const src: TgSource = {
    kind: "tg-archive",
    path: tg.path,
    chatIds: [],
    staleMinutes: 30,
    chats: { list: "lists/include.txt" },
  };
  const initial = await readSource(src, { ...fresh(), agentDir }, NOW);
  expect(initial.max).toEqual({ [`tg:${tg.path}:100`]: "1" });
  expect(initial.selection).toMatchObject({ chats: ["100"], stale: true });
  const note = initial.selection?.note ?? "";
  expect(note).toContain("1 id(s) absent from this account");
  expect(note).toContain("1 invalid line(s)");
  tg.add(100, 2, NOW);
  const next = await readSource(src, { ...fresh(initial.max), agentDir }, NOW);
  expect(next.fresh.map((f) => f.id)).toEqual(["100|2"]);
  const ids = Array.from({ length: 200 }, (_, i) => String(i + 1000));
  await writeFile(file, [...ids, "100"].join("\n"));
  const capped = await readSource(src, { ...fresh(), agentDir }, NOW);
  expect(capped.selection).toMatchObject({ chats: [], stale: true });
  expect(capped.selection?.note).toContain("list over cap: 200 of 201 read");

  const outside = join(await mkdtemp(join(tmpdir(), "probe-outside-")), "include.txt");
  await writeFile(outside, "100");
  await symlink(outside, join(agentDir, "lists", "escape.txt"));
  const escaped: TgSource = { ...src, chats: { list: "lists/escape.txt" } };
  await expect(readSource(escaped, { ...fresh(), agentDir }, NOW)).rejects.toThrow(/leaves/);
});

test("Telegram private chat selection excludes listed DMs and every group", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "probe-private-"));
  await mkdir(join(agentDir, "lists"));
  const list = join(agentDir, "lists", "excluded.txt");
  await writeFile(list, "200");
  const tg = await tgArchive(agentDir);
  tg.add(100, 1, NOW - 60_000);
  tg.add(200, 1, NOW - 60_000);
  tg.add(-300, 1, NOW - 60_000);
  const src: TgSource = {
    kind: "tg-archive",
    path: tg.path,
    chatIds: [],
    staleMinutes: 30,
    chats: { exclude: "lists/excluded.txt", privateOnly: true },
  };
  const initial = await readSource(src, { ...fresh(), agentDir }, NOW);
  expect(initial.selection).toEqual({ chats: ["100"], note: "1 chat(s) selected", stale: false });
  tg.add(100, 2, NOW + 1000);
  tg.add(200, 2, NOW + 1000);
  tg.add(-300, 2, NOW + 1000);
  tg.add(400, 1, NOW + 1000);
  const next = await readSource(
    src,
    {
      ...fresh(initial.max),
      agentDir,
      lastReadAt: new Date(NOW).toISOString(),
    },
    NOW + 5000,
  );
  expect(next.fresh.map((f) => f.id).sort()).toEqual(["100|2", "400|1"]);
  await writeFile(list, Array.from({ length: 201 }, (_, i) => String(i + 1000)).join("\n"));
  const blocked = await readSource(src, { ...fresh(initial.max), agentDir }, NOW + 5000);
  expect(blocked.selection?.note).toContain("list over cap: 200 of 201 read");
  expect(blocked.fresh).toEqual([]);
});

test("parseBigMark/maxMark compare 20-digit IDs exactly and validKeys admits dynamic TG chats (P1-6)", () => {
  const low = "10000000000000000001";
  const high = "10000000000000000002";
  expect(parseBigMark(high) > parseBigMark(low)).toBe(true);
  expect(maxMark(low, high)).toBe(high);
  expect(parseBigMark("not-a-mark")).toBe(0n);
  const probe = {
    sources: [
      {
        kind: "tg-archive" as const,
        path: "/tmp/tg/latest.db",
        chatIds: [],
        staleMinutes: 30,
        chats: { privateOnly: true as const },
      },
    ],
    cursor: { "tg:/tmp/tg/latest.db:100": "5" },
    names: {},
  };
  expect(validKeys(probe, ["100|6", "999|1", "bad|1"])).toEqual(["100|6"]);
});
