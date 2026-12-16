#!/usr/bin/env python3
"""Read committed SQLite changes over one SSH stream per configured account."""
import argparse
import contextlib
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import select
import shlex
import sqlite3
import subprocess
import sys
import threading
import time

FRAME_LIMIT = 32 * 1024
FILE_LIMIT = 5 * 1024 * 1024
FLAGS = (select.KQ_NOTE_WRITE | select.KQ_NOTE_EXTEND | select.KQ_NOTE_RENAME |
         select.KQ_NOTE_DELETE | select.KQ_NOTE_ATTRIB) if hasattr(select, "kqueue") else 0
QUERY = """SELECT id, chat_id, message_id, message_date, sender_name, is_outgoing, message_text,
                  chat_type = 'dm', media_type
           FROM messages WHERE id > ? ORDER BY id LIMIT 200"""
NO_MEDIA_QUERY = QUERY.replace(", media_type", ", ''")
# AGT-560: the same rule as tgMedia in lib/tgLive.ts.
MEDIA = re.compile(r"[A-Za-z0-9_-]{1,32}")
# AGT-509: the plugin writes the watch list next to the archive copy.
WATCH_FILE = "live-watch.json"
WATCH_LIMIT = 256 * 1024


class Watch:
    """Chats by id, plus (dm) every private chat except some."""

    def __init__(self, chats=(), dm=False, dm_except=()):
        self.chats = {str(c) for c in chats}
        self.dm = bool(dm)
        self.dm_except = {str(c) for c in dm_except}

    def wants(self, chat, private):
        chat = str(chat)
        return chat in self.chats or (self.dm and bool(private) and chat not in self.dm_except)

    def __bool__(self):
        return bool(self.chats) or self.dm

    def args(self):
        out = sorted(self.chats)
        if self.dm:
            out += ["--dm", *(["--dm-except", *sorted(self.dm_except)] if self.dm_except else [])]
        return out


def publish(value):
    print(json.dumps(value, ensure_ascii=False, separators=(",", ":")), flush=True)


def media_kind(value):
    """The attachment type, or "" for a message without one."""
    return value if isinstance(value, str) and value != "none" and MEDIA.fullmatch(value) else ""


def next_rows(conn, mark):
    try:
        return conn.execute(QUERY, (mark,)).fetchall()
    except sqlite3.OperationalError as error:
        # An archive without the column still streams, with no attachment types.
        if not re.search(r"no such column: .*media_type", str(error), re.IGNORECASE):
            raise
        return conn.execute(NO_MEDIA_QUERY, (mark,)).fetchall()


def committed_rows(db, mark, watched):
    floor = datetime.now(timezone.utc) - timedelta(hours=24)
    with contextlib.closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True, timeout=2)) as conn:
        while True:
            rows = next_rows(conn, mark)
            if not rows:
                return mark
            for rowid, chat, msg, date, sender, outgoing, text, private, media in rows:
                mark = rowid
                if not watched.wants(chat, private):
                    continue
                try:
                    at = datetime.fromisoformat(date.replace("Z", "+00:00"))
                    if at.tzinfo is None:
                        at = at.replace(tzinfo=timezone.utc)
                except (ValueError, AttributeError):
                    continue
                if at < floor:
                    continue
                publish({"rowid": str(rowid), "chat": str(chat), "msg": str(msg),
                         "at": at.isoformat(), "from": (sender or "")[:200],
                         "out": bool(outgoing), "dm": bool(private), "media": media_kind(media),
                         "text": (text or "")[:4000]})
            publish({"head": mark})


