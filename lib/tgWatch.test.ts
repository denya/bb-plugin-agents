// AGT-509: the quick Telegram stream's watch list comes from the probes.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TgSource } from "./probe-sources.ts";
import { type Probe, probeSummary } from "./probes.ts";
import { buildTgWatch, TG_WATCH_FILE, tgWatchPath, writeTgWatch } from "./tgWatch.ts";

const A = "/data/a/imported/latest.db";
const B = "/data/b/imported/latest.db";
const tg = (path: string, extra: Partial<TgSource> = {}): TgSource => ({
  kind: "tg-archive",
  path,
  chatIds: [],
  staleMinutes: 30,
  ...extra,
});
const lists: Record<string, string[]> = {
  "/agent1/lists/cases.txt": ["1001", "1002"],
  "/agent2/lists/cases.txt": ["1003"],
  "/agent2/lists/skip.txt": ["2001", "2002"],
  "/agent3/lists/skip.txt": ["2002", "2003"],
};
const readList = async (relative: string, dir: string) => {
  const ids = lists[join(dir, relative)];
  if (!ids) throw new Error("no list");
  return ids;
};

describe("stream watch list from probes", () => {
  test("unions every probe's chats per archive, «private except» as dm mode, private file, real chat count", async () => {
    {
      const w = await buildTgWatch(
        [
          { source: tg(A, { chatIds: ["1009"] }), agentDir: "/agent0" },
          { source: tg(A, { chats: { list: "lists/cases.txt" } }), agentDir: "/agent1" },
          { source: tg(B, { chats: { list: "lists/cases.txt" } }), agentDir: "/agent2" },
        ],
        readList,
      );
      expect(w.get(A)).toEqual({ chats: ["1001", "1002", "1009"], dm: false, dmExcept: [] });
      expect(w.get(B)).toEqual({ chats: ["1003"], dm: false, dmExcept: [] });
    }
    {
      const w = await buildTgWatch(
        [
          {
            source: tg(B, { chats: { exclude: "lists/skip.txt", privateOnly: true } }),
            agentDir: "/agent2",
          },
          {
            source: tg(B, { chats: { exclude: "lists/skip.txt", privateOnly: true } }),
            agentDir: "/agent3",
          },
          { source: tg(B, { chats: { list: "lists/cases.txt" } }), agentDir: "/agent2" },
        ],
        readList,
      );
      expect(w.get(B)).toEqual({ chats: ["1003"], dm: true, dmExcept: ["2002"] });
    }
    {
      const w = await buildTgWatch(
        [
          { source: tg(A, { chats: { list: "lists/missing.txt" } }), agentDir: "/agent1" },
          { source: tg(B, { chatIds: ["1004"] }), agentDir: "/agent1" },
        ],
        readList,
      );
      expect(w.has(A)).toBe(false);
      expect(w.get(B)?.chats).toEqual(["1004"]);
    }
    {
      const dir = await mkdtemp(join(tmpdir(), "tgwatch-"));
      const archive = join(dir, "latest.db");
      const watch = { chats: ["1001"], dm: false, dmExcept: [] };
      expect(await writeTgWatch(archive, watch)).toBe(true);
      expect(tgWatchPath(archive)).toBe(join(dir, TG_WATCH_FILE));
      expect(JSON.parse(await readFile(tgWatchPath(archive), "utf8"))).toEqual(watch);
      expect((await stat(tgWatchPath(archive))).mode & 0o777).toBe(0o600);
      expect(await writeTgWatch(archive, watch)).toBe(false);
      expect(await writeTgWatch(archive, { ...watch, chats: ["1001", "1002"] })).toBe(true);
    }
    {
      const source = tg(A, { chats: { list: "lists/cases.txt" } });
      const p = {
        sources: [source],
        everyMinutes: 10,
        sourceHealth: { [`tg:${A}`]: { state: "ok", at: "2026-12-11T00:00:00.000Z", chats: 20 } },
      } as unknown as Probe;
      expect(probeSummary(p)).toContain("Telegram 20 chats");
      const unread = { ...p, sourceHealth: {} } as unknown as Probe;
      expect(probeSummary(unread)).toContain("Telegram chat list (not read yet)");
    }
  });
});

