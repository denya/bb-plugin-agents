// A small popup menu: opens under its trigger, closes on outside click,
// Escape or a choice. Items are buttons, so Tab and Enter work.
//
// The popup is portaled to <body>. Rendered in place, `position: fixed`
// is fixed to the nearest ancestor that is a containing block (contain,
// transform, filter; container-type where the engine gives it layout
// containment) instead of the window. BB's page header is a
// `@container/page-header`; when it became such a block, the ⋯ menu sat
// off by the header's own offset and was clipped by the overflow-hidden
// chat column, so the button looked dead. The portal also carries BB's
// overlay marks, so the desktop app's window-drag header does not swallow
// clicks on it and BB counts it as inside this plugin.

import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { placeMenu } from "../lib/menuPlace.ts";
import { usePortalScopeProps } from "../lib/portal-scope.ts";

export interface MenuItem {
  label: string;
  onSelect?: () => void;
  disabled?: boolean;
  danger?: boolean;
  /** A muted heading line, not clickable. */
  heading?: boolean;
  checked?: boolean;
  /** A host icon in place of the check column. */
  icon?: ReactNode;
}

export function Menu({
  open,
  onClose,
  items,
  align = "end",
  children,
}: {
  open: boolean;
  onClose: () => void;
  items: MenuItem[];
  align?: "start" | "end";
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const scope = usePortalScopeProps();
  const [place, setPlace] = useState<CSSProperties>({ visibility: "hidden" });
  // Fixed position from the trigger; the portal makes it window coordinates.
  useLayoutEffect(() => {
    if (!open || !box.current || !pop.current) return;
    setPlace(
      placeMenu(
        box.current.getBoundingClientRect(),
        { width: pop.current.offsetWidth, height: pop.current.offsetHeight },
        { width: window.innerWidth, height: window.innerHeight },
        align,
      ),
    );
  }, [open, align]);
  useEffect(() => {
    if (!open) {
      setPlace({ visibility: "hidden" });
      return;
    }
    // The trigger toggles the menu itself; the popup handles its own clicks.
    const inside = (t: EventTarget | null) =>
      t instanceof Node && !!(box.current?.contains(t) || pop.current?.contains(t));
    const down = (e: PointerEvent) => {
      if (!inside(e.target)) close.current();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // BB closes the panel on Escape; the open menu takes it first.
      e.preventDefault();
      e.stopImmediatePropagation();
      close.current();
    };
    document.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    // Focus the first item so the keyboard can continue.
    pop.current?.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled)")?.focus();
    return () => {
      document.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [open]);
  return (
    <div ref={box} className="relative">
      {children}
      {open
        ? createPortal(
            <div
              {...scope}
              role="menu"
              ref={pop}
              style={place}
              // React bubbles portal events to the trigger's parents (a
              // clickable row, a drag handle): the popup keeps its own.
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => e.stopPropagation()}
              onPointerDown={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
              className="fixed z-50 min-w-44 rounded-lg border border-border bg-popover p-1 text-sm text-popover-foreground shadow-lg"
            >
              {items.map((item, i) =>
                item.heading ? (
                  <div
                    key={`h${i}`}
                    className="px-2 pb-0.5 pt-1.5 text-[11px] text-muted-foreground"
                  >
                    {item.label}
                  </div>
                ) : (
                  <button
                    key={`i${i}`}
                    type="button"
                    role="menuitem"
                    disabled={item.disabled}
                    onClick={(e) => {
                      e.stopPropagation();
                      onClose();
                      item.onSelect?.();
                    }}
                    className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left max-md:min-h-11 hover:bg-state-hover focus:bg-state-hover focus:outline-none disabled:opacity-40 ${item.danger ? "text-destructive-text" : ""}`}
                  >
                    {item.icon ? (
                      <span
                        className={`flex w-4 shrink-0 justify-center ${item.danger ? "" : "text-muted-foreground"}`}
                      >
                        {item.icon}
                      </span>
                    ) : (
                      <span className="w-3 text-xs">{item.checked ? "✓" : ""}</span>
                    )}
                    <span className="truncate">{item.label}</span>
                  </button>
                ),
              )}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
