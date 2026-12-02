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
  /** BB's data directory; null when unknown. */
  dataDir: string | null;
  /** The agents folder, ~ already expanded. */
  agentsRoot: string;
  home?: string;
  /** APFS and NTFS ignore case by default (Security, medium): ~/.BB/agents is ~/.bb/agents. */
  caseInsensitive?: boolean;
}): string | null {
  const home = input.home ?? homedir();
  const fold =
    input.caseInsensitive ?? (process.platform === "darwin" || process.platform === "win32");
  const n = (p: string) => (fold ? norm(p).toLowerCase() : norm(p));
  const real = n(join(home, ".bb", "agents"));
  const root = n(input.agentsRoot);
  const isReal = root === real || root.startsWith(`${real}/`);
  if (!isReal) return null;
  // Unknown data dir with the default folder: no proof this is the main server (Security, medium).
  if (!input.dataDir)
    return `The plugin could not tell which BB server it runs in, and the Agents folder is the default one (${norm(join(home, ".bb", "agents"))}). It does not start, so a second server never writes the main server's agents. Reload the plugin; if this repeats, set the "Agents folder" setting (agentsRoot).`;
  const data = norm(input.dataDir);
  if (n(input.dataDir) === n(join(home, ".bb"))) return null;
  return `This BB server runs on another data directory (${data}) but the Agents folder is the default one (${real}), which the main BB server uses. The plugin does not start here, so the two servers never write the same agents. Set the "Agents folder" setting of this server to a folder of its own (bb plugin config agents set agentsRoot <dir>), then reload the plugin.`;
}
