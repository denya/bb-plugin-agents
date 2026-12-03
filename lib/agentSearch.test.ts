import { expect, test } from "bun:test";
import {
  type FocusLike,
  focusInForeignSurface,
  isLooseEscape,
  isSwitcherKey,
  ownsKey,
  rankAgents,
  type SwitchAgent,
} from "./agentSearch.ts";

const a = (
  slug: string,
  name: string,
  lastAt: string | null = null,
  archived = false,
): SwitchAgent => ({
  slug,
  name,
  archived,
  lastAt,
  needsYou: 0,
  hasFrontDesk: true,
});
const T = (h: number) => `2026-12-01T${String(h).padStart(2, "0")}:00:00.000Z`;
const AGENTS = [
  a("greens", "Greens", T(9)),
  a("go-shop", "Go Shopping", T(11)),
  a("lead", "Lead of Agents", T(12)),
  a("budget", "Budget", null),
  a("book-stall-sell", "Bragi bar", T(8)),
  a("old", "Gone agent", T(13), true),
];
const slugs = (q: string, cur: string | null = null) =>
  rankAgents(AGENTS, q, cur).map((x) => x.slug);

test("empty query: live agents, most recent first, null last, without the one in view", () => {
  expect(slugs("")).toEqual(["lead", "go-shop", "greens", "book-stall-sell", "budget"]);
  expect(slugs("  ", "lead")).toEqual(["go-shop", "greens", "book-stall-sell", "budget"]);
});

test("tiers: name prefix, word start, substring, slug; ties by recency; archived last", () => {
  // «go»: prefix Go Shopping, Greens? no; Gone agent prefix but archived → last.
  expect(slugs("go")).toEqual(["go-shop", "old"]);
  // «ag»: word start (Lead of Agents), substring (Bragi), archived last.
  expect(slugs("ag")).toEqual(["lead", "book-stall-sell", "old"]);
  // «ar»: substring of «Bragi bar» only.
  expect(slugs("ar")).toEqual(["book-stall-sell"]);
  // «sell»: the slug only.
  expect(slugs("sell")).toEqual(["book-stall-sell"]);
  // «g»: prefixes by recency (Go Shopping 11, Greens 9), then word starts, then substrings.
  expect(slugs("g").slice(0, 2)).toEqual(["go-shop", "greens"]);
  expect(slugs("g").at(-1)).toBe("old");
  expect(slugs("Lead")).toEqual(["lead"]);
  expect(slugs("zzz")).toEqual([]);
});

test("Cmd+K by key position, Mod only, no repeat, no IME", () => {
  const k = (o: Partial<Parameters<typeof isSwitcherKey>[0]>) => ({
    code: "KeyK",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    ...o,
  });
  expect(isSwitcherKey(k({ metaKey: true, key: "л" }), true)).toBe(true); // Russian layout
  expect(isSwitcherKey(k({ ctrlKey: true }), false)).toBe(true);
  expect(isSwitcherKey(k({ ctrlKey: true }), true)).toBe(false);
  expect(isSwitcherKey(k({ metaKey: true, shiftKey: true }), true)).toBe(false);
  expect(isSwitcherKey(k({ metaKey: true, repeat: true }), true)).toBe(false);
  expect(isSwitcherKey(k({ metaKey: true, isComposing: true }), true)).toBe(false);
  expect(isSwitcherKey(k({ metaKey: true, code: "KeyJ" }), true)).toBe(false);
});

