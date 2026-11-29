// A small popup menu: opens under its trigger, closes on outside click,
// Escape or a choice. Items are buttons, so Tab and Enter work.

import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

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
  const [place, setPlace] = useState<CSSProperties>({ visibility: "hidden" });
  // Fixed position from the trigger, so no scrolling parent clips the menu;
  // it opens upwards when there is no room below.
  useLayoutEffect(() => {
    if (!open || !box.current || !pop.current) return;
    const t = box.current.getBoundingClientRect();
    const h = pop.current.offsetHeight;
    const w = pop.current.offsetWidth;
    const top =
      t.bottom + 4 + h > window.innerHeight - 8 ? Math.max(8, t.top - 4 - h) : t.bottom + 4;
    const left =
      align === "end" ? Math.max(8, t.right - w) : Math.min(t.left, window.innerWidth - w - 8);
    setPlace({ top, left });
  }, [open, align]);
  useEffect(() => {
    if (!open) {
      setPlace({ visibility: "hidden" });
      return;
    }
    const down = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) close.current();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // BB closes the panel on Escape; the open menu takes it first.
      e.preventDefault();
      e.stopImmediatePropagation();
      close.current();
    };
    document.addEventListener("mousedown", down);
    window.addEventListener("keydown", key, true);
    // Focus the first item so the keyboard can continue.
    box.current?.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled)")?.focus();
    return () => {
      document.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key, true);
    };
  }, [open]);
  return (
    <div ref={box} className="relative">
      {children}
      {open ? (
        <div
          role="menu"
          ref={pop}
          style={place}
          className="fixed z-50 min-w-44 rounded-lg border border-border bg-popover p-1 text-sm text-popover-foreground shadow-lg"
        >
          {items.map((item, i) =>
            item.heading ? (
              <div key={`h${i}`} className="px-2 pb-0.5 pt-1.5 text-[11px] text-muted-foreground">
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
                className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-state-hover focus:bg-state-hover focus:outline-none disabled:opacity-40 ${item.danger ? "text-destructive-text" : ""}`}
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
        </div>
      ) : null}
    </div>
  );
}
