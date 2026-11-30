// Probe sources on synthetic databases: no real chat data is ever read here.
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tgArchive, waDb } from "./probe-fixtures.ts";
import { checkSource, readSource, type TgSource, type WaSource } from "./probe-sources.ts";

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
