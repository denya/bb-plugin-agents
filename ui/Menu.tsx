// A small popup menu: opens under its trigger, closes on outside click,
// Escape or a choice. Items are buttons, so Tab and Enter work.

import { type ReactNode, useEffect, useRef } from "react";

export interface MenuItem {
  label: string;
  onSelect?: () => void;
  disabled?: boolean;
  danger?: boolean;
  /** A muted heading line, not clickable. */
  heading?: boolean;
  checked?: boolean;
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
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    // Focus the first item so the keyboard can continue.
    box.current?.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled)")?.focus();
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open, onClose]);
  return (
    <div ref={box} className="relative">
      {children}
      {open ? (
        <div
          role="menu"
          className={`absolute top-full z-50 mt-1 min-w-44 rounded-lg border border-border bg-popover p-1 text-sm text-popover-foreground shadow-lg ${align === "end" ? "right-0" : "left-0"}`}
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
                <span className="w-3 text-xs">{item.checked ? "✓" : ""}</span>
                <span className="truncate">{item.label}</span>
              </button>
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}
