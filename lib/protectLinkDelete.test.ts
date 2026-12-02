// Lead's addendum to 0.5.10 (independent verdict on 4fbae4d4, high, ban 3): a delete
// through a link made earlier in the same command. The link does not exist when the
// hook reads the disk, so the hook judges the delete with the link's target.
import { expect, test } from "bun:test";
import { linkedVariant, runHook } from "../scripts/protect-plugin.ts";

// A home outside temp (temp is the work's own place); the conf file is absent, so
// the defaults apply (private folders ~/Documents, ~/Desktop, ~/Downloads).
const OH = "/nonexistent-release-test-home";
const env = { BB_THREAD_ID: "thr_me1234" };
const call = (command: string, who: object) =>
  runHook(
    JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: `${OH}/code/w` }),
    env,
    OH,
    `${OH}/.claude/hooks/protect-plugin.conf`,
    () => who as never,
  );
const WORK = { agent: "a", pluginTeam: false, routineOrigin: false };
const ORDINARY = { agent: null, pluginTeam: false, routineOrigin: false };
const CASES = [
  "ln -s ~/projects d && rm -rf d/",
  "ln -sfn ~/projects build && rm -rf build/",
  "ln -s ~/Documents d && shred -u d/a.pdf",
  "ln -s ~/Documents d && find -L d -delete",
];

for (const c of CASES)
  test(`agent work: a delete through a link made in the same command is denied — ${c}`, () => {
    const r = call(c, WORK);
    expect(r.code).toBe(2);
    expect(r.err ?? r.out ?? "").toMatch(/cannot be undone/);
  });

test("the user's ordinary thread stays unrestricted; links inside the work pass", () => {
  for (const c of CASES) expect(call(c, ORDINARY).code, c).toBe(0);
  expect(call("ln -s src/lib l && rm -rf l/", WORK).code).toBe(0);
  expect(call("ln -s ~/projects d && ls d/", WORK).code).toBe(0);
  expect(linkedVariant("rm -rf build")).toBeNull();
  expect(linkedVariant("ln -sfn ~/p build && rm -rf build/x", `${OH}/code/w`, OH)).toBe(
    `rm -rf ${OH}/p/x`,
  );
});

// AGT-288 (Security's post-release audit of 0.5.11, high): every form ln uses for the
// link's path.
const FORMS = [
  `ln -s ~/projects d && rm -rf ${OH}/code/w/d/`,
  "ln -s ~/projects . && rm -rf projects/",
  "ln -s -t . ~/projects && rm -rf projects/",
  "ln -s --target-directory=sub ~/Documents && shred -u sub/Documents/a.pdf",
  "mkdir -p sub && cd sub && ln -sfn ~/projects p && rm -rf p/",
  "ln -sf ~/projects ../w/q && rm -rf q/",
];
for (const c of FORMS)
  test(`AGT-288: the link's path as ln resolves it — ${c}`, () => {
    const r = call(c, WORK);
    expect(r.code).toBe(2);
    expect(r.err ?? r.out ?? "").toMatch(/cannot be undone/);
  });

test("AGT-289: removing only the agent's own temp link passes; through it does not", () => {
  for (const c of [
    "ln -s ~/Documents/a.pdf a.pdf && rm a.pdf",
    "ln -s ~/projects d && rm -rf d",
    "ln -s ~/projects d && unlink d",
    "ln -s ~/projects d && mv d d2",
  ])
    expect(call(c, WORK).code, c).toBe(0);
  for (const c of ["ln -s ~/projects d && rm -rf d/", "ln -s ~/projects d && rm -rf d/x"])
    expect(call(c, WORK).code, c).toBe(2);
  for (const c of FORMS) expect(call(c, ORDINARY).code, c).toBe(0);
});

// Security x_80vbsq (critical, regression from 39e651ba): `..` after the link is applied
// to the link's target, as the shell does; `d/../*` is the target's parent.
const DOTDOT = [
  "ln -s ~/Documents/sub d && rm -rf d/../*",
  "ln -s ~/Documents/sub d && rm -rf ./d/../",
  "ln -s ~/Documents/sub d && rm -rf x/../d/../*",
  "ln -s ~/projects/a d && rm -rf d/../",
];
for (const c of DOTDOT)
  test(`x_80vbsq: \`..\` after a link made in the same command — ${c}`, () => {
    const r = call(c, WORK);
    expect(r.code).toBe(2);
    expect(r.err ?? r.out ?? "").toMatch(/cannot be undone/);
  });

test("x_80vbsq: the variant walks the link before `..`; ordinary threads still pass", () => {
  expect(linkedVariant("ln -s ~/Documents/sub d && rm -rf d/../*", `${OH}/code/w`, OH)).toBe(
    `rm -rf '${OH}/Documents/*'`,
  );
  expect(linkedVariant("ln -s ~/p d && rm -rf d/../d/x", `${OH}/code/w`, OH)).toBe(
    `rm -rf ${OH}/d/x`,
  );
  for (const c of DOTDOT) expect(call(c, ORDINARY).code, c).toBe(0);
  expect(call("ln -s ~/projects d && rm -rf d/../tmpbuild", WORK).code).toBe(2);
});
