import { elementScroll, useVirtualizer } from "@tanstack/react-virtual";
import {
  isValidElement,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { chatRange } from "../lib/chatWindow.ts";

export type RowAccess = {
  mount: (id: string) => void;
  has: (id: string) => boolean;
};

type Props = {
  rows: ReactNode[];
  aliases: Map<string, string>;
  keep: (string | undefined)[];
  access: RefObject<RowAccess | null>;
  scroll: RefObject<HTMLDivElement | null>;
  measureRead: RefObject<() => void>;
  restorePage: () => void;
};

/** Up to this many rows all stay mounted. */
const ALL_MOUNTED = 32;

// The data page stays intact. Only the expensive row components are windowed.
// Short chats use the same DOM: crossing the limit must not remount the rows,
// or the reading position, focus and open blocks are lost.
export function ChatRows(props: Props) {
  const { rows } = props;
  if (!rows.length) return null;
  const keys: string[] = [];
  for (const row of rows) {
    if (!isValidElement(row) || row.key == null) return rows;
    keys.push(row.key);
  }
  if (new Set(keys).size !== rows.length) return rows;
  return <WindowedRows {...props} keys={keys} />;
}

function WindowedRows({
  rows,
  keys,
  aliases,
  keep,
  access,
  scroll,
  measureRead,
  restorePage,
}: Props & { keys: string[] }) {
  const container = useRef<HTMLDivElement>(null);
  const [target, setTarget] = useState<string>();
  const [showAll, setAll] = useState(false);
  const all = showAll || rows.length <= ALL_MOUNTED;
  const held = useRef(new Set<string>());
  const index = useCallback((id: string) => keys.indexOf(aliases.get(id) ?? id), [keys, aliases]);
  useEffect(() => {
    for (const key of held.current) if (index(key) < 0) held.current.delete(key);
  }, [index]);
  useImperativeHandle(
    access,
    () => ({
      has: (id) => index(id) >= 0,
      mount: (id) => {
        if (index(id) >= 0) flushSync(() => setTarget(id));
      },
    }),
    [index],
  );

  const keyAt = useCallback((i: number) => keys[i]!, [keys]);
  const list = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    count: rows.length,
    directDomUpdates: true,
    onChange: restorePage,
    getItemKey: keyAt,
    // React attaches the parent ref after the child's first layout effect on a cached page.
    getScrollElement: () =>
      scroll.current ??
      container.current?.closest<HTMLDivElement>("[data-agents-chat-list]") ??
      null,
    initialRect: { width: window.innerWidth, height: window.innerHeight },
    // The browser clamps the initial offset against the actual viewport, including the composer.
    initialOffset: (v) => v.getTotalSize(),
    estimateSize: (i) => (keyAt(i).startsWith("day:") ? 48 : 260),
    overscan: 5,
    // The chat already owns prepends, unread landings and following the end.
    anchorTo: "start",
    rangeExtractor: (range) => {
      if (all) return keys.map((_, i) => i);
      return chatRange(range, index, [...keep, target], held.current);
    },
    scrollToFn(offset, options, v) {
      // A newer wheel delta may have reached the element since the last scroll event.
      if (options.adjustments && v.isScrolling && v.scrollElement) {
        v.scrollElement.scrollBy({ top: options.adjustments, behavior: "instant" });
      } else elementScroll(offset, options, v);
    },
  });
  // Late Markdown growth above the viewport matters in both scroll directions.
  list.shouldAdjustScrollPositionOnItemSizeChange = (row, _delta, v) =>
    row.end <= (v.scrollElement?.scrollTop ?? v.scrollOffset ?? 0);

  const bind = useCallback(
    (el: HTMLDivElement | null) => {
      container.current = el;
      list.containerRef(el);
    },
    [list],
  );
  const items = list.getVirtualItems();
  useLayoutEffect(() => {
    measureRead.current();
  }, [items, measureRead]);
  useEffect(() => {
    const find = (e: KeyboardEvent) => {
      if ((!e.ctrlKey && !e.metaKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key !== "f" && !(key === "a" && container.current?.contains(document.activeElement)))
        return;
      if (key === "a" && document.activeElement?.matches("textarea,input,[contenteditable=true]"))
        return;
      flushSync(() => setAll(true));
    };
    const preserveSelection = () => {
      const selection = document.getSelection();
      if (!selection || selection.isCollapsed || !container.current?.contains(selection.anchorNode))
        return;
      for (const row of Array.from(
        container.current.querySelectorAll<HTMLElement>("[data-chat-key]"),
      )) {
        if (row.dataset.chatKey && selection.containsNode(row, true))
          held.current.add(row.dataset.chatKey);
      }
    };
    window.addEventListener("keydown", find, true);
    document.addEventListener("selectionchange", preserveSelection);
    return () => {
      window.removeEventListener("keydown", find, true);
      document.removeEventListener("selectionchange", preserveSelection);
    };
  }, []);
  const hold = (el: EventTarget | null) => {
    const row = el instanceof Element ? el.closest<HTMLElement>("[data-chat-key]") : null;
    if (row?.dataset.chatKey) held.current.add(row.dataset.chatKey);
  };
  return (
    <div
      ref={bind}
      data-chat-rows={rows.length}
      style={{ position: "relative", overflowAnchor: "none" }}
      onFocusCapture={(e) => hold(e.target)}
      onClickCapture={(e) => {
        if (e.target instanceof Element && e.target.closest("button,summary,input,textarea,a"))
          hold(e.target);
      }}
      onKeyDownCapture={(e) => {
        if (e.key === "Tab") setAll(true);
      }}
    >
      {!all && (
        <button type="button" className="sr-only focus:not-sr-only" onClick={() => setAll(true)}>
          Show all messages on this page
        </button>
      )}
      {items.map((item) => (
        <div
          key={item.key}
          data-chat-key={item.key}
          data-index={item.index}
          ref={list.measureElement}
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: "100%",
            display: "flow-root",
          }}
        >
          {rows[item.index]}
        </div>
      ))}
    </div>
  );
}
