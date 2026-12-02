// AGT-16: drag to reorder the agent list, with Pointer Events (mouse, pen and
// touch on one path). A mouse drag starts after a few pixels of movement; a
// finger must hold still for HOLD_MS first, so a swipe still scrolls the list
// and a tap still opens the agent. While dragging, the row follows the
// pointer, a placeholder marks where it lands, and the rows (and headers) in
// between slide out of the way with transforms; nothing re-renders until the
// drop. Where it lands comes from lib/reorder.ts.
//
// Listeners are native (addEventListener), not React props: BB has kept touch
// pointer events from the plugin's React handlers before (ui/AgentMenu.tsx).

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type DropAt, edgeSpeed, type LayoutItem, landing, shifts } from "../lib/reorder.ts";

const HOLD_MS = 280;
/** A finger that moves this far before the hold is scrolling (as AgentMenuArea's slop). */
const TOUCH_SLOP = 8;
const MOUSE_SLOP = 4;
const ANIM_MS = 150;
const EASE = "cubic-bezier(0.2, 0, 0, 1)";
const LIFT = "scale(1.02)";

interface Entry {
  el: HTMLElement;
  kind: "header" | "row";
  key: string;
  sectionId: string | null;
}

interface Press {
  slug: string;
  pointerId: number;
  touch: boolean;
  x: number;
  y: number;
  lastY: number;
  el: HTMLElement;
  timer: number | null;
}

interface Drag {
  slug: string;
  pointerId: number;
  el: HTMLElement;
  items: LayoutItem[];
  els: HTMLElement[];
  /** The pointer's y in list pixels when the drag started. */
  startY: number;
  pressY: number;
  originCenter: number;
  lastY: number;
  slot: number;
  at: DropAt | null;
  moved: boolean;
  scroller: HTMLElement;
  raf: number;
  /** Watches the row for its own long-press menu (Radix ContextMenu on a wide touch screen). */
  menuWatch: MutationObserver | null;
  reduce: boolean;
  box: { left: number; width: number; height: number };
}

interface Settle {
  slug: string;
  fromTop: number;
  dropped: boolean;
  reduce: boolean;
}

const reducedMotion = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function scrollerOf(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === "auto" || o === "scroll" || o === "overlay") && p.scrollHeight > p.clientHeight)
      return p;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

function edgesOf(s: HTMLElement): { top: number; bottom: number } {
  if (s === document.scrollingElement || s === document.documentElement)
    return { top: 0, bottom: window.innerHeight };
  const r = s.getBoundingClientRect();
  return { top: r.top, bottom: r.bottom };
}

/** Swallow the click that a finished drag would make (it would open the agent). */
function eatNextClick() {
  const eat = (ev: Event) => {
    ev.preventDefault();
    ev.stopPropagation();
  };
  window.addEventListener("click", eat, { capture: true, once: true });
  window.setTimeout(() => window.removeEventListener("click", eat, { capture: true }), 400);
}

/** The same, for a drag ended by Escape while the button or finger is still down. */
function eatClickAfterRelease(pointerId: number) {
  const done = (e: PointerEvent) => {
    if (e.type !== "pointerdown" && e.pointerId !== pointerId) return;
    for (const t of ["pointerup", "pointercancel", "pointerdown"] as const)
      window.removeEventListener(t, done, true);
    if (e.type === "pointerup") eatNextClick();
  };
  for (const t of ["pointerup", "pointercancel", "pointerdown"] as const)
    window.addEventListener(t, done, true);
}

/**
 * How a drag ends: "up" the pointer was released (a drop); "escape" the key,
 * the pointer still down; "cancel" the browser took the pointer, the window
 * lost focus, or the list went away; "menu" the row's long-press menu took
 * over (it eats its own click). None but "up" moves anything.
 */
type Ending = "up" | "escape" | "cancel" | "menu";

