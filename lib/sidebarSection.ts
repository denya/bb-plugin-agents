// B-077: a front desk puts a worker's thread into a named BB sidebar section.
// These are bb core thread sections (`sec_…`, `bb thread section list`), not
// the plugin's own agent-panel sections (`s_…`, store.sections).

import type { Sdk } from "./runtime.ts";

export interface SidebarSection {
  id: string;
  name: string;
}

type SectionLister = { threadSections: Pick<Sdk["threadSections"], "list"> };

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