def emit(path, mark, watched):
    db = (Path.home() / path).resolve()
    if not db.is_file():
        raise ValueError("archive unavailable")
    if not hasattr(select, "kqueue"):
        mark = committed_rows(db, mark, watched)
        publish({"head": mark})
        wal = Path(str(db) + "-wal")
        def stamp():
            out = []
            for p in (db, wal):
                try:
                    st = p.stat()
                    out.append((st.st_mtime_ns, st.st_size))
                except FileNotFoundError:
                    out.append(None)
            return tuple(out)
        prev = stamp()
        last_beat = time.monotonic()
        while True:
            time.sleep(1)
            cur = stamp()
            if cur != prev:
                prev = cur
                mark = committed_rows(db, mark, watched)
                publish({"head": mark})
                last_beat = time.monotonic()
            elif time.monotonic() - last_beat >= 25:
                publish({"head": mark})
                last_beat = time.monotonic()
    watchers = {}
    with contextlib.closing(select.kqueue()) as queue:
        def arm():
            for source in (db.parent, db, Path(str(db) + "-wal")):
                if source in watchers:
                    continue
                try:
                    fd = os.open(source, os.O_RDONLY)
                except FileNotFoundError:
                    continue
                queue.control([select.kevent(fd, filter=select.KQ_FILTER_VNODE,
                                             flags=select.KQ_EV_ADD | select.KQ_EV_CLEAR,
                                             fflags=FLAGS)], 0, 0)
                watchers[source] = fd

        try:
            arm()
            mark = committed_rows(db, mark, watched)
            publish({"head": mark})
            while True:
                events = queue.control(None, 16, 25)
                if not events:
                    # An idle heartbeat sends no query to SQLite.
                    publish({"head": mark})
                    continue
                for event in events:
                    if event.fflags & (select.KQ_NOTE_DELETE | select.KQ_NOTE_RENAME):
                        for source, fd in list(watchers.items()):
                            if fd == event.ident:
                                os.close(fd)
                                del watchers[source]
                arm()
                mark = committed_rows(db, mark, watched)
        finally:
            for fd in watchers.values():
                os.close(fd)