// AGT-190: BB's closed mobile sheets below 768 px are not open dialogs.
test("only a dialog that is really open keeps Cmd+K from the panel", async () => {
  const { openForeignModal } = await import("./agentSearch.ts");
  const el = (
    attrs: Record<string, string>,
    ancestors: string[] = [],
    rects = 1,
  ): Parameters<typeof openForeignModal>[0] => ({
    getAttribute: (n) => attrs[n] ?? null,
    closest: (sel) => (ancestors.some((a) => sel.includes(a)) ? {} : null),
    getClientRects: () => ({ length: rects }),
  });
  const open = { role: "dialog", "aria-modal": "true", "data-state": "open" };
  expect(openForeignModal(el(open))).toBe(true);
  expect(
    openForeignModal(el(open), { visibility: "visible", display: "block", opacity: "1" }),
  ).toBe(true);
  // BB's closed mobile sheet: data-state closed inside an aria-hidden wrapper.
  expect(openForeignModal(el({ ...open, "data-state": "closed" }, ['aria-hidden="true"']))).toBe(
    false,
  );
  expect(openForeignModal(el({ ...open, "data-state": "closed" }))).toBe(false);
  expect(openForeignModal(el(open, ['aria-hidden="true"']))).toBe(false);
  expect(openForeignModal(el(open, ["[inert]"]))).toBe(false);
  expect(openForeignModal(el(open, ["[hidden]"]))).toBe(false);
  expect(openForeignModal(el({ ...open, "aria-hidden": "true" }))).toBe(false);
  expect(openForeignModal(el(open, [], 0))).toBe(false);
  expect(openForeignModal(el(open), { visibility: "hidden" })).toBe(false);
  expect(openForeignModal(el(open), { display: "none" })).toBe(false);
  expect(openForeignModal(el(open), { opacity: "0" })).toBe(false);
  // Our own panel's dialog never counts.
  expect(openForeignModal(el(open, ["data-agents-panel"]))).toBe(false);
});

// AGT-327: who owns Cmd+K and Escape on the Agents page.
const el = (
  tagName: string,
  within: string[] = [],
  attrs: Record<string, string> = {},
): FocusLike => ({
  tagName,
  getAttribute: (n) => attrs[n] ?? null,
  closest: (sel) => (within.some((w) => sel.includes(w)) ? {} : null),
});
const own = {
  focusInPanel: false,
  agentsPageVisible: true,
  focusInForeignSurface: false,
  foreignModal: false,
  stepAside: false,
};

test("AGT-327: body or BB's sidebar with the Agents page in view: the page owns the key", () => {
  expect(focusInForeignSurface(el("BODY"), false)).toBe(false);
  expect(focusInForeignSurface(null, false)).toBe(false);
  // The sidebar «Agents» button and a thread row are not foreign.
  expect(focusInForeignSurface(el("BUTTON", ["data-sidebar"]), false)).toBe(false);
  expect(ownsKey(own)).toBe(true);
  expect(ownsKey({ ...own, focusInPanel: true, agentsPageVisible: false })).toBe(true);
});

test("AGT-327: page not in view, focus in another surface, a modal or the user's binding: BB keeps it", () => {
  expect(ownsKey({ ...own, agentsPageVisible: false })).toBe(false);
  expect(ownsKey({ ...own, focusInForeignSurface: true })).toBe(false);
  expect(ownsKey({ ...own, foreignModal: true })).toBe(false);
  expect(ownsKey({ ...own, stepAside: true })).toBe(false);
  expect(ownsKey({ ...own, focusInPanel: true, stepAside: true })).toBe(false);
  // A thread's composer, a terminal, the sidebar search field, a rename input, another pane.
  expect(focusInForeignSurface(el("DIV", ["data-app-composer"], { role: "textbox" }), false)).toBe(
    true,
  );
  expect(focusInForeignSurface(el("DIV", ["data-app-terminal"]), false)).toBe(true);
  expect(focusInForeignSurface(el("BUTTON", ["data-thread-window"]), false)).toBe(true);
  expect(focusInForeignSurface(el("INPUT", ["data-sidebar"]), false)).toBe(true);
  expect(focusInForeignSurface({ ...el("DIV"), isContentEditable: true }, false)).toBe(true);
  expect(focusInForeignSurface(el("BUTTON"), true)).toBe(true);
});

const esc = {
  code: "Escape",
  key: "Escape",
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  repeat: false,
  isComposing: false,
  defaultPrevented: false,
};

test("AGT-327: only a plain Escape nobody handled is taken", () => {
  expect(isLooseEscape(esc)).toBe(true);
  expect(isLooseEscape({ ...esc, defaultPrevented: true })).toBe(false);
  expect(isLooseEscape({ ...esc, repeat: true })).toBe(false);
  expect(isLooseEscape({ ...esc, isComposing: true })).toBe(false);
  expect(isLooseEscape({ ...esc, metaKey: true })).toBe(false);
  expect(isLooseEscape({ ...esc, shiftKey: true })).toBe(false);
  expect(isLooseEscape({ ...esc, key: "Enter" })).toBe(false);
});
