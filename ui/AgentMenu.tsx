// The agent row's menu, built from BB's own menu components (vendored from
// the @bb registry at BB's release tag), so it looks and behaves like the
// thread menus in BB's sidebar: the same 26 px rows, 12 px text, 16 px host
// icons and separators; arrows, Enter, Escape (focus back to the "…"
// button) and type-ahead come from the Radix primitives under them.
// The "…" button opens a DropdownMenu; a right-click on the row opens a
// ContextMenu with the same items. On a phone, as in BB, a long press on the
// row opens the same items as a bottom sheet.

import { Slot } from "@radix-ui/react-slot";
import { type ReactNode, type SyntheticEvent, useRef } from "react";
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
  onNewSectionFor: () => void;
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
  const newSection = (
    <Item
      onSelect={() => {
        if (sheet) onNewSectionFor();
        else newSectionAfterClose.current = true;
      }}
    >
      <Icon name="FolderPlus" fallback="Plus" />
      New section…
    </Item>
  );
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
        onNewSectionFor();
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
                {targets.length ? <Separator /> : null}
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

/**
 * The row the menu belongs to. Wide screens: a right-click opens the context
 * menu. Phones: a long press calls onLongPress (open the "…" menu, which is a
 * sheet there) and swallows the tap that would open the agent.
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
  const press = useRef<{ timer: number | null; x: number; y: number; fired: boolean }>({
    timer: null,
    x: 0,
    y: 0,
    fired: false,
  });
  const cancel = () => {
    if (press.current.timer !== null) window.clearTimeout(press.current.timer);
    press.current.timer = null;
  };
  // The "…" menu is portaled out of the row but React still bubbles its
  // events here; only presses on the row itself count.
  const onRow = (e: SyntheticEvent) =>
    e.target instanceof Node && e.currentTarget.contains(e.target);
  if (compact) {
    return (
      <Slot
        onPointerDown={(e) => {
          press.current.fired = false;
          if (e.pointerType === "mouse" || !onRow(e)) return;
          cancel();
          press.current.x = e.clientX;
          press.current.y = e.clientY;
          press.current.timer = window.setTimeout(() => {
            press.current.timer = null;
            press.current.fired = true;
            onLongPress();
          }, LONG_PRESS_MS);
        }}
        onPointerMove={(e) => {
          const { x, y } = press.current;
          if (Math.hypot(e.clientX - x, e.clientY - y) > LONG_PRESS_SLOP) cancel();
        }}
        onPointerUp={cancel}
        onPointerCancel={cancel}
        onClickCapture={(e) => {
          if (!press.current.fired) return;
          press.current.fired = false;
          if (!onRow(e)) return;
          e.preventDefault();
          e.stopPropagation();
        }}
        onContextMenu={(e) => {
          // Android also reports the long press as a context menu.
          e.preventDefault();
          if (press.current.fired || !onRow(e)) return;
          cancel();
          press.current.fired = true;
          onLongPress();
        }}
      >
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
