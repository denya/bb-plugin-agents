// B-147: the fallback rows and the choice of the next model.

import { expect, test } from "bun:test";
import { chainAfter, nextLink, parseChain, parseRows } from "./fallback.ts";

// The owner's rows (now in the owner's settings, not shipped).
const DEFAULT_CHAIN = "claude-code/claude-opus-5-5, codex, acp-antigravity/gemini-4-neon";
const FABLE_CHAIN = "claude-code/claude-fable-5-2, claude-code/claude-opus-5-5, codex";

import { bookLimit, isBooked, type LimitBook, limitModelName } from "./limits.ts";

const rows = [parseChain(DEFAULT_CHAIN), parseChain(FABLE_CHAIN)];
const keys = (links: { provider: string; model: string | null }[]) =>
  links.map((l) => `${l.provider}/${l.model ?? "*"}`);

test("rows parse provider/model:level and a provider alone", () => {
  expect(
    parseChain(
      "claude-code/claude-opus-5-5:high, codex ,  bad entry!, acp-antigravity/gemini-4-neon",
    ),
  ).toEqual([
    { provider: "claude-code", model: "claude-opus-5-5", reasoning: "high" },
    { provider: "codex", model: null, reasoning: null },
    { provider: "acp-antigravity", model: "gemini-4-neon", reasoning: null },
  ]);
  expect(parseChain("")).toEqual([]);
});

test("the links after the work's model", () => {
  expect(keys(chainAfter(rows, "claude-code", "claude-opus-5-5"))).toEqual([
    "codex/*",
    "acp-antigravity/gemini-4-neon",
  ]);
  expect(keys(chainAfter(rows, "claude-code", "claude-fable-5-2"))).toEqual([
    "claude-code/claude-opus-5-5",
    "codex/*",
  ]);
  expect(keys(chainAfter(rows, "codex", "gpt-6.2-astra"))).toEqual([
    "acp-antigravity/gemini-4-neon",
    "claude-code/claude-opus-5-5",
  ]);
  // A model no row holds: the default row from the top.
  expect(keys(chainAfter(rows, "claude-code", "claude-sonnet-5-5"))[0]).toBe(
    "claude-code/claude-opus-5-5",
  );
});

const task = (provider: string, model: string, kind = "text", attempts: never[] = []) => ({
  provider,
  model,
  kind: kind as never,
  attempts,
});

test("nextLink: a Fable limit stays on claude-code; a weekly limit leaves it", () => {
  const none = () => false;
  expect(
    nextLink({
      task: task("claude-code", "claude-fable-5-2"),
      rows,
      scope: "model",
      isBooked: none,
    }).link,
  ).toMatchObject({ provider: "claude-code", model: "claude-opus-5-5" });
  const weekly = nextLink({
    task: task("claude-code", "claude-fable-5-2"),
    rows,
    scope: "account",
    isBooked: none,
  });
  expect(weekly.link).toMatchObject({ provider: "codex", model: null });
  expect(weekly.skipped[0]).toContain("same provider");
});

test("nextLink skips tried and booked links; image work never changes model", () => {
  const book: LimitBook = {};
  bookLimit(book, "codex", null, null, 1_000);
  const c = nextLink({
    task: task("claude-code", "claude-opus-5-5"),
    rows,
    scope: "account",
    isBooked: (p, m) => isBooked(book, p, m, 2_000),
  });
  expect(c.link).toMatchObject({ provider: "acp-antigravity" });
  expect(c.skipped).toEqual(["codex/*: at its limit"]);
  const tried = nextLink({
    task: task("acp-antigravity", "gemini-4-neon", "text", [
      { provider: "claude-code", model: "claude-opus-5-5" } as never,
      { provider: "codex", model: "gpt-6.2-astra" } as never,
    ]),
    rows,
    scope: "account",
    isBooked: () => false,
  });
  expect(tried.link).toBeNull();
  expect(
    nextLink({ task: task("codex", "img", "image"), rows, scope: "account", isBooked: () => false })
      .never,
  ).toBeTruthy();
});

test("the limit book: a model, a provider, an unknown reset of one hour", () => {
  const book: LimitBook = {};
  bookLimit(book, "claude-code", "claude-fable-5-2", 5_000, 1_000);
  expect(isBooked(book, "claude-code", "claude-fable-5-2", 2_000)).toBe(true);
  expect(isBooked(book, "claude-code", "claude-opus-5-5", 2_000)).toBe(false);
  expect(isBooked(book, "claude-code", "claude-fable-5-2", 5_001)).toBe(false);
  bookLimit(book, "codex", null, null, 1_000);
  expect(isBooked(book, "codex", "anything", 1_000 + 3_599_999)).toBe(true);
  expect(isBooked(book, "codex", "anything", 1_000 + 3_600_001)).toBe(false);
  expect(limitModelName("You've hit your Fable limit · resets")).toBe("Fable");
  expect(limitModelName("You've hit your weekly limit · resets")).toBeNull();
});

test("B-165: avoid skips a provider or a model; strictModel never falls back", () => {
  const rows = [
    [
      { provider: "claude-code", model: "claude-opus-5-5", reasoning: null },
      { provider: "codex", model: null, reasoning: null },
      { provider: "acp-antigravity", model: "gemini-4-neon", reasoning: null },
    ],
  ];
  const base = { provider: "claude-code", model: "claude-fable-5-2", kind: "judge" as const };
  const pick = (task: Record<string, unknown>, scope: "model" | "account" = "account") =>
    nextLink({ task: { ...base, ...task }, rows, scope, isBooked: () => false });
  expect(pick({ avoid: ["codex"] }).link).toEqual({
    provider: "acp-antigravity",
    model: "gemini-4-neon",
    reasoning: null,
  });
  expect(pick({ avoid: ["codex"] }).skipped).toContain("codex/*: avoided for this work");
  expect(pick({ avoid: ["acp-antigravity/gemini-4-neon"], scope: "model" }).link?.provider).toBe(
    "codex",
  );
  expect(pick({ strictModel: true })).toMatchObject({
    link: null,
    never: expect.stringContaining("strictModel"),
  });
});

test("B-169: «a, b; c, d» is two rows; an empty setting is no fallback", () => {
  expect(parseRows("a/x, b; c/y, d")).toEqual([
    [
      { provider: "a", model: "x", reasoning: null },
      { provider: "b", model: null, reasoning: null },
    ],
    [
      { provider: "c", model: "y", reasoning: null },
      { provider: "d", model: null, reasoning: null },
    ],
  ]);
  expect(parseRows("", "")).toEqual([]);
  expect(parseRows(`${DEFAULT_CHAIN}; ${FABLE_CHAIN}`)).toEqual(
    parseRows(DEFAULT_CHAIN, FABLE_CHAIN),
  );
});
