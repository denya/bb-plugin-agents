// Starred cards: images and the files the /star-image route may serve.

import { describe, expect, test } from "bun:test";
import { starImagePath, starRows } from "./stars.ts";
import type { PublicEntry, StarredJson, TaskEntry, UserEntry } from "./types.ts";

const user: UserEntry = {
  id: "c_000001",
  ts: "2026-11-29T10:00:00.000Z",
  kind: "user",
  text: "Look at this\nsecond line\nthird line",
  clientKey: "ck_1",
  sender: { kind: "user" },
  replyTo: null,
  attachments: [
    {
      handle: "h_img",
      type: "localImage",
      path: "/tmp/shot.png",
      name: "shot.png",
      mimeType: "image/png",
      sourceProjectId: "proj_x",
    },
    {
      handle: "h_pdf",
      type: "localFile",
      path: "/tmp/doc.pdf",
      name: "doc.pdf",
      mimeType: "application/pdf",
      sourceProjectId: "proj_x",
    },
  ],
  delivery: "sent",
  queuedMessageId: null,
  messageSequence: null,
  intentSeq: null,
  stateRange: null,
  historyFor: null,
  tasksHash: null,
};

const result: TaskEntry = {
  id: "c_000002",
  ts: "2026-11-29T11:00:00.000Z",
  kind: "task",
  task: "t1",
  thread: null,
  event: "result",
  title: "Logo",
  model: "codex",
  text: "Done ![preview](https://example.com/a.webp)",
  files: [
    { label: "logo.png", target: { kind: "host", hostId: "h", path: "/tmp/logo.png" } },
    { label: "notes.md", target: { kind: "host", hostId: "h", path: "/tmp/notes.md" } },
    { label: "ws.png", target: { kind: "workspace", environmentId: "e", path: "ws.png" } },
  ],
};

const entries: PublicEntry[] = [user, result];
const starred: StarredJson = {
  schema: 1,
  items: [
    { key: "e:c_000001", at: "2026-11-29T12:00:00.000Z" },
    { key: "e:c_000002", at: "2026-11-29T13:00:00.000Z" },
  ],
};

describe("star cards", () => {
  test("carry the whole message, image previews and the other files", () => {
    const [res, msg] = starRows(starred, entries, "Mila");
    expect(msg?.body).toBe(user.text);
    expect(msg?.text).toBe("Look at this\nsecond line");
    expect(msg?.images).toEqual([{ kind: "attachment", handle: "h_img", name: "shot.png" }]);
    expect(msg?.attachments).toEqual(["doc.pdf"]);
    expect(res?.images).toEqual([
      { kind: "url", url: "https://example.com/a.webp", name: "preview" },
      { kind: "file", index: 0, name: "logo.png" },
    ]);
    expect(res?.files.map((f) => f.label)).toEqual(["notes.md", "ws.png"]);
  });

  test("the image route resolves only images the entry itself records", () => {
    expect(starImagePath(entries, "c_000001", { handle: "h_img" })).toBe("/tmp/shot.png");
    expect(starImagePath(entries, "c_000001", { handle: "h_pdf" })).toBeNull();
    expect(starImagePath(entries, "c_000001", { handle: "nope" })).toBeNull();
    expect(starImagePath(entries, "c_000002", { file: 0 })).toBe("/tmp/logo.png");
    expect(starImagePath(entries, "c_000002", { file: 1 })).toBeNull();
    expect(starImagePath(entries, "c_000002", { file: 2 })).toBeNull();
    expect(starImagePath(entries, "c_999999", { handle: "h_img" })).toBeNull();
  });
});
