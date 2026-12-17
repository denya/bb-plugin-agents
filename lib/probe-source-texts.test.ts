// AGT-354: the source adapters' text reads for the classifier. Synthetic stores only.
import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tgArchive, waDb } from "./probe-fixtures.ts";
import {
  GMAIL_TEXT_MAX,
  type GwsRunner,
  readGmailTexts,
  readTgTexts,
  readWaTexts,
  senderLabel,
  sqliteJson,
} from "./probe-sources.ts";

const GROUP = "120363000000000001@g.us";
const DIRECT = "34600000009@s.whatsapp.net";

test("WhatsApp texts: no JID or number leaves; members by alias; media-only rows still count", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wa354-"));
  const wa = await waDb(dir);
  wa.db.run("INSERT INTO chats VALUES (?, 'Family', NULL), (?, '+34 600 000 009', NULL)", [
    GROUP,
    DIRECT,
  ]);
  const put = (
    id: string,
    chat: string,
    sender: string,
    text: string | null,
    mine = 0,
    media: string | null = null,
  ) =>
    wa.db.run(
      "INSERT INTO messages (id, chat_jid, sender, content, timestamp, is_from_me, media_type) VALUES (?, ?, ?, ?, '2026-11-30 10:00:00+00:00', ?, ?)",
      [id, chat, sender, text, mine, media],
    );
  put("A1", GROUP, "34600000001", "hola");
  put("A2", GROUP, "34600000002", "qué tal");
  put("A3", GROUP, "34600000001", null, 0, "image");
  put("B1", DIRECT, DIRECT, "hi");
  put("B2", DIRECT, "", "ok", 1);
  const s = { kind: "wa-db" as const, path: wa.path, jids: [GROUP, DIRECT] };
  const rows = await readWaTexts(
    s,
    [
      `${GROUP}|A1`,
      `${GROUP}|A2`,
      `${GROUP}|A3`,
      `${DIRECT}|B1`,
      `${DIRECT}|B2`,
      `${GROUP}|x' OR 1=1 --`,
      `other@g.us|A1`,
    ],
    sqliteJson,
  );
  expect(rows.map((r) => [r.id.split("|")[1], r.chat, r.from, r.text, r.out])).toEqual([
    ["A1", "Family", "member 1", "hola", false],
    ["A2", "Family", "member 2", "qué tal", false],
    ["A3", "Family", "member 1", "[image]", false],
    ["B1", "a WhatsApp chat", "the contact", "hi", false],
    ["B2", "a WhatsApp chat", "the user", "ok", true],
  ]);
  const shown = JSON.stringify(rows.map(({ id: _, ...r }) => r));
  expect(shown).not.toMatch(/346000|@s\.whatsapp|@g\.us/);
});

test("Telegram texts: more than 30 ids are read in chunks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tg354-"));
  const tg = await tgArchive(dir);
  for (let i = 1; i <= 75; i++) tg.add(100, i, Date.parse("2026-11-30T10:00:00Z"), 0, `m${i}`);
  const rows = await readTgTexts(
    { kind: "tg-archive", path: tg.path, chatIds: ["100"], staleMinutes: 30 },
    Array.from({ length: 75 }, (_, i) => `100|${i + 1}`),
    sqliteJson,
  );
  expect(rows).toHaveLength(75);
});

test("Gmail texts: From, Subject and snippet only, never a body; no mailbox names; at most 10", async () => {
  const asked: string[][] = [];
  const run: GwsRunner = async (args) => {
    asked.push(args);
    const p = JSON.parse(args[args.indexOf("--params") + 1] as string);
    return {
      exit: 0,
      json: {
        id: p.id,
        internalDate: "1764496800000",
        snippet: "Your bill of 42 EUR is due",
        payload: {
          headers: [
            {
              name: "From",
              value:
                p.id === "abc123"
                  ? '"Bank Example" <no-reply@bank.example.com>'
                  : "billing@shop.example.com",
            },
            { name: "Subject", value: "Bill" },
          ],
        },
      },
    };
  };
  const rows = await readGmailTexts(["gmail|abc123", "gmail|def456", "gmail|NOT-HEX"], run);
  expect(rows.map((r) => [r.id, r.from, r.text])).toEqual([
    ["gmail|abc123", "Bank Example", "Subject: Bill. Your bill of 42 EUR is due"],
    ["gmail|def456", "someone at shop.example.com", "Subject: Bill. Your bill of 42 EUR is due"],
  ]);
  // AGT-578: Gmail leaves the snippet out of «metadata». The field mask keeps the body at Google.
  for (const args of asked)
    expect(JSON.parse(args[args.indexOf("--params") + 1] as string)).toMatchObject({
      format: "full",
      fields: "id,internalDate,snippet,payload/headers",
    });
  await expect(
    readGmailTexts(
      Array.from(
        { length: GMAIL_TEXT_MAX + 1 },
        (_, i) => `gmail|abc${String(i).padStart(3, "0")}`,
      ),
      run,
    ),
  ).rejects.toThrow();
  expect(senderLabel("x@y.example.org")).toBe("someone at y.example.org");
});

test("AGT-578: a Gmail answer without a snippet is a failed read; an empty snippet is a mail", async () => {
  const read = (snippet?: string) =>
    readGmailTexts(["gmail|abc123"], async () => ({
      exit: 0,
      json: {
        id: "abc123",
        internalDate: "1764496800000",
        payload: { headers: [{ name: "Subject", value: "Re: 15 min call" }] },
        ...(snippet === undefined ? {} : { snippet }),
      },
    }));
  await expect(read()).rejects.toMatchObject({ kind: "transient" });
  expect((await read(""))[0]?.text).toBe("Subject: Re: 15 min call.");
});
