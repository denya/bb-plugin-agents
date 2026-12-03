// AGT-324 (D-023, owner 03.12): the plugin installs nothing into a provider's global
// configuration. Versions 0.5.13–0.5.18 installed a Claude Code protect hook into
// ~/.claude; on load the plugin takes its leftovers out once. Every other setting and
// hook stays as it is; a clean ~/.claude is not touched at all.
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/** A settings.json hook command that ran the removed hook (bare path or guarded form). */
export const isProtectCommand = (c: unknown): boolean =>
  typeof c === "string" && /(^|[\s"'/])protect-plugin\.sh(["'\s;]|$)/.test(c);

const HOOK_FILES = ["protect-plugin.sh", "protect-plugin.ts", "protect-plugin.conf"];

type Settings = { hooks?: Record<string, unknown> & { PreToolUse?: unknown } };
type Entry = { hooks?: Array<{ command?: unknown }> };

export interface Leftovers {
  /** settings.json still runs the hook. */
  entry: boolean;
  /** Paths of hook files, the old backup and the who cache that still exist. */
  files: string[];
  /** settings.json exists but is not JSON: never rewritten. */
  unreadable: boolean;
}

function paths(home: string) {
  const claude = join(home, ".claude");
  const settings = join(claude, "settings.json");
  return {
    settings,
    files: [
      ...HOOK_FILES.map((f) => join(claude, "hooks", f)),
      `${settings}.bak-protect-plugin`,
      join(home, ".bb", "protect-plugin-who"),
    ],
  };
}

function readSettings(file: string): { text: string; json: Settings | null } | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    return { text, json: JSON.parse(text) as Settings };
  } catch {
    return { text, json: null };
  }
}

const hasEntry = (j: Settings): boolean =>
  Array.isArray(j.hooks?.PreToolUse) &&
  (j.hooks.PreToolUse as Entry[]).some((e) =>
    (e.hooks ?? []).some((h) => isProtectCommand(h.command)),
  );

/** What of the removed hook is still in <home>: read only. */
export function hookLeftovers(home: string): Leftovers {
  const p = paths(home);
  const s = readSettings(p.settings);
  return {
    entry: !!s?.json && hasEntry(s.json),
    files: p.files.filter((f) => existsSync(f)),
    unreadable: !!s && !s.json,
  };
}

/**
 * Takes the removed hook's leftovers out of <home>: its settings.json entry (every other
 * hook and key stays; written by atomic rename, through a settings link to its target),
 * its files, the old backup and the who cache. Nothing there: nothing is read-modify-written.
 */
export function removeHookLeftovers(home: string): Leftovers {
  const p = paths(home);
  const found = hookLeftovers(home);
  if (found.entry) {
    const s = readSettings(p.settings);
    const j = s?.json;
    if (j?.hooks) {
      const kept = (j.hooks.PreToolUse as Entry[])
        .map((e) => ({ ...e, hooks: (e.hooks ?? []).filter((h) => !isProtectCommand(h.command)) }))
        .filter((e) => e.hooks.length > 0);
      if (kept.length) j.hooks.PreToolUse = kept;
      else delete j.hooks.PreToolUse;
      if (!Object.keys(j.hooks).length) delete j.hooks;
      let target = p.settings;
      try {
        if (lstatSync(target).isSymbolicLink()) target = realpathSync(target);
      } catch {}
      const tmp = `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
      try {
        writeFileSync(tmp, `${JSON.stringify(j, null, 2)}\n`, { mode: 0o600, flag: "wx" });
        renameSync(tmp, target);
      } catch {
        rmSync(tmp, { force: true });
      }
    }
  }
  for (const f of found.files) {
    try {
      rmSync(f, { recursive: true, force: true });
    } catch {}
  }
  return found;
}
