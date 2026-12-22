// AGT-604 (D-168): scripts/wait-idle.sh decides whether a beta may be installed. It must
// answer «quiet» only on a readable list in which every agent reports zero running workers.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the wait before an install never reads a failure as a quiet plugin", () => {
  const root = mkdtempSync(join(tmpdir(), "wait-idle-"));
  const script = new URL("../scripts/wait-idle.sh", import.meta.url).pathname;
  const bin = join(root, "bin");
  mkdirSync(bin);
  const run = (body: string) => {
    writeFileSync(join(bin, "bb"), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, "bb"), 0o755);
    const r = Bun.spawnSync(["sh", script], {
      env: { PATH: `${bin}:${process.env.PATH}`, WAIT_MIN: "0" },
    });
    return r.exitCode;
  };
  try {
    const idle = `echo '[{"name":"a","running":0},{"name":"b","running":0}]'`;
    expect(run(idle)).toBe(0);
    expect(run(`echo '[{"name":"a","running":0},{"name":"b","running":2}]'`)).toBe(1);
    // The plugin did not answer, or answered something that is not the list.
    expect(run("exit 7")).toBe(1);
    expect(run(`${idle}; exit 3`)).toBe(1);
    expect(run("echo ''")).toBe(1);
    expect(run("echo '{}'")).toBe(1);
    expect(run("echo '[]'")).toBe(1);
    expect(run("echo 'not json'")).toBe(1);
    // An agent whose counter is missing or is not a number is not known to be idle.
    expect(run(`echo '[{"name":"a","running":0},{"name":"b"}]'`)).toBe(1);
    expect(run(`echo '[{"name":"a","running":"0"}]'`)).toBe(1);
    // Zero is the only quiet number.
    expect(run(`echo '[{"name":"a","running":-1}]'`)).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