def append(path, text):
    fd = os.open(path, os.O_APPEND | os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as file:
        os.fchmod(file.fileno(), 0o600)
        file.write(text + "\n")


ARCHIVE_KEEP = 3


def rotate(path):
    if path.exists() and path.stat().st_size >= FILE_LIMIT:
        archive = path.with_name(path.name + "." + str(time.time_ns()))
        path.rename(archive)
        prefix = path.name + "."
        archives = sorted(
            (p for p in path.parent.iterdir() if p.name.startswith(prefix) and p.name[len(prefix):].isdigit()),
            key=lambda p: int(p.name[len(prefix):]),
            reverse=True,
        )
        for stale in archives[ARCHIVE_KEEP:]:
            stale.unlink(missing_ok=True)


def write_row(folder, row, watched):
    fields = ("rowid", "chat", "msg", "at", "from", "out", "dm", "media", "text")
    if set(row) != set(fields):
        return
    if not all(isinstance(row[k], str) for k in fields if k not in ("out", "dm")):
        return
    if row["media"] != media_kind(row["media"]):
        return
    if type(row["out"]) is not bool or type(row["dm"]) is not bool:
        return
    if not watched.wants(row["chat"], row.pop("dm")):
        return
    if not all(row[k].isdigit() and len(row[k]) <= 20 for k in ("rowid", "msg")):
        return
    if not row["chat"].lstrip("-").isdigit() or len(row["text"]) > 4000 or len(row["from"]) > 200:
        return
    try:
        date = datetime.fromisoformat(row["at"])
        if date.tzinfo is None:
            return
    except ValueError:
        return
    row["at"] = date.isoformat()
    ids = folder / "live-ids.log"
    texts = folder / "live-msgs.jsonl"
    rotate(texts)
    rotate(ids)
    # A hint is visible only after its text, so the first decision can use it.
    append(texts, json.dumps(row, ensure_ascii=False, separators=(",", ":")))
    append(ids, "|".join([*(row[k] for k in ("rowid", "chat", "msg", "at")), "1" if row["out"] else "0"]))


def watch_stamp(folder):
    try:
        st = (folder / WATCH_FILE).stat()
        return (st.st_mtime_ns, st.st_size, st.st_ino)
    except FileNotFoundError:
        return None


def load_watch(folder, extra):
    """The plugin's watch file merged with the account's own `chats`."""
    data = {}
    try:
        fd = os.open(folder / WATCH_FILE, os.O_RDONLY | os.O_NOFOLLOW)
        with os.fdopen(fd, "rb") as file:
            raw = file.read(WATCH_LIMIT + 1)
        if len(raw) <= WATCH_LIMIT:
            data = json.loads(raw)
    except (FileNotFoundError, ValueError):
        data = {}
    if not isinstance(data, dict):
        data = {}

    def ids(value):
        if not isinstance(value, list):
            return []
        return [str(v) for v in value if str(v).lstrip("-").isdigit() and len(str(v)) <= 21]

    return Watch([*ids(data.get("chats")), *ids(extra)], data.get("dm") is True, ids(data.get("dmExcept")))


def receive(config, account):
    folder = Path(account["imported"]).expanduser().resolve()
    checkpoint = folder / "live-ids.checkpoint"
    if not folder.is_dir():
        raise ValueError("no imported folder")
    script = Path(__file__).read_bytes()
    while True:
        try:
            stamp = watch_stamp(folder)
            watched = load_watch(folder, account.get("chats", []))
            if not watched:
                time.sleep(10)  # Nothing to watch yet: the plugin writes the list.
                continue
            mark = int(checkpoint.read_text().strip()) if checkpoint.exists() else int(account["after"])
            if mark < 0:
                raise ValueError("invalid checkpoint")
            remote = shlex.join(["python3", "-u", "-", "emit", account["db"], str(mark), *watched.args()])
            ssh = ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
                   "-o", "ServerAliveInterval=20", "-o", "ServerAliveCountMax=2"]
            if config.get("identity"):
                ssh += ["-i", str(Path(config["identity"]).expanduser()), "-o", "IdentitiesOnly=yes"]
            with subprocess.Popen([*ssh, "--", config["ssh"], remote], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
                try:
                    child.stdin.write(script)
                    child.stdin.close()
                    for packet in iter(lambda: child.stdout.readline(FRAME_LIMIT + 1), b""):
                        if len(packet) > FRAME_LIMIT:
                            raise ValueError("overlong frame")
                        row = json.loads(packet)
                        if not isinstance(row, dict):
                            continue
                        head = row.get("head")
                        if type(head) is int and head >= mark:
                            if head > mark:
                                pending = checkpoint.with_suffix(".checkpoint.next")
                                fd = os.open(pending, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
                                with os.fdopen(fd, "w") as file:
                                    file.write(str(head))
                                pending.replace(checkpoint)
                                mark = head
                            # AGT-509: every heartbeat, idle ones too, marks the stream alive.
                            path = folder / "live-ids.log"
                            if path.is_file() and not path.is_symlink():
                                os.utime(path, None)
                            if watch_stamp(folder) != stamp:
                                break  # The watch list changed: reconnect with it.
                        elif "head" not in row:
                            write_row(folder, row, watched)
                finally:
                    if child.poll() is None:
                        child.terminate()
        except (OSError, ValueError):
            print("Telegram probe stream interrupted; reconnecting", file=sys.stderr, flush=True)
        time.sleep(2)  # Reconnect only. The remote waits for filesystem events.


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    emitter = sub.add_parser("emit")
    emitter.add_argument("db")
    emitter.add_argument("after", type=int)
    emitter.add_argument("chats", nargs="*")
    emitter.add_argument("--dm", action="store_true")
    emitter.add_argument("--dm-except", nargs="*", default=[])
    receiver = sub.add_parser("receive")
    receiver.add_argument("config", type=Path)
    args = parser.parse_args()
    if args.command == "emit":
        emit(args.db, args.after, Watch(args.chats, args.dm, args.dm_except))
        return
    if args.config.stat().st_mode & 0o077:
        raise ValueError("stream configuration must be private")
    config = json.loads(args.config.read_text())
    workers = [threading.Thread(target=receive, args=(config, account), daemon=True)
               for account in config["accounts"]]
    if not workers:
        raise ValueError("stream configuration has no accounts")
    for worker in workers:
        worker.start()
    for worker in workers:
        worker.join()


if __name__ == "__main__":
    try:
        main()
    except (OSError, sqlite3.Error, ValueError, KeyError):
        print("Telegram probe stream failed; check the local configuration and SSH connection", file=sys.stderr)
        sys.exit(1)
