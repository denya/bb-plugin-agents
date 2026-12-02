// Security's verdict on aeedf383 (high 3, medium 9): `find -L … -delete` walks through
// links out of the work's folder; clear_history / reset_database are deletes for good.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { banOf, bashDestroys } from "../scripts/protect-plugin.ts";
import { caseSensitiveFs } from "./caseFs.ts";

// The work lives in temp (the work's own place); the "home" is a folder outside every
// place the work owns: the repo checkout, or (a checkout in temp) the real home.
const ownTemp = /^\/(private\/)?(tmp|var\/folders)\//;
const homeBase = ownTemp.test(process.cwd()) ? homedir() : process.cwd();
const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
const mk = () => {
  const home = mkdtempSync(join(homeBase, ".secfast1-"));
  const work = mkdtempSync(join(tmpdir(), "secfast1-"));
  made.push(home, work);
  mkdirSync(join(home, "Documents"), { recursive: true });
  mkdirSync(join(work, "sub"), { recursive: true });
  writeFileSync(join(home, "Documents", "a.txt"), "x");
  return { home, work };
};

test.skipIf(caseSensitiveFs)(
  "find -L -delete through a link to a folder outside the work is a delete",
  () => {
    const { home, work } = mk();
    symlinkSync(join(home, "Documents"), join(work, "sub", "d2"));
    expect(bashDestroys("find -L . -delete", work, home)).toBe(true);
    expect(bashDestroys("find -L sub -exec rm -rf {} +", work, home)).toBe(true);
    // must still pass: no -L (links are not followed), or a tree with no outward link
    expect(bashDestroys("find . -delete", work, home)).toBe(false);
    expect(bashDestroys("find -P . -delete", work, home)).toBe(false);
    expect(bashDestroys("find -L . -name '*.log'", work, home)).toBe(false);
    const clean = mk();
    expect(bashDestroys("find -L . -delete", clean.work, clean.home)).toBe(false);
  },
);

test("clear_history and reset_database names are destroy, clear_draft stays routine", () => {
  const t = (name: string) => banOf({ kind: "send", what: `mcp__x__${name}` } as never);
  expect(t("clear_history")).toBe("destroy");
  expect(t("reset_database")).toBe("destroy");
  expect(t("clear_draft")).toBeNull();
});
