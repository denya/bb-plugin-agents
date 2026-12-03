// AGT-295 step 1: the plugin posts a card comment through the bb CLI from its own process.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cardPingText, commentOnCard, resultComment as rc, verdictOf as v } from "./cardComment.ts";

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
  expect(ok).toEqual({ ok: true, detail: '{"comment":{"id":"c1"}}', id: "c1" });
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

// AGT-333 (CTO spec 03.12): verdicts as reviewers write them.

test("AGT-333 verdictOf reads what reviewers write", () => {
  expect(v("VERDICT: NOT OK — Agents 1b4db166")).toBe("blocked");
  expect(v("VERDICT: OK (0C/0H/2M)")).toBe("ok");
  expect(v("VERDICT: OK with findings")).toBe("ok");
  expect(v("VERDICT: blocked")).toBe("blocked");
  expect(v("Verdict: changes")).toBe("changes");
  expect(v("VERDICT: request changes")).toBe("changes");
  expect(v("All good, nothing to add.")).toBe("info");
  expect(v("VERDICT: info\n1. [critical] x:1 — y")).toBe("blocked");
  expect(v("VERDICT: info\n1. [high] x:1 — y")).toBe("changes");
  expect(v("VERDICT: ok\n1. [high] x:1 — y")).toBe("ok");
  expect(v("VERDICT: no-go")).toBe("blocked");
  expect(v("1. a.ts:1 · critical · x")).toBe("blocked");
  expect(v("VERDICT: не ок")).toBe("blocked");
  expect(v("VERDICT: LGTM")).toBe("ok");
  expect(v("VERDICT: failed: tests")).toBe("blocked");
  expect(v("VERDICT: maybe")).toBe("info");
  expect(v("VERDICT: maybe\n2. [blocker] a.ts:3 — x")).toBe("blocked");
  expect(v("# Audit 0.5.19\n\nVERDICT: blocked\n1. …")).toBe("blocked");
  expect(v("**VERDICT: NOT OK**")).toBe("blocked");
  expect(v("- **Критично, `lib/a.ts:1`.** Удаляет файлы.")).toBe("blocked");
  expect(v("- Некритично: опечатка в README.")).toBe("info");
  expect(v("Нет критичных замечаний.")).toBe("info");
  // Not in the first 5 non-empty lines: not a verdict line.
  expect(v("a\nb\nc\nd\ne\nVERDICT: blocked")).toBe("info");
});

test("AGT-333 the comment head is the final verdict, never a blind info", () => {
  const body = rc("Looks fine.", "x_1/t_1/1", 4000, "blocked", "c_own");
  expect(body.split("\n").slice(0, 2)).toEqual(["VERDICT: blocked", "Worker's own comment: c_own"]);
  expect(body).toContain("Looks fine.");
  expect(rc("VERDICT: changes\n1. [major] a.ts:1 — x", "r", 4000).split("\n")[0]).toBe(
    "VERDICT: changes",
  );
  expect(rc("VERDICT: changes\n1. [major] a.ts:1 — x", "r", 4000)).not.toContain(
    "VERDICT: changes\nVERDICT: changes",
  );
  // The reviewer's own wording stays under the head.
  expect(rc("VERDICT: NOT OK — x\n1. a:1 · critical · y", "r", 4000)).toMatch(
    /^VERDICT: blocked\nVERDICT: NOT OK — x\n/,
  );
});

test("AGT-333 the ping: 400 characters at most, 2 finding lines at most", () => {
  const long = (n: number) =>
    `${n}. lib/a${n}.ts:${n} · critical · ${"very long finding text ".repeat(20)}`;
  const p = cardPingText("AGT-1", "Security", "blocked", [1, 2, 3].map(long).join("\n"));
  expect(p.length).toBeLessThanOrEqual(400);
  expect(p).toStartWith("Card AGT-1: «Security» — BLOCKED. 1. lib/a1.ts:1 · critical ·");
  expect(p).toContain("2. lib/a2.ts:2");
  expect(p).not.toContain("3. lib/a3.ts:3");
  expect(p).toEndWith("Look: bb tasks show AGT-1.");
  const none = cardPingText("AGT-1", "S", "changes", `VERDICT: changes\n${"x".repeat(500)}`);
  expect(none).toContain(`— CHANGES. ${"x".repeat(150)}`);
  expect(none.length).toBeLessThanOrEqual(400);
  expect(cardPingText("AGT-1", "S", "ok", "VERDICT: ok")).toBe(
    "Card AGT-1: comment by «S», verdict ok. Look: bb tasks show AGT-1.",
  );
});