export function useListDrag({
  enabled,
  onDrop,
}: {
  enabled: boolean;
  /** Called once per drop that moved; the caller skips a drop onto the same place. */
  onDrop: (slug: string, at: DropAt) => void;
}) {
  const [dragging, setDragging] = useState<string | null>(null);
  const list = useRef<HTMLElement | null>(null);
  const placeholder = useRef<HTMLElement | null>(null);
  const entries = useRef(new Map<string, Entry>());
  const refs = useRef(new Map<string, (el: HTMLElement | null) => void>());
  const press = useRef<Press | null>(null);
  const drag = useRef<Drag | null>(null);
  const settle = useRef<Settle | null>(null);
  const live = useRef({ enabled, onDrop });
  live.current = { enabled, onDrop };

  // --- positioning -------------------------------------------------------

  const placeGap = useCallback((d: Drag, gapTop: number) => {
    const p = placeholder.current;
    if (!p) return;
    p.style.left = `${d.box.left}px`;
    p.style.width = `${d.box.width}px`;
    p.style.height = `${d.box.height}px`;
    p.style.top = "0px";
    p.style.transform = `translate3d(0, ${gapTop}px, 0)`;
  }, []);

  const update = useCallback(
    (clientY: number) => {
      const d = drag.current;
      const host = list.current;
      if (!d || !host) return;
      d.lastY = clientY;
      if (Math.abs(clientY - d.pressY) > MOUSE_SLOP) d.moved = true;
      const y = clientY - host.getBoundingClientRect().top;
      const dy = y - d.startY;
      d.el.style.transform = `translate3d(0, ${dy}px, 0) ${LIFT}`;
      const l = landing(d.items, d.slug, d.originCenter + dy);
      if (!l) return;
      d.at = { sectionId: l.sectionId, before: l.before };
      if (l.slot === d.slot) return;
      d.slot = l.slot;
      const by = shifts(d.items, d.slug, l.slot);
      d.els.forEach((el, i) => {
        if (el === d.el) return;
        const s = by[i] ?? 0;
        el.style.transform = s ? `translate3d(0, ${s}px, 0)` : "";
      });
      placeGap(d, l.gapTop);
    },
    [placeGap],
  );

  // --- ending --------------------------------------------------------------

  const stopPress = useCallback(() => {
    const p = press.current;
    if (p?.timer != null) window.clearTimeout(p.timer);
    press.current = null;
  }, []);

  const listeners = useRef<{ add: () => void; remove: () => void } | null>(null);

  const end = useCallback(
    (how: Ending) => {
      const d = drag.current;
      stopPress();
      listeners.current?.remove();
      if (!d) return;
      drag.current = null;
      cancelAnimationFrame(d.raf);
      d.menuWatch?.disconnect();
      try {
        if (d.el.hasPointerCapture(d.pointerId)) d.el.releasePointerCapture(d.pointerId);
      } catch {
        // The element may be gone.
      }
      document.body.style.removeProperty("user-select");
      document.body.style.removeProperty("-webkit-user-select");
      document.body.style.removeProperty("cursor");
      const dropped = how === "up" && d.moved && d.at !== null;
      settle.current = {
        slug: d.slug,
        fromTop: d.el.getBoundingClientRect().top,
        dropped,
        reduce: d.reduce,
      };
      // Any drag that began swallows its release's click (it would open the agent).
      if (how === "up") eatNextClick();
      else if (how === "escape") eatClickAfterRelease(d.pointerId);
      setDragging(null);
      if (dropped && d.at) live.current.onDrop(d.slug, d.at);
    },
    [stopPress],
  );

  const endRef = useRef(end);
  endRef.current = end;

  // After the drop's render: rows already stand where their transforms put
  // them, so the transforms go without a transition; only the lifted row
  // glides from the pointer into its slot. After an abort everything glides back.
  useLayoutEffect(() => {
    const s = settle.current;
    if (!s || dragging) return;
    settle.current = null;
    const all = [...entries.current.values()].map((e) => e.el);
    for (const el of all) {
      if (s.dropped || s.reduce) el.style.transition = "none";
      el.style.transform = "";
    }
    const row = entries.current.get(`r:${s.slug}`)?.el;
    if (row && !s.reduce) {
      row.style.transition = "none";
      const delta = s.fromTop - row.getBoundingClientRect().top;
      if (Math.abs(delta) >= 1) {
        row.style.transform = `translate3d(0, ${delta}px, 0)`;
        row.getBoundingClientRect();
        row.style.transition = `transform ${ANIM_MS}ms ${EASE}`;
        row.style.transform = "";
      }
    }
    const t = window.setTimeout(() => {
      for (const el of all) el.style.removeProperty("transition");
      if (row) row.style.removeProperty("transition");
    }, ANIM_MS + 50);
    return () => window.clearTimeout(t);
  });

  // --- starting ------------------------------------------------------------

  const begin = useCallback(() => {
    const p = press.current;
    const host = list.current;
    if (!p || !host || drag.current) return;
    if (p.timer != null) window.clearTimeout(p.timer);
    p.timer = null;
    const top = host.getBoundingClientRect().top;
    const measured = [...entries.current.values()]
      .filter((e) => e.el.isConnected)
      .map((e) => {
        const r = e.el.getBoundingClientRect();
        return { e, top: r.top - top, height: r.height, left: r.left, width: r.width };
      })
      .sort((a, b) => a.top - b.top || (a.e.kind === "header" ? -1 : 1));
    const me = measured.find((m) => m.e.kind === "row" && m.e.key === p.slug);
    if (!me) return;
    const reduce = reducedMotion();
    const hostLeft = host.getBoundingClientRect().left;
    const d: Drag = {
      slug: p.slug,
      pointerId: p.pointerId,
      el: me.e.el,
      items: measured.map((m) => ({
        kind: m.e.kind,
        key: m.e.key,
        sectionId: m.e.sectionId,
        top: m.top,
        height: m.height,
      })),
      els: measured.map((m) => m.e.el),
      startY: p.y - top,
      pressY: p.y,
      originCenter: me.top + me.height / 2,
      lastY: p.lastY,
      slot: -1,
      at: null,
      moved: false,
      scroller: scrollerOf(host),
      raf: 0,
      menuWatch: null,
      reduce,
      box: { left: me.left - hostLeft, width: me.width, height: me.height },
    };
    drag.current = d;
    for (const el of d.els)
      el.style.transition = el === d.el || reduce ? "none" : `transform ${ANIM_MS}ms ${EASE}`;
    if (!p.touch) {
      try {
        d.el.setPointerCapture(p.pointerId);
      } catch {
        // Capture is a convenience: window listeners still see the moves.
      }
      document.body.style.cursor = "grabbing";
    }
    document.body.style.userSelect = "none";
    document.body.style.setProperty("-webkit-user-select", "none");
    window.getSelection()?.removeAllRanges();
    setDragging(p.slug);
    update(p.lastY);
    const tick = () => {
      const cur = drag.current;
      if (!cur) return;
      if (cur.moved) {
        const { top: t, bottom: b } = edgesOf(cur.scroller);
        const speed = edgeSpeed(cur.lastY, t, b);
        if (speed) {
          const before = cur.scroller.scrollTop;
          cur.scroller.scrollTop = before + speed;
          if (cur.scroller.scrollTop !== before) update(cur.lastY);
        }
      }
      cur.raf = requestAnimationFrame(tick);
    };
    d.raf = requestAnimationFrame(tick);
    // On a wide touch screen the row's context menu opens on its own hold
    // (700 ms) and marks the row data-state="open": a row that has not moved
    // yet gives way to it, as on a phone.
    if (p.touch && typeof MutationObserver === "function") {
      d.menuWatch = new MutationObserver(() => {
        if (drag.current === d && !d.moved && d.el.getAttribute("data-state") === "open")
          endRef.current("menu");
      });
      d.menuWatch.observe(d.el, { attributes: true, attributeFilter: ["data-state"] });
    }
  }, [update]);

  // Window listeners for one press: moves, the lift, Escape and losing focus.
  if (!listeners.current) {
    const move = (e: PointerEvent) => {
      const p = press.current;
      if (drag.current) {
        if (e.pointerId === drag.current.pointerId) update(e.clientY);
        return;
      }
      if (!p || e.pointerId !== p.pointerId) return;
      p.lastY = e.clientY;
      const far = Math.hypot(e.clientX - p.x, e.clientY - p.y);
      if (p.touch) {
        // Moved before the hold: the finger scrolls, no drag.
        if (far > TOUCH_SLOP) {
          stopPress();
          listeners.current?.remove();
        }
      } else if (far > MOUSE_SLOP) {
        begin();
      }
    };
    const up = (e: PointerEvent) => {
      const id = drag.current?.pointerId ?? press.current?.pointerId;
      if (e.pointerId !== id) return;
      if (drag.current) {
        // A finger that lifted the row and let go without moving drops
        // nothing; its click is eaten so the agent does not open.
        end("up");
      } else {
        stopPress();
        listeners.current?.remove();
      }
    };
    const cancel = (e: PointerEvent) => {
      const id = drag.current?.pointerId ?? press.current?.pointerId;
      if (e.pointerId === id) end("cancel");
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !drag.current) return;
      e.preventDefault();
      e.stopPropagation();
      end("escape");
    };
    const blur = () => end("cancel");
    let on = false;
    listeners.current = {
      add: () => {
        if (on) return;
        on = true;
        window.addEventListener("pointermove", move, true);
        window.addEventListener("pointerup", up, true);
        window.addEventListener("pointercancel", cancel, true);
        window.addEventListener("keydown", key, true);
        window.addEventListener("blur", blur);
      },
      remove: () => {
        if (!on) return;
        on = false;
        window.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", up, true);
        window.removeEventListener("pointercancel", cancel, true);
        window.removeEventListener("keydown", key, true);
        window.removeEventListener("blur", blur);
      },
    };
  }

  useEffect(() => () => end("cancel"), [end]);
  useEffect(() => {
    if (!enabled) end("cancel");
  }, [enabled, end]);

  // --- refs ----------------------------------------------------------------

  const register = useCallback(
    (kind: "header" | "row", key: string, sectionId: string | null) => {
      const id = `${kind === "row" ? "r" : "h"}:${key}`;
      const cacheKey = `${id}|${sectionId ?? ""}`;
      const cached = refs.current.get(cacheKey);
      if (cached) return cached;
      let off: (() => void) | null = null;
      let mine: HTMLElement | null = null;
      const ref = (el: HTMLElement | null) => {
        off?.();
        off = null;
        // A row that moved section has a new element under the same id by now.
        if (mine && entries.current.get(id)?.el === mine) entries.current.delete(id);
        mine = el;
        if (!el) return;
        entries.current.set(id, { el, kind, key, sectionId });
        if (kind !== "row") return;
        const down = (e: PointerEvent) => {
          if (!live.current.enabled || drag.current || press.current) return;
          if (!e.isPrimary || e.button !== 0 || e.ctrlKey) return;
          if ((e.target as Element | null)?.closest?.("[data-no-drag]")) return;
          const touch = e.pointerType === "touch";
          press.current = {
            slug: key,
            pointerId: e.pointerId,
            touch,
            x: e.clientX,
            y: e.clientY,
            lastY: e.clientY,
            el,
            timer: touch ? window.setTimeout(begin, HOLD_MS) : null,
          };
          listeners.current?.add();
        };
        // Once the row is lifted, the finger drags it instead of the page.
        const touchmove = (e: TouchEvent) => {
          if (drag.current?.slug === key && e.cancelable) e.preventDefault();
        };
        // The avatar image would start the browser's own drag.
        const nativeDrag = (e: DragEvent) => {
          if (live.current.enabled) e.preventDefault();
        };
        const lost = (e: PointerEvent) => {
          if (drag.current?.slug === key && e.pointerId === drag.current.pointerId) end("cancel");
        };
        el.addEventListener("pointerdown", down);
        el.addEventListener("touchmove", touchmove, { passive: false });
        el.addEventListener("dragstart", nativeDrag);
        el.addEventListener("lostpointercapture", lost);
        off = () => {
          el.removeEventListener("pointerdown", down);
          el.removeEventListener("touchmove", touchmove);
          el.removeEventListener("dragstart", nativeDrag);
          el.removeEventListener("lostpointercapture", lost);
        };
      };
      refs.current.set(cacheKey, ref);
      return ref;
    },
    [begin, end],
  );

  const rowRef = useCallback(
    (slug: string, sectionId: string | null) => register("row", slug, sectionId),
    [register],
  );
  const headerRef = useCallback(
    (sectionId: string | null) => register("header", sectionId ?? "", sectionId),
    [register],
  );
  const listRef = useCallback((el: HTMLElement | null) => {
    list.current = el;
  }, []);
  const placeholderRef = useCallback(
    (el: HTMLElement | null) => {
      placeholder.current = el;
      const d = drag.current;
      if (!el || !d) return;
      const l = landing(d.items, d.slug, d.originCenter + (d.lastY - d.pressY));
      placeGap(d, l?.gapTop ?? 0);
      el.style.transition = d.reduce ? "none" : `transform ${ANIM_MS}ms ${EASE}`;
    },
    [placeGap],
  );

  return {
    /** The slug being dragged, for the lifted row's look and the placeholder. */
    dragging,
    listRef,
    rowRef,
    headerRef,
    placeholderRef,
    /** Abort a press or a drag without moving anything (e.g. the menu opened). */
    cancel: useCallback(() => end("menu"), [end]),
    /** True once a drag has moved: a long-press menu should not open then. */
    moved: useCallback(() => !!drag.current?.moved, []),
  };
}
