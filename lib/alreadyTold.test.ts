// B-191 first step: a probe run's brief
// carries what other work already told the user, within its caps.
import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { alreadyToldBlock } from "./routines.ts";
import type { Task } from "./types.ts";

// AGT-211: routine runs' own cards count too (the 02.12 morning run retold a mail a
// probe run had carded the day before); the window is 36 h, 10 entries, 3,000 characters.
test("already-told: result cards of the last 36 h (routine runs too), at most 10, capped", async () => {
  const { rt, store } = await fakeRuntime({});
  const now = Date.now() + 60_000;
  const tasks = store.require("s").tasks.tasks;
  tasks.push({ ref: "t_task01", title: "Shop", routine: undefined } as unknown as Task);
  tasks.push({ ref: "t_rout01", title: "Probe", routine: { id: "rt_x" } } as unknown as Task);
  const add = (task: string, title: string, text: string, ts: string) =>
    store.append("s", { kind: "task", event: "result", task, title, text, ts } as never);
  await add(
    "t_task01",
    "Shop",
    "A buyer wrote about the sale: price agreed.",
    "2026-12-01T10:00:00Z",
  );
  await add("t_rout01", "Probe", "routine card", "2026-12-01T12:20:00Z");
  const block = alreadyToldBlock(rt, "s", now).join("\n");
  expect(block).toContain("<already-told>");
  expect(block).toContain("A buyer wrote about the sale");
  expect(block).toContain("routine card");
  // 36 hours later the same cards are out of the window.
  expect(alreadyToldBlock(rt, "s", now + 36 * 60 * 60_000 + 120_000)).toEqual([]);
  for (let i = 0; i < 14; i++)
    await add("t_task01", `T${i}`, "x".repeat(400), "2026-12-01T12:30:00Z");
  const many = alreadyToldBlock(rt, "s", now).join("\n");
  expect((many.match(/^- /gm) ?? []).length).toBeLessThanOrEqual(10);
  expect(many.length).toBeLessThan(3800);
});

test("already-told: nothing told, no block", async () => {
  const { rt } = await fakeRuntime({});
  expect(alreadyToldBlock(rt, "s")).toEqual([]);
});
