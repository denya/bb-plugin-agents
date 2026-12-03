// The plugin installs and keeps its own protect-plugin hook (0.5.13, owner 02.12: the three
// bans must hold on a plain marketplace install with no command typed by the user, and an
// entry someone else's rewrite of ~/.claude/settings.json dropped comes back by itself).
// The hook itself still acts only in threads tied to agents (scripts/protect-plugin.sh);
// removing or disabling the plugin takes it out (hook-time check and the dispose check).
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ensureProtectHook,
  findOnPath,
  firstExecutable,
  type HookEnsure,
  hookRegistered,
} from "../scripts/protect-plugin.ts";

/** The plugin's folder: the one holding scripts/protect-plugin.ts above this module (source or dist). */
export function pluginRoot(from = fileURLToPath(import.meta.url)): string | null {
  let dir = dirname(from);
  for (let i = 0; i < 3; i++) {
    if (existsSync(join(dir, "scripts", "protect-plugin.ts"))) return dir;
    dir = dirname(dir);
  }
  return null;
}

/** Where bb ships its CLI on macOS when it is not on PATH. */
export const MAC_BB =
  "/Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/host-daemon/dist/bb";

export function ensurePluginHook(
  pluginId: string,
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  root = pluginRoot(),
): HookEnsure {
  if (!root)
    return {
      registered: hookRegistered(home),
      changed: [],
      problem: "the plugin's scripts folder was not found",
    };
  const path = env.PATH ?? "";
  const bun = [
    typeof process.versions.bun === "string" ? process.execPath : undefined,
    findOnPath("bun", path, [
      join(home, ".bun", "bin"),
      join(home, ".local", "share", "mise", "shims"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
    ]),
  ];
  const bb = [
    env.BB_CLI,
    findOnPath("bb", path, [join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]),
    MAC_BB,
  ];
  return ensureProtectHook({ home, srcDir: join(root, "scripts"), pluginId, repo: root, bun, bb });
}

/**
 * On dispose (a reload, a daemon stop, a disable or a removal: BB does not say which), a
 * detached check after a wait takes the hook out only if the plugin is then gone or
 * disabled. The plugin host runs on node, so the check runs on the bun the conf names.
 */
export function scheduleOrphanCheck(home = homedir()): boolean {
  const hooks = join(home, ".claude", "hooks");
  const copy = join(hooks, "protect-plugin.ts");
  if (!hookRegistered(home) || !existsSync(copy)) return false;
  let conf = "";
  try {
    conf = readFileSync(join(hooks, "protect-plugin.conf"), "utf8");
  } catch {}
  const bun = firstExecutable([/^PROTECT_BUN="?([^"\n]*)"?$/m.exec(conf)?.[1]]);
  if (!bun) return false;
  spawn(bun, [copy, "--cleanup-if-orphaned", "45"], {
    detached: true,
    stdio: "ignore",
    env: { PATH: process.env.PATH ?? "", HOME: home },
  }).unref();
  return true;
}
