// What the agent chat header and the Agent tab show, and where each part of
// the Agent tab lives. Pure data, so the layout rules are tested.

export type PanelPart =
  | "files"
  | "starred"
  | "routines"
  | "settings"
  | "about"
  | "memory"
  | "skills"
  | "threads";

export interface PartInfo {
  /** Name in menus and tooltips. */
  label: string;
  /** App icon name: a host built-in or one of ui/icons.tsx (`agents-*`). */
  icon: string;
  /** A host built-in, shown if `icon` is missing. */
  fallback: string;
}

export const PARTS: Record<PanelPart, PartInfo> = {
  starred: { label: "Starred", icon: "Star", fallback: "Star" },
  // The files and links the agent made: its work, not a folder on disk.
  files: { label: "Artifacts", icon: "agents-artifacts", fallback: "File" },
  routines: { label: "Routines", icon: "agents-routines", fallback: "Clock" },
  about: { label: "About", icon: "Info", fallback: "Info" },
  settings: { label: "Settings", icon: "Settings", fallback: "Settings" },
  memory: { label: "Memory", icon: "agents-memory", fallback: "ListTodo" },
  skills: { label: "Skills", icon: "Zap", fallback: "Zap" },
  threads: { label: "Threads", icon: "MessageSquare", fallback: "MessageSquare" },
};

/**
 * Icon buttons in the chat header, left to right; the ⋯ menu follows them.
 * Routines are top level: the user looks at them often.
 */
export const HEADER_PARTS: readonly PanelPart[] = ["starred", "files", "routines"];

/** The ⋯ menu in the chat header: Threads, then Settings and its less-used sub-tabs. */
export const MENU_PARTS: readonly PanelPart[] = [
  "threads",
  "settings",
  "about",
  "memory",
  "skills",
];

/**
 * Top tabs of the Agent tab: the header buttons, Threads (the agent's matters
 * and work threads, B-068), then Settings.
 */
export type TopTab = "starred" | "files" | "routines" | "threads" | "settings";
export const TOP_TABS: ReadonlyArray<{ id: TopTab; label: string }> = [
  { id: "starred", label: "Starred" },
  { id: "files", label: "Artifacts" },
  { id: "routines", label: "Routines" },
  { id: "threads", label: "Threads" },
  { id: "settings", label: "Settings" },
];

/** Sub-tabs under Settings: the things looked at less often. */
export const SETTINGS_TABS: ReadonlyArray<{ id: PanelPart; label: string }> = [
  { id: "settings", label: "General" },
  { id: "about", label: "About" },
  { id: "memory", label: "Memory" },
  { id: "skills", label: "Skills" },
];

/** The top tab a part belongs to. */
export function topTabOf(part: PanelPart): TopTab {
  return part === "starred" || part === "files" || part === "routines" || part === "threads"
    ? part
    : "settings";
}

/** The part the Agent tab shows before the user picks one. */
export const DEFAULT_PART: PanelPart = "starred";

/**
 * The background-work panel beside the chat. Not a header icon of its own:
 * the "N working" status in the title toggles it on a wide window (shown only
 * while work runs; a phone has no room for it), and the ⋯ menu always has
 * it, first.
 */
export const BACKGROUND: PartInfo = {
  label: "Background work",
  icon: "agents-background",
  fallback: "Loader",
};

/** The background line in the ⋯ menu, with what runs or waits now. */
export function backgroundLabel(open: boolean, live: number): string {
  const base = open ? "Hide background work" : BACKGROUND.label;
  return live > 0 ? `${base} · ${live}` : base;
}

/** The routines button tooltip and tab, with the active count. */
export function routinesLabel(active: number): string {
  return active > 0 ? `Routines · ${active} active` : "Routines";
}
