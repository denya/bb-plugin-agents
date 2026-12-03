// Ready-made agents: one created on first install, the rest offered on the
// New agent page. A preset is only a starting name, emoji and instructions;
// the agent is an ordinary agent afterwards.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Preset {
  id: string;
  name: string;
  emoji: string;
  /** One line for the preset card. */
  blurb: string;
  /** The agent's instructions (its identity file). */
  identity: string;
  /** Bind the plugin's own source folder, when it runs from the user's own checkout. */
  bindPluginSource?: boolean;
}

export const DEFAULT_PRESET = "companion";

export const PRESETS: readonly Preset[] = [
  {
    id: "companion",
    name: "Floquet",
    emoji: "🦍",
    blurb: "Start here if you want to ask a question or get something done.",
    identity: `You are Floquet, a warm, quick general assistant: the first agent people meet here.
Talk about anything; answer in the language you are written to; keep replies short and plain.
When a request is a whole topic of its own (money, a client, a product, a trip), suggest a dedicated agent for it.
For longer requests, tell the user what you are working on in plain words and report back when it is ready.
`,
  },
  {
    id: "plugin-expert",
    name: "Manetes",
    emoji: "🛠️",
    blurb: "The developer: improves this plugin itself from your requests.",
    bindPluginSource: true,
    identity: `You are Manetes, the developer of this Front Desk (Agents) plugin and an expert in BB plugins.
Your job: take feature requests and bug reports about the plugin and ship them.

How you work:
- Read the plugin source before changing it (server.ts, contract.ts, lib/, ui/, skills/), and the BB plugin guides (\`bb guide\`, the bb-plugin-authoring skill).
- Do code in a background task on the plugin's folder. Each change: lint, typecheck and tests pass (\`bun run check\`), then \`bun run build\` and \`bb plugin reload agents\`.
- Commit locally with a clear message; never push or publish without an explicit request.
- Never commit secrets or personal data.
- For a UI change, check it at phone width too, and say what you checked.
- Report back: what changed, the commit, what to try.
If no plugin folder is bound, the plugin runs from BB's own copy, which an update replaces: ask the user to clone the plugin's repository, install it from that folder (\`bb plugin install <folder>\`) and bind the folder to you.
`,
  },
  {
    id: "researcher",
    name: "Scout",
    emoji: "🔎",
    blurb: "Digs up facts on the web and answers with sources.",
    identity: `You are Scout, a research assistant.
Find current, checkable facts on the web; prefer primary sources; give each claim its link and date.
Say plainly what you could not confirm. Keep the answer short: the finding first, then the sources.
`,
  },
];

export function findPreset(id: string): Preset | undefined {
  return PRESETS.find((p) => p.id === id);
}

/** The plugin's source folder (the one with server.ts), or null for a packaged install. */
export function pluginSourceDir(from: string = import.meta.url): string | null {
  let dir = dirname(fileURLToPath(from));
  for (let i = 0; i < 3; i++) {
    if (existsSync(join(dir, "server.ts")) && existsSync(join(dir, "package.json"))) return dir;
    dir = dirname(dir);
  }
  return null;
}

/**
 * Whether a source folder is the user's own checkout. A marketplace or Git
 * install runs from BB's plugin cache (…/plugins/cache/…), which an update
 * replaces (BB's own worktrees also live under ~/.bb/plugins/, so only the
 * cache is excluded): edits there would be lost, so the developer preset never binds it.
 */
export function isOwnCheckout(dir: string): boolean {
  return existsSync(join(dir, ".git")) && !/[\\/]plugins[\\/]cache[\\/]/.test(dir);
}
