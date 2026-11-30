// Starred cards: images and the files the /star-image route may serve.

import { describe, expect, test } from "bun:test";
import { plainPreview, starImagePath, starRows } from "./stars.ts";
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

describe("plainPreview (D1)", () => {
  test("drops Markdown marks, heading marks, link syntax and table pipes", () => {
    expect(
      plainPreview("## **November** budget\nSee [the sheet](https://x.io/s) and `total`"),
    ).toBe("November budget\nSee the sheet and total");
    expect(plainPreview("| Category | Spent |\n|---|:---:|\n| Food | 420 € |")).toBe(
      "Category · Spent\nFood · 420 €",
    );
    expect(plainPreview("> *quoted* and __bold__ ~~old~~\n---\n![chart](https://x.io/c.png)")).toBe(
      "quoted and bold old\nchart",
    );
  });

  test("keeps the text of code, addresses and identifiers with underscores", () => {
    expect(plainPreview("call `__init__` in foo__bar__baz")).toBe("call __init__ in foo__bar__baz");
    expect(plainPreview("see https://x.io/a/__init__/b and https://x.io/_foo_/c")).toBe(
      "see https://x.io/a/__init__/b and https://x.io/_foo_/c",
    );
    expect(plainPreview("foo_bar_baz and __bold__ words")).toBe("foo_bar_baz and bold words");
    expect(plainPreview("a | b\n|\n![](https://x.io/c.png)\nlast")).toBe("a | b\n|");
    expect(plainPreview("one\ntwo\nthree **never** read")).toBe("one\ntwo");
  });

  test("a word is a word in any script: Cyrillic names keep their underscores", () => {
    // The designer's recheck: «отчёт_2026_финал.md» lost both underscores.
    expect(plainPreview("файл отчёт_2026_финал.md, _курсив_ и __жирный__")).toBe(
      "файл отчёт_2026_финал.md, курсив и жирный",
    );
    expect(plainPreview("**Итог:** 1 074 € из 1 080 €, *почти* всё")).toBe(
      "Итог: 1 074 € из 1 080 €, почти всё",
    );
    expect(plainPreview("имя__с__двойным и слово*внутри*слова")).toBe(
      "имя__с__двойным и слово*внутри*слова",
    );
    expect(plainPreview("informe_año_2026.pdf y _cursiva_")).toBe("informe_año_2026.pdf y cursiva");
    expect(plainPreview("_начало_ строки и 🔥 _жар_ 🔥")).toBe("начало строки и 🔥 жар 🔥");
    // A macOS file name: «й» and «ё» as a letter plus a combining mark.
    const nfd = "новый_2026_.md".normalize("NFD");
    expect(nfd).not.toBe("новый_2026_.md");
    expect(plainPreview(`файл ${nfd} готов`)).toBe(`файл ${nfd} готов`);
  });

  test("keeps plain text, snake_case, list marks and lone stars as they are", () => {
    expect(plainPreview("Look at this\n\nsecond line\nthird line")).toBe(
      "Look at this\nsecond line",
    );
    expect(plainPreview("- run my_task_name\n2 * 3 = 6")).toBe("- run my_task_name\n2 * 3 = 6");
    expect(plainPreview("```ts\nconst a = 1;\n```")).toBe("const a = 1;");
  });
});
