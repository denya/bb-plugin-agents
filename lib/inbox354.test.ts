// AGT-354: the inbox source slot's file rules. Synthetic items only.
import { expect, test } from "bun:test";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INBOX_MAX_ITEMS, INBOX_TEXT_MAX, inboxPath, pushInbox, readInbox } from "./inbox.ts";

const T0 = Date.parse("2026-11-30T00:00:00Z");
const DAY = 24 * 3_600_000;
const jl = (xs: object[]) => xs.map((x) => JSON.stringify(x)).join("\n");

test("push: duplicates kept once, bad lines rejected by number, text cut, file private", async () => {
  const root = await mkdtemp(join(tmpdir(), "inbox-"));
  const r = await pushInbox(
    root,
    "forms",
    [
      JSON.stringify({ key: "a", text: "one" }),
      "not json",
      JSON.stringify({ key: "a", text: "dup" }),
      JSON.stringify({ key: "bad key!", text: "x" }),
      JSON.stringify({ key: "b", text: "x".repeat(INBOX_TEXT_MAX + 50), extra: 1 }),
      JSON.stringify({ key: "c", text: "y".repeat(INBOX_TEXT_MAX + 50) }),
    ].join("\n"),
    T0,
  );
  expect([r.added, r.duplicate, r.rejected.map((x) => x.line)]).toEqual([2, 1, [2, 4, 5]]);
  const items = await readInbox(root, "forms");
  expect(items.map((i) => [i.seq - T0, i.key, i.text.length])).toEqual([
    [0, "a", 3],
    [1, "c", INBOX_TEXT_MAX],
  ]);
  expect((await stat(inboxPath(root, "forms"))).mode & 0o777).toBe(0o600);
  expect(() => inboxPath(root, "../x")).toThrow();
});

test("push: at most 500 items and 7 days; sequence numbers keep growing", async () => {
  const root = await mkdtemp(join(tmpdir(), "inbox-"));
  await pushInbox(root, "q", jl([{ key: "old", text: "old" }]), T0);
  const many = Array.from({ length: INBOX_MAX_ITEMS + 5 }, (_, i) => ({ key: `k${i}`, text: "t" }));
  const r = await pushInbox(root, "q", jl(many), T0 + 8 * DAY);
  expect(r.total).toBe(INBOX_MAX_ITEMS);
  const items = await readInbox(root, "q");
  expect(items[0]?.key).toBe("k5");
  expect((items.at(-1)?.seq ?? 0) - (T0 + 8 * DAY)).toBe(INBOX_MAX_ITEMS + 4);
  // A broken line on disk is skipped, never the whole file.
  const path = inboxPath(root, "q");
  await Bun.write(path, `${await readFile(path, "utf8")}{broken\n`);
  expect(await readInbox(root, "q")).toHaveLength(INBOX_MAX_ITEMS);
});

test("seq never goes back, even after every item aged out", async () => {
  const root = await mkdtemp(join(tmpdir(), "inbox-"));
  await pushInbox(
    root,
    "q",
    jl([
      { key: "a", text: "a" },
      { key: "b", text: "b" },
    ]),
    T0,
  );
  const before = (await readInbox(root, "q")).at(-1)?.seq ?? 0;
  const r = await pushInbox(root, "q", "", T0 + 8 * DAY);
  expect(r.total).toBe(0);
  await pushInbox(root, "q", jl([{ key: "c", text: "c" }]), T0 + 8 * DAY + 1);
  expect((await readInbox(root, "q"))[0]?.seq ?? 0).toBeGreaterThan(before);
});
