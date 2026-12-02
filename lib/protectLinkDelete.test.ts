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
  expect(linkedVariant("ln -sfn ~/p build && rm -rf build/x")).toBe("rm -rf ~/p/x");
});
