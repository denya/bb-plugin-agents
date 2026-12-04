import { expect, test } from "bun:test";
import { buildSeed, SEED_MAX_CHARS, WORKER_RULES } from "./seed.ts";
import { ANSWER_STYLE } from "./style.ts";
import { LIMITS, type Note } from "./types.ts";

const ru = (n: number) => `${"Я".repeat(n - 1)}!`;
const seedInput = (over: Partial<Parameters<typeof buildSeed>[0]> = {}) => ({
  name: "Sandbox",
  identity: "",
  notes: [] as Note[],
  state: "",
  bindings: [] as Array<{ path?: string; projectId?: string; note: string }>,
  projectName: () => null,
  ...over,
});

test("the seed lets file-based providers load the registered skill in the same turn", () => {
  const seed = buildSeed(seedInput());
  expect(seed).toContain("read exactly that skill's SKILL.md");
  expect(seed).toContain("All other commands, file reads, searches and edits go to a task");
  expect(seed).toContain("load the agent-routines skill");
});

test("an oversized seed is cut within 32,000 UTF-16 units, marker included, on a whole character", () => {
  const identity = "😀".repeat(15_999); // 15,999 characters, 31,998 UTF-16 units
  const seed = buildSeed(seedInput({ identity, state: "s".repeat(1_500) }));
  expect(seed.length).toBeLessThanOrEqual(32_000);
  expect(seed.endsWith("\n(cut)")).toBe(true);
  expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(seed)).toBe(false);
});

test("limits are characters; a full seed stays under 32,000 and keeps its ends", () => {
  const identity = `${"Правило про бюджет. ".repeat(599)}ПОСЛЕДНЯЯ СТРОКА`; // ~12,000 chars, ~22,000 bytes
  const seed = buildSeed(seedInput({ identity }));
  expect(seed).toContain("ПОСЛЕДНЯЯ СТРОКА");
  expect(seed).not.toContain("(cut)");
  const now = new Date().toISOString();
  const notes: Note[] = [];
  while (notes.map((n) => n.text).join("").length < LIMITS.notes - 600)
    notes.push({
      id: `n_${String(notes.length).padStart(6, "0")}`,
      text: "Н".repeat(480),
      kind: "preference",
      by: "agent",
      createdAt: now,
      updatedAt: now,
      rev: 1,
      sync: { state: "off", rev: 0, at: null, error: null },
    });
  const bindings = Array.from({ length: 12 }, (_, i) => ({
    path: `/p/${i}`,
    note: "x".repeat(140),
  }));
  bindings.push({ path: "/LAST/BINDING", note: "" });
  const full = buildSeed(
    seedInput({
      identity: ru(LIMITS.identity),
      notes,
      state: ru(LIMITS.state),
      bindings,
      sharedMemory: true,
    }),
  );
  expect(full.length).toBeLessThanOrEqual(SEED_MAX_CHARS);
  expect(full).toContain("/LAST/BINDING");
});

test("shared memory off: the seed never names agents_recall; on: rule 14 does", () => {
  const off = buildSeed(seedInput());
  expect(off).not.toContain("agents_recall");
  expect(off).toContain("14. When the user refers to something");
  expect(buildSeed(seedInput({ sharedMemory: true }))).toContain("call\n    agents_recall");
});

test("the answer-style block is in the dispatcher seed and the worker rules, unchanged", () => {
  expect(buildSeed(seedInput())).toContain(ANSWER_STYLE);
  expect(WORKER_RULES).toContain(ANSWER_STYLE);
  // AGT-342 (D-036): local files as full paths in backticks; links to them open the browser here.
  expect(ANSWER_STYLE).toContain("full path as plain text in backticks");
  expect(ANSWER_STYLE).toContain("never file://");
  expect(WORKER_RULES).toContain("Absolute paths\noutside your workspace are fine here");
  // B-175 (AGT-154): short results in the chat first, a page only for a long report.
  expect(WORKER_RULES.replace(/\s+/g, " ")).toContain(
    "A short result (a list, a table, a few facts) goes in the result itself",
  );
});

// B-032: with parent notifications off, BB's own guide tells a thread to send
// its result to the parent; a worker that does wakes its front desk for nothing.
test("worker rules: the final reply is the result, never a tell to the parent", () => {
  const rule = WORKER_RULES.replace(/\s+/g, " ");
  expect(rule).toContain("Your final reply is the result");
  expect(rule).toContain(
    "Never send it to your parent with `bb thread tell`, whatever `bb status` says about parent notifications.",
  );
  // Nor a tell into any agent's front desk (4 of 34 tells on 2026-11-30 went to another agent's).
  expect(rule).toContain(`Never message an agent's own thread (titled "Agent · …") either`);
});