describe("telegram-probe-stream.py", () => {
  const script = resolve(import.meta.dir, "../scripts/telegram-probe-stream.py");
  test("emitter filters listed and private-except chats; receiver merges the watch file", async () => {
    {
      const dir1 = await mkdtemp(join(tmpdir(), "tgstream-"));
      const db = join(dir1, "messages.db");
      const now = new Date().toISOString();
      const py = `
  import importlib.util, json, sqlite3, sys
  from pathlib import Path
  spec = importlib.util.spec_from_file_location("s", sys.argv[1]); s = importlib.util.module_from_spec(spec); spec.loader.exec_module(s)
  db = Path(sys.argv[2]); c = sqlite3.connect(db)
  c.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, chat_id INTEGER, chat_type TEXT, message_id INTEGER, message_date TEXT, sender_name TEXT, is_outgoing INTEGER, message_text TEXT)")
  rows = [(1, 1001, "group"), (2, 2001, "dm"), (3, 2002, "dm"), (4, 3001, "group")]
  for i, chat, kind in rows:
      c.execute("INSERT INTO messages VALUES (?,?,?,?,?,?,?,?)", (i, chat, kind, i, sys.argv[3], "x", 0, "t"))
  c.commit(); c.close()
  s.committed_rows(db, 0, s.Watch(["1001"], True, ["2002"]))
  # AGT-560: the attachment type; unsafe values and "none" go out empty.
  c = sqlite3.connect(db); c.execute("ALTER TABLE messages ADD COLUMN media_type TEXT")
  for i, media in enumerate(["photo", None, "none", "a b", "photo\\n", "фото"], 5):
      c.execute("INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?)", (i, 1001, "group", i, sys.argv[3], "x", 0, "", media))
  c.commit(); c.close()
  s.committed_rows(db, 4, s.Watch(["1001"]))
  c = sqlite3.connect(db); c.execute("ALTER TABLE messages RENAME TO gone"); c.commit(); c.close()
  try: s.committed_rows(db, 0, s.Watch(["1001"])); print('{"head":"no error"}')
  except sqlite3.OperationalError: pass
  row = {"rowid": "1", "chat": "1001", "msg": "1", "at": sys.argv[3].replace("Z", "+00:00"), "from": "x", "out": False, "dm": False, "media": "", "text": ""}
  folder = db.parent
  for media in ["", "photo", "none", "a b", None]: s.write_row(folder, {**row, "media": media}, s.Watch(["1001"]))
  s.write_row(folder, {k: v for k, v in row.items() if k != "media"}, s.Watch(["1001"]))
  `;
      const out = spawnSync("python3", ["-B", "-c", py, script, db, now], { encoding: "utf8" });
      expect(out.status).toBe(0);
      const rows = out.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((row) => !("head" in row));
      expect(rows.map((row) => [row.chat, row.dm, row.media])).toEqual([
        ["1001", false, ""],
        ["2001", true, ""],
        ["1001", false, "photo"],
        ...Array.from({ length: 5 }, () => ["1001", false, ""]),
      ]);
      expect(out.stdout).not.toContain("no error");
      const written = (await readFile(join(dir1, "live-msgs.jsonl"), "utf8")).trim().split("\n");
      expect(written.map((line) => JSON.parse(line).media)).toEqual(["", "photo"]);
      const ids = (await readFile(join(dir1, "live-ids.log"), "utf8")).trim().split("\n");
      expect(ids.map((line) => line.split("|").length)).toEqual([5, 5]);
    }
    {
      const dir = await mkdtemp(join(tmpdir(), "tgstream-"));
      await writeFile(
        join(dir, TG_WATCH_FILE),
        JSON.stringify({ chats: ["1001"], dm: true, dmExcept: ["2002"] }),
      );
      const py = `
  import importlib.util, sys
  from pathlib import Path
  spec = importlib.util.spec_from_file_location("s", sys.argv[1]); s = importlib.util.module_from_spec(spec); spec.loader.exec_module(s)
  w = s.load_watch(Path(sys.argv[2]), ["1005"])
  print(" ".join(w.args()))
  print(s.load_watch(Path(sys.argv[2]) / "none", []).__bool__())
  `;
      const out = spawnSync("python3", ["-B", "-c", py, script, dir], { encoding: "utf8" });
      expect(out.status).toBe(0);
      expect(out.stdout.trim().split("\n")).toEqual(["1001 1005 --dm --dm-except 2002", "False"]);
    }
  });
});
