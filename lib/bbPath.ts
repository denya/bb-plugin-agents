// Where the plugin process finds an executable (the bb CLI): moved here from the
// removed protect hook (AGT-324, D-023).
import { statSync } from "node:fs";
import { join } from "node:path";

/** Where bb ships its CLI on macOS when it is not on PATH. */
export const MAC_BB =
  "/Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/host-daemon/dist/bb";

/** The first candidate that is an executable file, or "". */
export function firstExecutable(candidates: readonly (string | undefined)[]): string {
  for (const c of candidates) {
    if (!c) continue;
    try {
      const st = statSync(c);
      if (st.isFile() && (st.mode & 0o111) !== 0) return c;
    } catch {}
  }
  return "";
}

/** `name` on a PATH-like list, then the usual install folders under home. */
export function findOnPath(name: string, pathVar: string, extra: readonly string[]): string {
  const dirs = [...pathVar.split(":").filter(Boolean), ...extra];
  return firstExecutable(dirs.map((d) => join(d, name)));
}
