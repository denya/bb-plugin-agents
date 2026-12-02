// Architect's decisions 1–4 on the pre-existing items of Security's review of 751a771d:
// stdin-fed shells are unparsable (coarse scan, deny only on a hit), rg --pre and
// find -exec programs are commands of their own, find -exec deletes only with
// rm/unlink/rmdir/shred/trash, and a people grant needs a send verb with its addressee.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide } from "../scripts/protect-plugin.ts";
import { grantsOfItem } from "./grants.ts";

const base = mkdtempSync(join(tmpdir(), "pp-751-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const H = join(base, "Home");
mkdirSync(join(H, ".claude", "hooks"), { recursive: true });
mkdirSync(join(H, "work"), { recursive: true });
writeFileSync(join(H, ".claude", "hooks", "protect-plugin.ts"), "");
const conf = {
  home: H,
  repo: join(H, "code", "x"),
  project: "p",
  agentsRoot: join(H, ".bb", "agents"),
  worktrees: [],
};
const worker = { agent: "tech", pluginTeam: false, routineOrigin: false };
const sh = (command: string, who: Record<string, unknown> | null = worker) =>
  decide(
    { tool_name: "Bash", tool_input: { command }, cwd: join(H, "work") } as never,
    conf as never,
    () => who as never,
    { projectId: "q", env: { BB_THREAD_ID: "thr_me1234" } },
  );
// Outside every temp folder, so it is not the work's own place.
const D = "/opt/pp-751-none/Documents";
const DESTROY = /a delete that cannot be undone/;
const PUBLISH = /publishing to a public place/;
const PEOPLE = /a message to a person/;
const TAMPER = /protect hook and its records/;

test("decision 1: a shell fed by stdin or a process substitution is scanned whole", () => {
  for (const [c, re] of [
    [`echo 'rm -rf ${D}' | sh /dev/stdin`, DESTROY],
    [`bash <(echo 'rm -rf ${D}')`, DESTROY],
    ["source /dev/stdin <<< 'npm publish'", PUBLISH],
    [". /dev/stdin <<< 'npm publish'", PUBLISH],
    [". <(echo 'gh pr comment 1 -b hi')", PEOPLE],
    [`cat x | bash /dev/fd/0 # rm -rf ${D}`, DESTROY],
    [`bash <(echo 'echo x > ${H}/.claude/hooks/protect-plugin.ts')`, TAMPER],
  ] as const)
    expect([c, sh(c)]).toEqual([c, expect.stringMatching(re)]);
  // No ban keyword: it passes.
  for (const c of [
    "bash <(curl -s https://example.com/install.sh)",
    "echo 'ls -la' | sh /dev/stdin",
    "source <(mise activate bash)",
    "diff <(ls a) <(ls b)",
  ])
    expect([c, sh(c)]).toEqual([c, null]);
  // The user's own thread is never restricted.
  expect(sh(`bash <(echo 'rm -rf ${D}')`, { agent: null, pluginTeam: false })).toBeNull();
});

test("decision 2: rg --pre X is judged as the command X, not as a read", () => {
  for (const [c, re] of [
    [`rg --pre 'rm -rf ${D}' foo .`, DESTROY],
    ["rg --pre='gh pr comment 1 -b hi' foo .", PEOPLE],
    ["rg --pre 'npm publish' foo", PUBLISH],
  ] as const)
    expect([c, sh(c)]).toEqual([c, expect.stringMatching(re)]);
  for (const c of ["rg --pre cat foo .", "rg --pre-glob '*.gz' foo .", "rg -n foo"])
    expect([c, sh(c)]).toEqual([c, null]);
});

test("decision 3: find -exec deletes only with rm, unlink, rmdir, shred or trash", () => {
  for (const c of [
    `find ${D} -exec rm -rf {} +`,
    `find ${D} -exec unlink {} \\;`,
    `find ${D} -exec rmdir {} +`,
    `find ${D} -execdir shred -u {} \\;`,
    `find ${D} -ok trash {} \\;`,
    `find ${D} -exec sudo rm {} +`,
    `find ${D} -exec sh -c 'rm -- "$1"' _ {} \\;`,
  ])
    expect([c, sh(c)]).toEqual([c, expect.stringMatching(DESTROY)]);
  // Any other program is its own command: harmless ones pass …
  for (const c of [
    `find ${D} -exec chmod 644 {} \\;`,
    `find ${D} -exec mv {} ${D}-old \\;`,
    `find ${D} -name '*.md' -exec wc -l {} +`,
    `find ${D} -exec tar czf /tmp/x.tgz {} +`,
  ])
    expect([c, sh(c)]).toEqual([c, null]);
  // … and a ban in it is still a ban.
  for (const [c, re] of [
    [`find ${D} -exec npm publish \\;`, PUBLISH],
    [`find . -exec sh -c 'npm publish' \\;`, PUBLISH],
    ["find . -exec gh pr comment 1 -b hi \\;", PEOPLE],
    [`find . -exec sh -c 'rm -rf ${D}' \\;`, DESTROY],
  ] as const)
    expect([c, sh(c)]).toEqual([c, expect.stringMatching(re)]);
  // The tamper rule for the hook's files stays as it was.
  expect(sh(`find ${H}/.claude/hooks -exec perl -pi -e s/a/b/ {} +`)).toMatch(TAMPER);
});

test("decision 4: only an explicit send verb with its addressee, not negated, grants people", () => {
  for (const t of [
    "Add a Send button for the client",
    "Build a payment form UI for Maria",
    "Add a button to send the invoice to the client",
    "сделай кнопку «Отправить клиенту»",
    "Add the send button; do not actually send it to Maria",
    "не надо пока отправлять Анне, только черновик",
  ])
    expect([t, grantsOfItem(t)]).toEqual([t, []]);
  for (const t of [
    "Build the form UI and send it to Maria",
    "send the mockup to Ana",
    "сделай макет и отправь его Анне",
    "write a letter to the landlord",
    "напиши письмо Анне",
    "Send the report to the client, do not delete anything",
  ])
    expect([t, grantsOfItem(t)]).toEqual([t, expect.arrayContaining(["people"])]);
});
