import { expect, test } from "bun:test";
import {
  EDGE_LOAD_PX,
  edgeLoad,
  nextQuestion,
  nextWaiting,
  showToEnd,
  waitingInChat,
} from "./chatNav.ts";
import type { WaitingItem } from "./waiting.ts";

const item = (ref: string, entryId: string | null): WaitingItem => ({
  ref,
  title: ref,
  type: "approval",
  entryId,
  threadId: `thr_${ref}`,
  routed: false,
  text: "",
});

test("nextWaiting goes through the cards in chat order and wraps round", () => {
  const items = [
    item("b", "c_000090"),
    item("a", "c_000010"),
    item("x", null),
    item("c", "c_000200"),
  ];
  expect(waitingInChat(items).map((i) => i.ref)).toEqual(["a", "b", "c"]);
  expect(nextQuestion(items, items.slice(2), null)?.ref).toBe("c");
  expect(nextQuestion(items, items, "c_000200")?.ref).toBe("x");
  expect(nextQuestion(items, items, "x")?.ref).toBe("a");
  expect(nextWaiting(items, null)?.ref).toBe("a");
  expect(nextWaiting(items, "c_000010")?.ref).toBe("b");
  expect(nextWaiting(items, "c_000090")?.ref).toBe("c");
  expect(nextWaiting(items, "c_000200")?.ref).toBe("a");
  {
    // "b" (c_000090) was shown, then answered: the next is the one after where it sat.
    const items = [item("a", "c_000010"), item("c", "c_000200")];
    expect(nextWaiting(items, "c_000090")?.ref).toBe("c");
  }
  expect(nextWaiting([item("x", null)], null)).toBeNull();
  expect(nextWaiting([], "c_000001")).toBeNull();
});

test("message navigation stays outside the scrolling text, including older windows", async () => {
  const chat = await Bun.file(new URL("../ui/Chat.tsx", import.meta.url)).text();
  const nav = chat.slice(
    chat.indexOf('aria-label="Message navigation"'),
    chat.indexOf("</nav>", chat.indexOf('aria-label="Message navigation"')),
  );
  expect(chat.indexOf('aria-label="Message navigation"')).toBeGreaterThan(
    chat.indexOf("<RunningBar"),
  );
  expect(nav).toContain("onClick={toUnread}");
  expect(nav).toContain("toNewBelow : toLatest");
  expect(nav).not.toMatch(/absolute|fixed|sticky/);

  const g = (scrollTop: number) => ({ scrollTop, scrollHeight: 10_000, clientHeight: 800 });
  expect(showToEnd(g(9200), false)).toBe(false);
  expect(showToEnd(g(9200 - 1000), false)).toBe(false);
  expect(showToEnd(g(9200 - 1300), false)).toBe(true);
  expect(showToEnd(g(9200), true)).toBe(true);
  expect(showToEnd({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }, false)).toBe(false);
});

test("edgeLoad: older near the top on the way up, newer near the bottom of a window", () => {
  const base = {
    scrollTop: 100,
    scrollHeight: 20_000,
    clientHeight: 800,
    hasMore: true,
    hasNewer: false,
    inWindow: false,
    busy: false,
    ownScroll: true,
    dy: -40,
  };
  expect(edgeLoad(base)).toBe("older");
  expect(edgeLoad({ ...base, dy: 40 })).toBeNull();
  expect(edgeLoad({ ...base, scrollTop: EDGE_LOAD_PX + 1 })).toBeNull();
  expect(edgeLoad({ ...base, hasMore: false })).toBeNull();
  expect(edgeLoad({ ...base, busy: true })).toBeNull();
  expect(edgeLoad({ ...base, ownScroll: false })).toBeNull();
  const bottom = { ...base, scrollTop: 20_000 - 800 - 50, dy: 40, inWindow: true, hasNewer: true };
  expect(edgeLoad(bottom)).toBe("newer");
  expect(edgeLoad({ ...bottom, inWindow: false })).toBeNull();
  expect(edgeLoad({ ...bottom, hasNewer: false })).toBeNull();
});
