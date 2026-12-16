// B-077: a front desk puts a worker's thread into a named BB sidebar section.
// These are bb core thread sections (`sec_…`, `bb thread section list`), not
// the plugin's own agent-panel sections (`s_…`, store.sections).

import type { Sdk } from "./runtime.ts";

export interface SidebarSection {
  id: string;
  name: string;
}

type SectionLister = { threadSections: Pick<Sdk["threadSections"], "list"> };
type SectionWriter = { threadSections: Pick<Sdk["threadSections"], "list" | "create"> };
const matterSections = new WeakMap<SectionWriter, Map<string, Promise<SidebarSection>>>();

/** Coalesce lookups and creation for concurrent placements of the same name. */
export async function ensureSidebarSection(
  sdk: SectionWriter,
  name: string,
): Promise<SidebarSection> {
  const sections = matterSections.get(sdk) ?? new Map<string, Promise<SidebarSection>>();
  matterSections.set(sdk, sections);
  let pending = sections.get(name);
  if (!pending) {
    pending = sdk.threadSections
      .list()
      .then((all) => all.find((s) => s.name === name) ?? sdk.threadSections.create({ name }));
    sections.set(name, pending);
  }
  try {
    return await pending;
  } finally {
    // Only calls at the same time share an answer: the user may delete or rename it later.
    if (sections.get(name) === pending) sections.delete(name);
  }
}

/**
 * The sidebar section `value` names: its id, else its exact name, else a name
 * that matches ignoring case and spaces. Throws when none or several match.
 */
export async function resolveSidebarSection(
  sdk: SectionLister,
  value: string,
): Promise<SidebarSection> {
  const want = value.trim();
  if (!want) throw new Error("Section is empty. Pass a section id (sec_…) or its name.");
  const all = (await sdk.threadSections.list()).map((s) => ({ id: s.id, name: s.name }));
  const byId = all.find((s) => s.id === want);
  if (byId) return byId;
  const exact = all.filter((s) => s.name === want);
  const fold = (s: string) => s.toLocaleLowerCase().replace(/\s+/g, " ").trim();
  const loose = exact.length ? exact : all.filter((s) => fold(s.name) === fold(want));
  if (loose.length === 1) return loose[0] as SidebarSection;
  const names = all.map((s) => `«${s.name}» (${s.id})`).join(", ") || "none";
  if (loose.length > 1)
    throw new Error(
      `Several sidebar sections are named «${want}»: ${loose.map((s) => s.id).join(", ")}. Pass the id.`,
    );
  throw new Error(
    `No sidebar section «${want}». Sections: ${names}. Use one of them, or ask the user to create it.`,
  );
}

/** Shows an existing worker thread in the sidebar, inside `section`. */
export async function showInSection(
  sdk: { threads: Pick<Sdk["threads"], "update"> },
  threadId: string,
  section: SidebarSection,
): Promise<void> {
  await sdk.threads.update({ threadId, sectionId: section.id, visibility: "visible" });
}

/** A thread as BB lists it: only what its place reads. */
export interface PlacedThread {
  parentThreadId: string | null;
  visibility?: string | null;
  sectionId: string | null;
  archivedAt?: number | string | null;
  deletedAt?: number | string | null;
}

/**
 * AGT-467 (D-088): where the user put a thread the plugin replaces. The plugin
 * starts its threads hidden or under the agent's chat; a shown, top-level one
 * was placed by the user (or by the plugin on the user's word), and its
 * successor goes to the same place, "Threads" (no section) included.
 */
export function userPlacement(t: PlacedThread | null): { sectionId: string | null } | null {
  if (!t || t.parentThreadId !== null || t.archivedAt || t.deletedAt) return null;
  if (t.visibility && t.visibility !== "visible") return null;
  return { sectionId: t.sectionId };
}

/** The live place of a replaced thread; null when it is hidden, nested or gone. */
export async function placementOf(
  sdk: { threads: Pick<Sdk["threads"], "get"> },
  threadId: string | null | undefined,
): Promise<{ sectionId: string | null } | null> {
  if (!threadId) return null;
  return userPlacement(await sdk.threads.get({ threadId }).catch(() => null));
}
