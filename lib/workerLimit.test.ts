import { describe, expect, test } from "bun:test";
import { workerLimit } from "./runtime";

describe("workerLimit", () => {
  const s = {
    maxWorkers: 1,
    maxWorkersByAgent: "lead=2, architect = 2,coder=3,pr=1,bad=0,big=11,junk",
  };
  test("an agent's own entry wins", () => {
    expect(workerLimit(s, "lead")).toBe(2);
    expect(workerLimit(s, "architect")).toBe(2);
    expect(workerLimit(s, "coder")).toBe(3);
    expect(workerLimit(s, "pr")).toBe(1);
  });
  test("no entry, or an entry out of 1–10, falls back to maxWorkers", () => {
    expect(workerLimit(s, "home")).toBe(1);
    expect(workerLimit(s, "bad")).toBe(1);
    expect(workerLimit(s, "big")).toBe(1);
    expect(workerLimit({ maxWorkers: 4 }, "lead")).toBe(4);
    expect(workerLimit({ maxWorkers: 4, maxWorkersByAgent: "" }, "lead")).toBe(4);
  });
});
