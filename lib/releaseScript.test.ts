// The release script tags the commit it checked and built, never a later HEAD
// (v0.2.93 landed on another worker's commit, 01.12).
import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

test("release.sh tags the built sha and aborts when the tag or the remote differs", async () => {
  const s = await readFile(new URL("../scripts/release.sh", import.meta.url), "utf8");
  expect(s).toContain("sha=$(git rev-parse HEAD)");
  expect(s).toContain('git tag "$tag" "$sha"');
  expect(s).toContain('[ "$tagged" = "$sha" ]');
  expect(s).toContain('[ "$remote" = "$sha" ]');
  expect(s).not.toMatch(/git tag "\$tag"\s*$/m);
  expect(s.indexOf('[ "$(git rev-parse HEAD)" = "$sha" ]')).toBeGreaterThan(
    s.indexOf("bun run build"),
  );
});
