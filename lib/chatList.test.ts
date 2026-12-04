import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { chatList } from "./ops.ts";

test("chat.list opens a window around an old entry and reports what is beyond it", async () => {
  const { rt } = await fakeRuntime({});
  for (let i = 0; i < 8; i++)
    await rt.store.append("s", { kind: "notice", level: "info", text: `n${i}`, eventKey: `k${i}` });
  const all = rt.store.view("s");
  const target = all[1]?.id as string;
  const win = chatList(rt, { slug: "s", around: target, limit: 4 });
  expect(win.entries.some((e) => e.id === target)).toBe(true);
  expect(win.entries.length).toBe(4);
  expect(win.hasMore).toBe(false);
  expect(win.hasNewer).toBe(true);
  const newest = chatList(rt, { slug: "s", limit: 6 });
  expect(newest.entries.some((e) => e.id === target)).toBe(false);
  expect(newest.hasMore).toBe(true);
});
