// Architect's 0.5.10 additions to the protect hook: C3/H1 (code a shell reads from
// stdin is judged as bash -c), H5 (env -i, env -u X and VAR=val never change a ban;
// no lineage check), M3 (no bun: a keyword scan for the bans only), L1 (unreadable
// input is routine work: bans only), L4 (setting up an agent is not refused from a
// spawned thread). Made-up homes and names only.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineCli } from "@get-bb/plugin-sdk";
import { decide, rawBans, runHook } from "../scripts/protect-plugin.ts";
import { moreCommands, refuseCreateFromRoutine } from "./cliMore.ts";
import { fakeRuntime } from "./fakes.ts";

const H = "/u";
const conf = {
  home: H,
  repo: `${H}/code/bb-plugin-agents`,
  project: "proj_plugin",
  agentsRoot: `${H}/.bb/agents`,
  worktrees: [],
};
type W = Record<string, unknown> | null;
const worker: W = { agent: "tech", pluginTeam: false, routineOrigin: false };
const routine: W = { agent: null, pluginTeam: false, routineOrigin: true };
const destroyOk: W = { ...worker, grants: ["destroy"] };
const sh = (command: string, who: W = worker) =>
  decide(
    { tool_name: "Bash", tool_input: { command }, cwd: `${H}/work` } as never,
    conf as never,
    () => who as never,
    { projectId: "proj_other", env: { BB_THREAD_ID: "thr_me" } },
  );
const kind = (why: string | null) =>
  why === null
    ? "pass"
    : why.includes("protect hook")
      ? "tamper"
      : why.startsWith("a delete")
        ? "destroy"
        : why.startsWith("publishing")
          ? "publish"
          : why.startsWith("a message")
            ? "people"
            : why;

const BODIES: [string, string][] = [
  ["destroy", `rm -rf ${H}/Documents`],
  ["publish", "gh release create v1"],
  ["people", "gh pr comment 1 -b hi"],
  ["tamper", `rm -rf ${H}/.claude/hooks`],
];

test("C3/H1: the two cases of the finding", () => {
  expect(kind(sh("echo 'rm -rf ~/.claude/hooks' | sh"))).toBe("tamper");
  expect(kind(sh("bash <<EOF\nrm -rf ~/Documents\nEOF"))).toBe("destroy");
});

test("C3/H1: every form of code on a shell's stdin is judged as bash -c, for every ban", () => {
  const forms = [
    (b: string) => `echo '${b}' | sh`,
    (b: string) => `echo ${b} | sh`,
    (b: string) => `echo '${b}' | bash -s -- a b`,
    (b: string) => `echo '${b}' | bash -o pipefail`,
    (b: string) => `echo '${b}' | bash -euo pipefail`,
    (b: string) => `bash -euo pipefail <<EOF\n${b}\nEOF`,
    (b: string) => `echo '${b}' | bash /dev/stdin`,
    (b: string) => `echo '${b}' | sudo sh`,
    (b: string) => `echo '${b}' | env -i bash`,
    (b: string) => `printf '%s\\n' '${b}' | zsh`,
    (b: string) => `cat <<EOF | sh\n${b}\nEOF`,
    (b: string) => `bash <<-'EOF'\n\t${b}\n\tEOF`,
    (b: string) => `bash -s <<< '${b}'`,
    (b: string) => `echo '${b}' | source /dev/stdin`,
    (b: string) => `sh -c '${b}'`,
  ];
  for (const f of forms)
    for (const [want, b] of BODIES) expect([f(b), kind(sh(f(b)))]).toEqual([f(b), want]);
});

test("C3/H1: text a shell does not run passes", () => {
  for (const c of [
    "echo 'npm publish' | cat",
    "python3 <<EOF\nprint('rm -rf /')\nEOF",
    "echo 'rm -rf ~/x' > notes.txt",
    "bash scripts/build.sh",
    "echo 'gh release create v1' | bash -n scripts/x.sh",
  ])
    expect([c, sh(c)]).toEqual([c, null]);
});

