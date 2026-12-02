// AGT-260 (incident 02.12 13:23 UTC): a second BB server started for testing,
// with its own data directory but the real HOME, loaded the user's real agents
// folder (the default ~/.bb/agents) for 40 s and rewrote it: front desks
// dropped, bindings wiped, tasks marked stopped, chat lines with ids the live
// plugin then reused. A BB server on another data directory never opens the
// agents folder of the default one: the plugin refuses to start instead.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Real path (a symlink to ~/.bb/agents is the same folder); as given when it does not exist. */
const norm = (p: string) => {
  const r = resolve(p);
  try {
    return realpathSync(r).replace(/\/+$/, "");
  } catch {
    return r.replace(/\/+$/, "");
  }
};

/** The refusal sentence, or null when this server may open the folder. */
export function foreignServerRefusal(input: {
  /** BB's data directory (system.config().dataDir); null when unknown. */
  dataDir: string | null;
  /** The agents folder, ~ already expanded. */
  agentsRoot: string;
  home?: string;
}): string | null {
  const home = input.home ?? homedir();
  if (!input.dataDir) return null;
  const data = norm(input.dataDir);
  if (data === norm(join(home, ".bb"))) return null;
  const real = norm(join(home, ".bb", "agents"));
  const root = norm(input.agentsRoot);
  if (root !== real && !root.startsWith(`${real}/`)) return null;
  return `This BB server runs on another data directory (${data}) but the Agents folder is the default one (${real}), which the main BB server uses. The plugin does not start here, so the two servers never write the same agents. Set the "Agents folder" setting of this server to a folder of its own (bb plugin config agents set agentsRoot <dir>), then reload the plugin.`;
}
