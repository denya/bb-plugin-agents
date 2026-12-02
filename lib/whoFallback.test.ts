// P0 (02.12): a lost thread→agent binding while another worker reloads the
// plugin never blocks a live thread: the hook asks again, then uses the last
// answer it had for that thread, without the user's approval.
import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lookup, recallWho, rememberWho, WHO_FALLBACK_MS } from "../scripts/protect-plugin.ts";

const WHO = {
  agent: "forge",
  pluginTeam: true,
  routineOrigin: false,
  routineFolders: [],
  readArchives: [],
  userApproved: true,
};

function fakeBb(dir: string, body: string): string {
  const bb = join(dir, "bb");
  writeFileSync(bb, `#!/bin/sh\n${body}\n`);
  chmodSync(bb, 0o755);
  return bb;
}

test("P0: a failing lookup falls back to the thread's last answer, without user approval", () => {
  const dir = mkdtempSync(join(tmpdir(), "who-"));
  const store = join(dir, "who");
  const ok = fakeBb(dir, `echo '${JSON.stringify(WHO)}'`);
  expect(lookup(ok, "thr_abc123", store, 1, 0)).toEqual(WHO);
  const down = fakeBb(
    join(mkdtempSync(join(tmpdir(), "who-")), ""),
    "echo 'plugin not loaded' >&2; exit 1",
  );
  const back = lookup(down, "thr_abc123", store, 2, 0);
  expect(back).toMatchObject({ agent: "forge", pluginTeam: true, userApproved: false });
  // Another thread never inherits it; a thread never seen stays unknown (deny).
  expect(lookup(down, "thr_other1", store, 1, 0)).toBeNull();
});

test("P0: a later try that succeeds wins; a stale or malformed memory does not stand in", () => {
  const dir = mkdtempSync(join(tmpdir(), "who-"));
  const store = join(dir, "who");
  const flag = join(dir, "n");
  const flaky = fakeBb(
    dir,
    `if [ -f ${flag} ]; then echo '${JSON.stringify(WHO)}'; else touch ${flag}; exit 1; fi`,
  );
  expect(lookup(flaky, "thr_abc123", store, 3, 0)).toEqual(WHO);
  rememberWho(store, "thr_old999", WHO, 0);
  expect(recallWho(store, "thr_old999", WHO_FALLBACK_MS + 1)).toBeNull();
  expect(recallWho(store, "../etc/x")).toBeNull();
  writeFileSync(join(store, "thr_bad111.json"), "{not json");
  expect(recallWho(store, "thr_bad111")).toBeNull();
});

test("owner 02.12 (hook scope, reverses 0.5.9 medium): a remembered answer with no agent stays the ordinary thread", () => {
  const store = join(mkdtempSync(join(tmpdir(), "who-")), "who");
  rememberWho(store, "thr_abc999", { ...WHO, agent: null, pluginTeam: false });
  expect(recallWho(store, "thr_abc999")).toMatchObject({
    agent: null,
    routineOrigin: false,
    grants: [],
  });
});