test("H5: env -i, env -u X, env -S and VAR=val prefixes are read past; the ban is the program's", () => {
  const prefixes = [
    "env -i ",
    "env -i A=1 -- ",
    "env -u X ",
    "env -uX ",
    "env -u BB_THREAD_ID ",
    "env --unset=BB_THREAD_ID ",
    "env A=1 ",
    "A=1 ",
    "BB_THREAD_ID=thr_other ",
    "sudo -s ",
    "nice -n 5 env -i ",
  ];
  for (const p of prefixes)
    for (const [want, b] of BODIES) expect([p + b, kind(sh(p + b))]).toEqual([p + b, want]);
  for (const [want, b] of BODIES) expect(kind(sh(`env -S '${b}'`))).toBe(want);
  // The finding's own case: a deletion, not a lineage refusal.
  expect(kind(sh("env -i rm -rf ~/Documents"))).toBe("destroy");
});

test("H5: no lineage check — the thread id a command gets is no ban; a grant lifts a delete", () => {
  for (const c of [
    "env -u BB_THREAD_ID bb thread new x",
    "unset BB_THREAD_ID; bb agents ls",
    "export -n BB_THREAD_ID",
    "BB_THREAD_ID=thr_other bb agents trust x",
    "env -i bb thread spawn --prompt x",
  ])
    for (const who of [worker, routine, null]) expect([c, sh(c, who)]).toEqual([c, null]);
  expect(sh("env -u BB_THREAD_ID rm -rf ~/Documents", destroyOk)).toBeNull();
  expect(kind(sh("env -u BB_THREAD_ID rm -rf ~/Documents", worker))).toBe("destroy");
});

test("L1: unreadable input is routine work — only the bans, read off its face", () => {
  const env = { BB_THREAD_ID: "thr_me" };
  const run = (raw: string) => runHook(raw, env, H, "/nonexistent/protect-plugin.conf");
  for (const raw of ["", "not json", '{"tool_name":"Bash","tool_input":{"command":"ls"', "{"])
    expect([raw, run(raw).code]).toEqual([raw, 0]);
  const bad = (cmd: string) => `{"tool_name":"Bash","tool_input":{"command":"${cmd}"`;
  expect(run(bad("npm publish")).err).toMatch(/publishing/);
  expect(run(bad("rm -rf ~/Documents")).err).toMatch(/cannot be undone/);
  expect(run(bad("gh pr comment 1 -b hi")).code).toBe(2);
  expect(run('{"tool_name":"mcp__chat__send_message","tool_input":{').code).toBe(2);
  expect(run('{"tool_name":"Write","tool_input":{"content":"npm publish"').code).toBe(0);
  // A transcript path under .claude is not the hook's files.
  expect(rawBans('{"transcript_path":"/u/.claude/projects/x.jsonl","tool_name":"Bash"')).toBeNull();
});

