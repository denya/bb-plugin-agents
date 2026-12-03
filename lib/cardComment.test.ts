// AGT-295 step 1: the plugin posts a card comment through the bb CLI from its own process.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commentOnCard } from "./cardComment.ts";

test("commentOnCard runs bb tasks comment with --author and a body file; a failure is a result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cardc-"));
  const log = join(dir, "argv.txt");
  const fake = join(dir, "bb");
  writeFileSync(
    fake,
    `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\ncat "$5" >> "${log}"\necho '{"comment":{"id":"c1"}}'\n`,
    { mode: 0o755 },
  );
  const ok = await commentOnCard("AGT-1", "VERDICT: ok", "Security", fake);
  expect(ok).toEqual({ ok: true, detail: '{"comment":{"id":"c1"}}' });
  const argv = readFileSync(log, "utf8").split("\n");
  expect(argv.slice(0, 4)).toEqual(["tasks", "comment", "AGT-1", "--body-file"]);
  expect(argv.slice(5, 8)).toEqual(["--author", "Security", "--json"]);
  expect(argv.at(-1)).toBe("VERDICT: ok");
  const bad = join(dir, "bad");
  writeFileSync(bad, "#!/bin/sh\necho 'task not found' >&2\nexit 1\n", { mode: 0o755 });
  expect(await commentOnCard("AGT-9", "x", "Security", bad)).toEqual({
    ok: false,
    detail: "task not found",
  });
  expect((await commentOnCard("AGT-9", "x", "S", "")).ok).toBe(false);
});
