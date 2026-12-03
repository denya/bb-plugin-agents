// AGT-327: the content script on a page-like fake DOM. With the focus on
// body and the Agents page in view, Cmd+K opens the switcher and Escape is
// cancelled (BB's `app.back` skips it); elsewhere both stay BB's.
import { afterEach, expect, test } from "bun:test";
import { BACK_ASIDE_MARK, SWITCHER_EVENT } from "./agentSearch.ts";

type Fake = Record<string, unknown>;
const g = globalThis as unknown as Fake;
const saved = {
  window: g.window,
  document: g.document,
  navigator: g.navigator,
  gcs: g.getComputedStyle,
};
afterEach(() => {
  g.window = saved.window;
  g.document = saved.document;
  g.navigator = saved.navigator;
  g.getComputedStyle = saved.gcs;
});

/** An event target that also takes plain fake events (a real Event cannot be made trusted). */
class Target {
  private fns = new Map<string, ((e: Fake) => void)[]>();
  addEventListener(type: string, fn: (e: Fake) => void) {
    this.fns.set(type, [...(this.fns.get(type) ?? []), fn]);
  }
  removeEventListener() {}
  dispatchEvent(e: Fake & { type: string; defaultPrevented: boolean }): boolean {
    for (const fn of this.fns.get(e.type) ?? []) fn(e);
    return !e.defaultPrevented;
  }
}

function world(opts: { pageVisible: boolean; focus: "body" | "composer" }) {
  const win = new Target();
  const doc = new Target() as Target & Fake;
  const marks = new Set<string>();
  const body = { tagName: "BODY", getAttribute: () => null, closest: () => null };
  const composer = {
    tagName: "DIV",
    getAttribute: (n: string) => (n === "role" ? "textbox" : null),
    closest: (s: string) =>
      s.includes("data-app-composer") || s.includes("split-pane")
        ? { contains: () => false }
        : null,
  };
  const page = {
    isConnected: true,
    getClientRects: () => ({ length: opts.pageVisible ? 1 : 0 }),
    contains: () => false,
    hasAttribute: (n: string) => n === "data-agents-current",
  };
  Object.assign(doc, {
    activeElement: opts.focus === "body" ? body : composer,
    documentElement: { hasAttribute: (n: string) => marks.has(n) },
    querySelectorAll: (s: string) => (s.includes("data-agents-panel") ? [page] : []),
  });
  g.window = win;
  g.document = doc;
  g.navigator = { platform: "MacIntel" };
  g.getComputedStyle = () => ({});
  let toggles = 0;
  win.addEventListener(SWITCHER_EVENT, (e) => {
    toggles++;
    (e as unknown as Event).preventDefault();
  });
  return { win, doc, marks, toggles: () => toggles };
}

function key(init: Fake) {
  const e = {
    type: "keydown",
    isTrusted: true,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    preventDefault() {
      e.defaultPrevented = true;
    },
    stopImmediatePropagation() {},
    ...init,
  };
  return e;
}

test("AGT-327: body + Agents page: Cmd+K opens the switcher, Escape is cancelled", async () => {
  const { mountSwitcherKey } = await import("../ui/Switcher.tsx");
  const w = world({ pageVisible: true, focus: "body" });
  const ac = new AbortController();
  mountSwitcherKey({ signal: ac.signal });
  const k = key({ code: "KeyK", key: "k", metaKey: true });
  w.win.dispatchEvent(k);
  expect(w.toggles()).toBe(1);
  expect(k.defaultPrevented).toBe(true);
  const e = key({ code: "Escape", key: "Escape" });
  w.doc.dispatchEvent(e);
  expect(e.defaultPrevented).toBe(true);
  // The user bound `app.back` to a key of their own: the guard steps aside.
  w.marks.add(BACK_ASIDE_MARK);
  const e2 = key({ code: "Escape", key: "Escape" });
  w.doc.dispatchEvent(e2);
  expect(e2.defaultPrevented).toBe(false);
  ac.abort();
});

test("AGT-327: page hidden or focus in a thread composer: both keys stay BB's", async () => {
  const { mountSwitcherKey } = await import("../ui/Switcher.tsx");
  for (const o of [
    { pageVisible: false, focus: "body" as const },
    { pageVisible: true, focus: "composer" as const },
  ]) {
    const w = world(o);
    const ac = new AbortController();
    mountSwitcherKey({ signal: ac.signal });
    const k = key({ code: "KeyK", key: "k", metaKey: true });
    w.win.dispatchEvent(k);
    expect(w.toggles()).toBe(0);
    expect(k.defaultPrevented).toBe(false);
    const e = key({ code: "Escape", key: "Escape" });
    w.doc.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
    ac.abort();
  }
});