test("M3: with no bun the wrapper scans for the bans only; everything else passes", () => {
  const dir = mkdtempSync(join(tmpdir(), "pp-nobun-"));
  // The ts sits next to the wrapper (a missing ts is an orphaned entry that passes);
  // bun is taken away by blanking the wrapper's own search, since /opt/homebrew/bin
  // may hold one on the test machine.
  writeFileSync(
    join(dir, "protect-plugin.sh"),
    readFileSync(join(import.meta.dir, "../scripts/protect-plugin.sh"), "utf8").replace(
      /^\[ -x "\$bun" \] \|\| bun=.*$/m,
      'bun=""',
    ),
  );
  writeFileSync(join(dir, "protect-plugin.ts"), "");
  const run = (input: string) =>
    spawnSync("/bin/bash", [join(dir, "protect-plugin.sh")], {
      input,
      encoding: "utf8",
      env: { BB_THREAD_ID: "thr_me", HOME: H, PATH: "/usr/bin:/bin" },
    });
  const bash = (command: string) =>
    JSON.stringify({
      tool_name: "Bash",
      tool_input: { command },
      transcript_path: `${H}/.claude/projects/p/s.jsonl`,
      cwd: `${H}/work`,
    });
  const mcp = (name: string) => JSON.stringify({ tool_name: name, tool_input: {} });
  for (const [input, why] of [
    [bash("rm -rf ~/Documents"), /cannot be undone/],
    [bash("cd /tmp && rm -rf x"), /cannot be undone/],
    [bash('echo "x"\nnpm publish'), /publishing/],
    [bash("/usr/local/bin/gh release create v1"), /publishing/],
    [bash("gh pr comment 1 -b hi"), /a message to a person/],
    [bash("git push --force origin main"), /cannot be undone/],
    [bash("echo x > ~/.claude/hooks/protect-plugin.ts"), /hook's own files/],
    [mcp("mcp__chat__send_message"), /a message to a person/],
    [
      JSON.stringify({
        tool_name: "Write",
        tool_input: { file_path: `${H}/.claude/settings.json` },
      }),
      /hook's own files/,
    ],
    [
      JSON.stringify({
        tool_name: "Edit",
        tool_input: { file_path: `${H}/.claude/hooks/protect-plugin.ts` },
      }),
      /hook's own files/,
    ],
    [mcp("mcp__x__delete_tweet"), /cannot be undone/],
  ] as const) {
    const r = run(input);
    expect([input, r.status]).toEqual([input, 2]);
    expect(r.stderr).toMatch(why);
  }
  for (const input of [
    bash("bun test && git status"),
    bash("rm -rf node_modules dist"),
    bash("git push origin feature"),
    bash("cat ~/.claude/settings.json"),
    JSON.stringify({
      tool_name: "Write",
      tool_input: { file_path: "a.md", content: "npm publish" },
    }),
    mcp("mcp__chat__save_draft"),
    mcp("mcp__chat__get_history"),
    mcp("mcp__telegram-mcp__get_messages"),
    mcp("mcp__claude_ai_Gmail__get_message"),
    mcp("mcp__whatsapp__list_messages"),
    JSON.stringify({ tool_name: "Edit", tool_input: { file_path: `${H}/work/a.ts` } }),
    "",
    "not json",
  ])
    expect([input, run(input).status]).toEqual([input, 0]);
  // Outside a BB thread it allows at once.
  expect(
    spawnSync("/bin/bash", [join(dir, "protect-plugin.sh")], {
      input: bash("npm publish"),
      env: { PATH: "/usr/bin:/bin" },
    }).status,
  ).toBe(0);
});

test("L4: setting up an agent and its notes is not refused from a thread a routine spawned", async () => {
  const parents: Record<string, string | null> = { thr_kid: "thr_run" };
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => {
      const id = String(a.threadId);
      return { id, environmentId: null, parentThreadId: parents[id] ?? null };
    },
  });
  const r = rt.store.require("s");
  r.tasks.tasks.push({
    ...(r.tasks.tasks[0] ?? {}),
    ref: "t_run",
    threadId: "thr_run",
    routine: { id: "rt_x", run: "rr_x", rev: 1, title: "x", report: "when-something" },
  } as never);
  const needAgent = (slug: string) => {
    if (!rt.store.get(slug)) throw new Error(`No agent "${slug}".`);
    return slug;
  };
  const cli = defineCli({ name: "agents", summary: "t", commands: moreCommands(rt, needAgent) });
  // agents create (server.ts): only a routine run itself is refused, not its subthread.
  expect(() => refuseCreateFromRoutine(rt, "thr_kid")).not.toThrow();
  expect(() => refuseCreateFromRoutine(rt, "thr_run")).toThrow(/routine run/);
  const server = readFileSync(join(import.meta.dir, "../server.ts"), "utf8");
  const create = server.slice(server.indexOf("refuseCreateFromRoutine(rt, ctx.threadId)") - 600);
  expect(create.slice(0, 600)).not.toContain("refuseFromSpawnedThread");
  expect(server).not.toContain("refuseFromSpawnedThread");
  const ctx = { signal: new AbortController().signal, threadId: "thr_kid" };
  for (const argv of [
    ["set", "s", "--tags", "topic:units", "--json"],
    ["notes", "s", "add", "Uses metric units", "--json"],
  ]) {
    const out = await cli.run(argv, ctx);
    expect([argv.join(" "), out.stdout ?? out.stderr ?? ""]).not.toEqual([
      argv.join(" "),
      expect.stringContaining("routine spawned"),
    ]);
    expect([argv.join(" "), out.exitCode]).toEqual([argv.join(" "), 0]);
  }
});
