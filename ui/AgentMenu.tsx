// The agent row's menu, built from BB's own menu components (vendored from
// the @bb registry at BB's release tag), so it looks and behaves like the
// thread menus in BB's sidebar: the same 26 px rows, 12 px text, 16 px host
// icons and separators; arrows, Enter, Escape (focus back to the "…"
// button) and type-ahead come from the Radix primitives under them.
// The "…" button opens a DropdownMenu; a right-click on the row opens a
// ContextMenu with the same items. On a phone, as in BB, a long press on the
// row opens the same items as a bottom sheet.

import { Slot } from "@radix-ui/react-slot";
import { type ReactNode, useCallback, useRef } from "react";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import { Icon } from "@/components/ui/icon";
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuPortal,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "../components/ui/context-menu.tsx";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.tsx";

export { DropdownMenu, DropdownMenuTrigger };

export interface AgentMenuProps {
  sections: { id: string; name: string }[];
  /** The section the agent is in; null when unassigned. */
  here: string | null;
  onMove: (sectionId: string | null) => void;
  /** Absent where no name field can open (the house): no «New section…». */
  onNewSectionFor?: () => void;
  onArchive: () => void;
  /** Unread entries in the agent's chat; «Mark as read» is off at 0. */
  unread: number;
  onMarkRead: () => void;
}

const PARTS = {
  dropdown: {
    Content: DropdownMenuContent,
    Item: DropdownMenuItem,
    Check: DropdownMenuCheckboxItem,
    Label: DropdownMenuLabel,
    Separator: DropdownMenuSeparator,
    Sub: DropdownMenuSub,
    SubTrigger: DropdownMenuSubTrigger,
    SubContent: DropdownMenuSubContent,
    Portal: DropdownMenuPortal,
  },
  context: {
    Content: ContextMenuContent,
    Item: ContextMenuItem,
    Check: ContextMenuCheckboxItem,
    Label: ContextMenuLabel,
    Separator: ContextMenuSeparator,
    Sub: ContextMenuSub,
    SubTrigger: ContextMenuSubTrigger,
    SubContent: ContextMenuSubContent,
    Portal: ContextMenuPortal,
  },
} as const;

export function AgentMenuContent({
  kind,
  title,
  sections,
  here,
  onMove,
  onNewSectionFor,
  onArchive,
  unread,
  onMarkRead,
}: AgentMenuProps & { kind: keyof typeof PARTS; title: string }) {
  const { Content, Item, Check, Label, Separator, Sub, SubTrigger, SubContent, Portal } =
    PARTS[kind];
  // «New section…» opens a name field. While the menu plays its closing
  // animation it still holds focus, so the field opens once the menu is gone
  // (on a phone the sheet has no such step and the field opens at once).
  const compact = useIsCompactViewport();
  const newSectionAfterClose = useRef(false);
  const targets: { id: string | null; name: string }[] = sections.length
    ? [...sections, { id: null, name: "Unassigned" }]
    : [];
  // As BB's thread "…" menu: beside the button, top edges aligned; on a
  // phone the sheet is titled with the agent. A right-click menu opens at the
  // pointer.
  const placement =
    kind === "dropdown"
      ? { side: "right" as const, align: "start" as const, mobileTitle: title }
      : {};
  const sheet = kind === "dropdown" && compact;
  const sectionItems = targets.map((s) => (
    <Check
      key={s.id ?? ""}
      // Text in line with the icon rows; the check sits on the right.
      className="pl-8"
      checked={here === s.id}
      disabled={here === s.id}
      onSelect={() => onMove(s.id)}
    >
      {s.name}
    </Check>
  ));
  const newSection = onNewSectionFor ? (
    <Item
      onSelect={() => {
        if (sheet) onNewSectionFor();
        else newSectionAfterClose.current = true;
      }}
    >
      <Icon name="FolderPlus" fallback="Plus" />
      New section…
    </Item>
  ) : null;
  return (
    <Content
      {...placement}
      // React bubbles portal events to the row: a click must not open the
      // agent, a right-click inside the "…" menu must not open the row's menu.
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onCloseAutoFocus={(e) => {
        if (!newSectionAfterClose.current) return;
        newSectionAfterClose.current = false;
        e.preventDefault();
        onNewSectionFor?.();
      }}
    >
      <Item disabled={unread === 0} onSelect={onMarkRead}>
        <Icon name="CircleCheck" fallback="Check" />
        Mark as read
      </Item>
      {
        // «Move to» is a submenu of the sections (B-094), as BB's «Move to
        // project». A phone's sheet has no submenus: there the sections are
        // listed in place under a «Move to» label.
        sheet ? (
          <>
            <Separator />
            <Label inset>Move to</Label>
            {sectionItems}
            {newSection}
          </>
        ) : (
          <Sub>
            <SubTrigger>
              <Icon name="FolderOpen" fallback="Folder" />
              Move to
            </SubTrigger>
            <Portal>
              <SubContent>
                {sectionItems}
                {targets.length && newSection ? <Separator /> : null}
                {newSection}
              </SubContent>
            </Portal>
          </Sub>
        )
      }
      <Separator />
      <Item onSelect={onArchive}>
        <Icon name="Archive" />
        Archive
      </Item>
    </Content>
  );
}

