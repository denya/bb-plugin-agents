// Live synchronous check for manifest skills on disk so configure() never
// returns an unknown skill id and causes BB to drop all agents_* tools.

import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Resolve the plugin's skills directory relative to this module (lib/ or dist/). */
export function defaultPluginSkillsDir(fromUrl = import.meta.url): string | null {
  const here = dirname(fileURLToPath(fromUrl));
  for (const p of [join(here, "..", "skills"), join(here, "skills")]) {
    try {
      if (statSync(p).isDirectory()) return p;
    } catch {}
  }
  return null;
}

/**
 * Filter declared plugin skill ids against skills/<id>/SKILL.md on disk.
 * Deduplicates ids preserving order; never caches across calls so a moved
 * plugin folder before reload is detected immediately.
 */
export function availablePluginSkills(
  ids: readonly string[],
  skillsDir: string | null,
): { skills: string[]; missing: string[] } {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    uniqueIds.push(id);
  }
  if (skillsDir === null) return { skills: [], missing: uniqueIds };
  const skills: string[] = [];
  const missing: string[] = [];
  for (const id of uniqueIds) {
    let ok = false;
    try {
      ok = statSync(join(skillsDir, id, "SKILL.md")).isFile();
    } catch {
      ok = false;
    }
    if (ok) skills.push(id);
    else missing.push(id);
  }
  return { skills, missing };
}
