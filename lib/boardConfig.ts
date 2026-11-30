// Boards, one per project: a name, the project's backlog file (done.md beside
// it), the agents whose work it shows, and the loop's roles. Stored in the
// plugin's kv; until the user saves one, defaults are offered: one board for
// all agents and, when the plugin runs from a checkout with `.dev/backlog.md`,
// one for the plugin itself.

import { existsSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export {
  BOARDS_KEY,
  type BoardConfig,
  boardConfigSchema,
  boardConfigsSchema,
} from "./boardSchema.ts";

import type { BoardConfig } from "./boardSchema.ts";

const MAX_BACKLOG_BYTES = 2_000_000;

/** Why a backlog path cannot be used, or null when it can. */
export function backlogProblem(path: string | null): string | null {
  if (path === null || path === "") return null;
  if (!isAbsolute(path)) return "The backlog path must be absolute.";
  if (!path.endsWith(".md")) return "The backlog must be a Markdown (.md) file.";
  try {
    const s = statSync(path);
    if (!s.isFile()) return "The backlog path is not a file.";
    if (s.size > MAX_BACKLOG_BYTES) return "The backlog file is larger than 2 MB.";
  } catch {
    return "No file at that backlog path.";
  }
  return null;
}

/** Checks a list the page sends before it is saved. */
export function checkConfigs(list: BoardConfig[]): BoardConfig[] {
  const ids = new Set<string>();
  for (const b of list) {
    if (ids.has(b.id)) throw new Error(`Two boards share the id «${b.id}».`);
    ids.add(b.id);
    const problem = backlogProblem(b.backlog);
    if (problem) throw new Error(`${b.name}: ${problem}`);
  }
  return list.map((b) => ({ ...b, backlog: b.backlog || null }));
}

export function defaultConfigs(
  dev: string | null,
  slugs: readonly string[],
  projectName: string,
): BoardConfig[] {
  const has = (s: string) => (slugs.includes(s) ? s : null);
  const all: BoardConfig = {
    id: "all",
    name: "All agents",
    backlog: null,
    agents: [],
    lead: null,
    builder: null,
    designer: null,
  };
  if (!dev || !existsSync(join(dev, "backlog.md"))) return [all];
  // The plugin's own checkout: its usual team, where those agents exist.
  const team = ["lead", "forge", "designer", "architect"].filter((s) => slugs.includes(s));
  return [
    {
      id: "plugin",
      name: projectName,
      backlog: join(dev, "backlog.md"),
      agents: team,
      lead: has("lead"),
      builder: has("forge"),
      designer: has("designer"),
    },
    all,
  ];
}
