import { expect, test } from "bun:test";
import { Timers } from "./timers.ts";

test("Timers: a key replaces its earlier timer; clearAll(close) clears and refuses new ones", async () => {
  const t = new Timers();
  const ran: string[] = [];
  t.set("g", "a", 0, () => ran.push("first"));
  t.set("g", "a", 0, () => ran.push("second"));
  t.after(0, () => ran.push("loose"));
  expect(t.count("g")).toBe(1);
  expect(t.count()).toBe(2);
  await Bun.sleep(5);
  expect(ran.sort()).toEqual(["loose", "second"]);
  expect(t.count()).toBe(0);
  t.set("g", "b", 1000, () => ran.push("never"));
  t.after(1000, () => ran.push("never"));
  t.clearAll(true);
  expect(t.count()).toBe(0);
  t.set("g", "c", 0, () => ran.push("never"));
  expect(t.count()).toBe(0);
});
