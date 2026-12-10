// AGT-505: a reaction in Telegram (a hidden edit) starts no probe run; real edits still do.
import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fastSql, tgArchive } from "./probe-fixtures.ts";
import { readSource } from "./probe-sources.ts";

const T0 = Date.parse("2026-11-30T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "+00:00");

async function archive(withVersions: boolean) {
  const tg = await tgArchive(await mkdtemp(join(tmpdir(), "agt505-")));
  for (const col of [
    "edit_date TEXT",
    "raw_json TEXT",
    "media_type TEXT",
    "media_telegram_id INTEGER",
  ])
    tg.db.run(`ALTER TABLE messages ADD COLUMN ${col}`);
  if (withVersions)
    tg.db.run(`CREATE TABLE message_versions (id INTEGER PRIMARY KEY, message_row_id INTEGER NOT NULL,
      version_hash TEXT NOT NULL, snapshot_json TEXT NOT NULL, observed_at TEXT NOT NULL)`);
  const row = (mid: number) =>
    tg.db.query("SELECT * FROM messages WHERE message_id = ?").get(mid) as Record<string, unknown>;
  // As the archiver does: keep the old row as a version, then write the new one.
  const update = (
    mid: number,
    at: number,
    hide: boolean,
    change: { text?: string; media?: number } = {},
  ) => {
    const old = row(mid);
    if (withVersions)
      tg.db.run(
        "INSERT INTO message_versions (message_row_id, version_hash, snapshot_json, observed_at) VALUES (?, ?, ?, ?)",
        [old.id as number, `${mid}-${at}`, JSON.stringify(old), iso(at)],
      );
    tg.db.run(
      `UPDATE messages SET edit_date = ?, raw_json = ?, message_text = coalesce(?, message_text),
        media_type = CASE WHEN ? IS NULL THEN media_type ELSE 'document' END,
        media_telegram_id = coalesce(?, media_telegram_id) WHERE message_id = ?`,
      [
        iso(at),
        JSON.stringify({ edit_hide: hide }),
        change.text ?? null,
        change.media ?? null,
        change.media ?? null,
        mid,
      ],
    );
  };
  return { tg, update };
}

const read = async (path: string, mark: number, sql = fastSql()) => {
  const key = `tg:${path}:100`;
  const r = await readSource(
    { kind: "tg-archive", path, chatIds: ["100"], staleMinutes: 30 },
    {
      cursor: { [key]: "9" },
      seen: new Set(),
      coveredUntil: null,
      editMark: { [key]: new Date(mark).toISOString() },
    },
    T0 + 3_600_000,
    sql,
  );
  return r.fresh.filter((f) => f.editOf).map((f) => f.id);
};

test("a reaction starts nothing; edited text, a replaced file and an edit a reaction covered still count", async () => {
  const { tg, update } = await archive(true);
  for (const mid of [1, 2, 3, 4]) tg.add(100, mid, T0 - 60_000);
  update(1, T0 + 10_000, true); // 👍 only: Telegram hides the edit
  update(2, T0 + 20_000, false, { text: "corrected" }); // a real text edit
  update(3, T0 + 30_000, false, { media: 77 }); // a replaced file
  update(4, T0 + 40_000, false, { text: "edited before the like" });
  update(4, T0 + 50_000, true); // then a like before the probe read
  // Message 5 was edited long ago (before the mark); a like now is still silent.
  tg.add(100, 5, T0 - 120_000);
  update(5, T0 - 30_000, false, { text: "old edit" });
  update(5, T0 + 60_000, true);
  let queries = 0;
  const sql = fastSql();
  const counted: typeof sql = (p, q) => {
    if (q.includes("message_versions")) queries += 1;
    return sql(p, q);
  };
  expect(await read(tg.path, T0, counted)).toEqual(["100|2", "100|3", "100|4"]);
  expect(queries).toBe(1);

  // An archive without versions skips every hidden edit; one without the raw message reads edits as before.
  const bare = await archive(false);
  bare.tg.add(100, 1, T0 - 60_000);
  bare.tg.add(100, 2, T0 - 60_000);
  bare.update(1, T0 + 10_000, true);
  bare.update(2, T0 + 20_000, false, { text: "corrected" });
  expect(await read(bare.tg.path, T0)).toEqual(["100|2"]);

  const plain = await tgArchive(await mkdtemp(join(tmpdir(), "agt505-plain-")));
  plain.db.run("ALTER TABLE messages ADD COLUMN edit_date TEXT");
  plain.add(100, 1, T0 - 60_000);
  plain.db.run("UPDATE messages SET edit_date = ? WHERE message_id = 1", [iso(T0 + 10_000)]);
  expect(await read(plain.path, T0)).toEqual(["100|1"]);
});
