// AGT-606 (ADR 0063): the core holds no one's kind of work. scripts/domain-guard.ts counts
// the leftovers per check and file; the committed baseline may only go down.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  BASELINE,
  type Baseline,
  check,
  countHits,
  readBaseline,
  scan,
  update,
} from "../scripts/domain-guard.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "domain-guard-"));
  put("server.ts", "export const ok = 1;\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(file: string, text: string) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
}
const baseline = (b: Baseline) => put(BASELINE, `${JSON.stringify(b)}\n`);
const saved = () => readFileSync(join(root, BASELINE), "utf8");
const found = () => scan(root).map((h) => `${h.check} ${h.file}:${h.line}`);

test("a planted identifier, command, domain word or prompt phrase fails with file, line and reason", () => {
  baseline({});
  expect(check(root).errors).toEqual([]);
  put("lib/a.ts", "const x = 1;\nconst caseKey = x;\n");
  put("lib/b.ts", 'const cmd = "case-open";\n');
  put("skills/s/SKILL.md", "Help with a\nresidency form.\n");
  put("ui/D.tsx", "// the client's\n// name\n// the client's name\n");
  expect(found()).toEqual([
    "A lib/a.ts:2",
    "B lib/b.ts:1",
    "C skills/s/SKILL.md:2",
    "D ui/D.tsx:3",
  ]);
  const { errors } = check(root);
  expect(errors).toHaveLength(4);
  expect(errors[0]).toContain("lib/a.ts:2");
  for (const e of errors) expect(e).toContain("ADR 0063");
});

test("ordinary code, tests, fakes, fixtures and JSON are not hits", () => {
  put(
    "lib/a.ts",
    'switch (s) { case "x": s.toLowerCase(); }\nconst caseInsensitive = "profiling";\n',
  );
  for (const f of ["lib/a.test.ts", "lib/caseFakes.ts", "lib/fixtures/a.ts", "lib/a.json"])
    put(f, "caseKey visa case-open\n");
  put("lib/tgLive.ts", "const k = `tg:a`;\n");
  expect(found()).toEqual([]);
  put("lib/other.ts", "const k = `tg:a`;\n");
  expect(found()).toEqual(["E lib/other.ts:1"]);
});

test("a brief's text may not switch behaviour, also wrapped; only the work folder's path is allowed", () => {
  const dir = (v: string) => `a.brief.includes(\`./\${${v}}/\`);\n`;
  put("lib/a.ts", dir("workDir") + dir("parts.workDir"));
  expect(found()).toEqual([]);
  put("lib/a.ts", 'if (brief.includes("x")) go();\n');
  put("lib/b.ts", 'const y = r.action.brief\n  .includes("workDir");\n');
  expect(found()).toEqual(["G lib/a.ts:1", "G lib/b.ts:1"]);
  // D-254: nor may its words be read as a letter again.
  put("lib/a.ts", "");
  put("lib/b.ts", "const mail =\n  correspondence(text);\n// the correspondence itself\n");
  put("skills/s/SKILL.md", "Run check-draft.\n");
  expect(found()).toEqual(["H lib/b.ts:2", "H skills/s/SKILL.md:1"]);
  // Defined again under its old name, whatever the form.
  put("skills/s/SKILL.md", "");
  put("lib/b.ts", "const correspondence = 1;\nfunction unquoted() {}\nlet phraseLanguage;\n");
  expect(found()).toEqual(["H lib/b.ts:1", "H lib/b.ts:2", "H lib/b.ts:3"]);
  // AGT-645: nor may a result's script send it back, nor a rule for letters stand in a prompt.
  // What an older build stored about it may still be read.
  put(
    "lib/b.ts",
    "if (wrongScript(text, expectedLanguage(task)))\n  askAgainInLanguage();\ntask.languageRetried !== task.revision;\n",
  );
  put("skills/s/SKILL.md", "Check the greeting,\nbody and closing separately.\n");
  expect(found()).toEqual([
    "I lib/b.ts:1",
    "I lib/b.ts:1",
    "I lib/b.ts:2",
    "I skills/s/SKILL.md:1",
  ]);
});

test("a new case file, or a new import of one from another file, fails", () => {
  put("lib/caseOld.ts", 'import "./caseFoo.ts";\n');
  put("lib/user.ts", 'import { a } from "./caseOld.ts";\n');
  baseline({ A: { "lib/caseOld.ts": 1, "lib/user.ts": 1 }, F: countHits(scan(root)).F ?? {} });
  expect(readBaseline(root).F).toEqual({ "lib/caseOld.ts": 1, "lib/user.ts": 1 });
  expect(check(root).errors).toEqual([]);
  put("lib/caseFoo.ts", "export const a = 1;\n");
  expect(check(root).errors.join("\n")).toContain("F lib/caseFoo.ts:1");
  rmSync(join(root, "lib/caseFoo.ts"));
  put("lib/late.ts", 'const m = await import("./caseOld.ts");\n');
  expect(check(root).errors.join("\n")).toContain("F lib/late.ts:1");
});

test("a second hit on a known line fails, a shrinking count passes and asks for a lower baseline", () => {
  baseline({ A: { "lib/a.ts": 2 } });
  put("lib/a.ts", "caseKey(caseId, caseRun);\n");
  expect(check(root).errors.join("\n")).toContain("2 allowed, 3 found");
  put("lib/a.ts", "caseKey(caseId);\n");
  expect(check(root)).toEqual({ errors: [], shrunk: [] });
  put("lib/a.ts", "caseKey();\n");
  expect(check(root)).toEqual({ errors: [], shrunk: ["A lib/a.ts: 2 → 1"] });
});

test("--update lowers and drops entries, and writes nothing when any number would rise", () => {
  baseline({ A: { "lib/a.ts": 2, "lib/gone.ts": 5 } });
  put("lib/a.ts", "caseKey();\n");
  put("lib/b.ts", 'const c = "case-open";\n');
  const before = saved();
  expect(update(root).join("\n")).toContain("lib/b.ts:1");
  expect(saved()).toBe(before);
  rmSync(join(root, "lib/b.ts"));
  expect(update(root)).toEqual([]);
  expect(readBaseline(root)).toEqual({ A: { "lib/a.ts": 1 } });
  // No baseline allows nothing, so deleting the file is no way to raise it.
  rmSync(join(root, BASELINE));
  expect(update(root)).toHaveLength(1);
});
