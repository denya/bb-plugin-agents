// The agent row's menu, built from BB's own menu components (vendored from
// the @bb registry at BB's release tag), so it looks and behaves like the
// thread menus in BB's sidebar: the same 26 px rows, 12 px text, 16 px host
// icons and separators; arrows, Enter, Escape (focus back to the "…"
// button) and type-ahead come from the Radix primitives under them.
// The "…" button opens a DropdownMenu (a bottom sheet on a phone, as BB's
// does); a right-click on the row opens a ContextMenu with the same items.

import { useRef } from "react";
import { Icon } from "@/components/ui/icon";
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../components/ui/context-menu.tsx";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.tsx";

export { ContextMenu, ContextMenuTrigger, DropdownMenu, DropdownMenuTrigger };

export interface AgentMenuProps {
  sections: { id: string; name: string }[];
  /** The section the agent is in; null when unassigned. */
  here: string | null;
  onMove: (sectionId: string | null) => void;
  onNewSectionFor: () => void;
  onArchive: () => void;
}

const PARTS = {
  dropdown: {
    Content: DropdownMenuContent,
    Item: DropdownMenuItem,
    Check: DropdownMenuCheckboxItem,
    Label: DropdownMenuLabel,
    Separator: DropdownMenuSeparator,
  },
  context: {
    Content: ContextMenuContent,
    Item: ContextMenuItem,
    Check: ContextMenuCheckboxItem,
    Label: ContextMenuLabel,
    Separator: ContextMenuSeparator,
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
}: AgentMenuProps & { kind: keyof typeof PARTS; title: string }) {
  const { Content, Item, Check, Label, Separator } = PARTS[kind];
  // «New section…» opens a name field that saves on blur; returning focus to
  // the "…" button on close would blur it at once.
  const keepFocus = useRef(false);
  const targets: { id: string | null; name: string }[] = sections.length
    ? [...sections, { id: null, name: "Unassigned" }]
    : [];
  // The "…" menu hangs from the button's right edge and, on a phone, its
  // sheet is titled with the agent; a right-click menu opens at the pointer.
  const placement = kind === "dropdown" ? { align: "end" as const, mobileTitle: title } : {};
  return (
    <Content
      {...placement}
      // React bubbles portal events to the row: a click must not open the agent.
      onClick={(e) => e.stopPropagation()}
      onCloseAutoFocus={(e) => {
        if (keepFocus.current) e.preventDefault();
        keepFocus.current = false;
      }}
    >
      <Label inset>Move to</Label>
      {targets.map((s) => (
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
      ))}
      <Item
        onSelect={() => {
          keepFocus.current = true;
          onNewSectionFor();
        }}
      >
        <Icon name="FolderPlus" fallback="Plus" />
        New section…
      </Item>
      <Separator />
      <Item onSelect={onArchive}>
        <Icon name="Archive" />
        Archive
      </Item>
    </Content>
  );
}
