// The hook compares paths case-folded, as on macOS (case-insensitive APFS, where the
// plugin runs). Tests that resolve real links through such paths only hold there; on a
// case-sensitive file system (the Linux CI runner) they are skipped.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const caseSensitiveFs = (() => {
  const d = mkdtempSync(join(tmpdir(), "case-"));
  try {
    writeFileSync(join(d, "Aa"), "");
    return !existsSync(join(d, "aa"));
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
})();