const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP = 8;

// iOS would select the row's text or show its callout under a held finger.
const NO_CALLOUT = {
  WebkitTouchCallout: "none",
  WebkitUserSelect: "none",
  userSelect: "none",
} as const;

/**
 * The row the menu belongs to. Wide screens: a right-click opens the context
 * menu. Phones: a long press calls onLongPress (open the "…" menu, which is a
 * sheet there) and swallows the tap that would open the agent.
 *
 * The hold is timed on native touch events, as in 76b5a94: in the BB demo of
 * 30.11 a held finger on a phone did not open the menu, and that commit
 * recorded that touch pointer events did not reach the plugin's React
 * handlers there while touch events did. Native listeners do not depend on
 * React's event delegation, and events from the portaled menu do not reach
 * them.
 */
export function AgentMenuArea({
  title,
  menu,
  onLongPress,
  children,
}: {
  title: string;
  menu: AgentMenuProps;
  onLongPress: () => void;
  children: ReactNode;
}) {
  const compact = useIsCompactViewport();
  const hold = useRef(onLongPress);
  hold.current = onLongPress;
  const press = useRef<{ timer: number | null; x: number; y: number; fired: boolean }>({
    timer: null,
    x: 0,
    y: 0,
    fired: false,
  });
  const cleanup = useRef<(() => void) | null>(null);
  const touchRef = useCallback((el: HTMLElement | null) => {
    cleanup.current?.();
    cleanup.current = null;
    if (!el) return;
    const cancel = () => {
      if (press.current.timer !== null) window.clearTimeout(press.current.timer);
      press.current.timer = null;
    };
    const fire = () => {
      press.current.timer = null;
      press.current.fired = true;
      hold.current();
      // The finger lifts over the sheet's backdrop now, and the click it
      // makes would close the sheet it just opened (seen in Chromium touch
      // emulation, 01.12: the sheet slid back at once) or open the agent.
      const eat = (ev: Event) => {
        ev.preventDefault();
        ev.stopPropagation();
        press.current.fired = false;
      };
      window.addEventListener("click", eat, { capture: true, once: true });
      window.setTimeout(() => window.removeEventListener("click", eat, { capture: true }), 1000);
    };
    const start = (e: TouchEvent) => {
      cancel();
      press.current.fired = false;
      const t = e.touches[0];
      if (!t || e.touches.length > 1) return;
      press.current.x = t.clientX;
      press.current.y = t.clientY;
      press.current.timer = window.setTimeout(fire, LONG_PRESS_MS);
    };
    const move = (e: TouchEvent) => {
      const t = e.touches[0];
      if (!t) return;
      if (Math.hypot(t.clientX - press.current.x, t.clientY - press.current.y) > LONG_PRESS_SLOP)
        cancel();
    };
    // Android also reports the hold as a context menu.
    const context = (e: MouseEvent) => {
      e.preventDefault();
      if (press.current.fired) return;
      cancel();
      fire();
    };
    const passive = { passive: true } as const;
    el.addEventListener("touchstart", start, passive);
    el.addEventListener("touchmove", move, passive);
    el.addEventListener("touchend", cancel, passive);
    el.addEventListener("touchcancel", cancel, passive);
    el.addEventListener("contextmenu", context);
    cleanup.current = () => {
      cancel();
      el.removeEventListener("touchstart", start);
      el.removeEventListener("touchmove", move);
      el.removeEventListener("touchend", cancel);
      el.removeEventListener("touchcancel", cancel);
      el.removeEventListener("contextmenu", context);
    };
  }, []);
  if (compact) {
    return (
      <Slot ref={touchRef} style={NO_CALLOUT}>
        {children}
      </Slot>
    );
  }
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <AgentMenuContent kind="context" title={title} {...menu} />
    </ContextMenu>
  );
}
