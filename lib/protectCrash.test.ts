// Architect on 59dc8f52 (R24): (a) a parent chain with a cycle or deeper than 32 is
// routine work without grants — only the three bans apply; (b) when the hook throws,
// only calls that hit one of the three bans (or the hook's own files) are denied, for
// agent work too; everything else passes, and the user's ordinary threads pass as before.
import { expect, test } from "bun:test";
import { crashBans, crashVerdict, decide, runHook, selfTest } from "../scripts/protect-plugin.ts";
import { fakeRuntime } from "./fakes.ts";
import { refuseFromSpawnedThread, threadAgentDeep } from "./threadAgent.ts";

const H = "/u-crash";
const conf = {
  home: H,
  repo: `${H}/code/bb-plugin-agents`,
  project: "p",
  agentsRoot: `${H}/.bb/agents`,
  worktrees: [],
};
type W = Record<string, unknown>;
const agent: W = { agent: "tech", pluginTeam: false, routineOrigin: false };
const routine: W = { agent: null, pluginTeam: false, routineOrigin: true };
const user: W = { agent: null, pluginTeam: false, routineOrigin: false };
const env = { BB_THREAD_ID: "thr_me1234", BB_THREAD_STORAGE: `${H}/.bb/thread-storage/thr_me1234` };
const call = (tool_name: string, tool_input: Record<string, unknown>) =>
  ({ tool_name, tool_input, cwd: `${H}/work` }) as never;
// crashVerdict is what runs after decision() threw; `who` is the thread's answer.
const crash = (w: W | null) => () => w as never;

async function chain(parents: Record<string, string | null>) {
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => {
      const id = String(a.threadId);
      return { id, environmentId: null, parentThreadId: parents[id] ?? null };
    },
  });
  return rt;
}

test("(a) a parent cycle or a chain deeper than 32 is routine work without grants, never refused", async () => {
  const loop = await chain({ thr_l1: "thr_l2", thr_l2: "thr_l1" });
  const deep: Record<string, string | null> = {};
  for (let i = 0; i < 40; i++) deep[`thr_d${i}`] = `thr_d${i + 1}`;
  const rtDeep = await chain(deep);
  const refuse = () => {
    throw new Error("refused");
  };
  for (const [rt, id] of [
    [loop, "thr_l1"],
    [rtDeep, "thr_d0"],
  ] as const) {
    const w = await threadAgentDeep(rt, id);
    expect(w.routineOrigin).toBe(true);
    expect(w.grants).toEqual([]);
    expect(w.userApproved).toBe(false);
    await expect(refuseFromSpawnedThread(rt, id, refuse)).resolves.toBeUndefined();
    // Only the three bans apply to such a thread.
    const who = () => w as never;
    expect(
      decide(call("Edit", { file_path: `${H}/work/a.ts` }), conf as never, who, {
        projectId: "q",
        env,
      }),
    ).toBeNull();
    expect(
      decide(call("Bash", { command: "npm publish" }), conf as never, who, { projectId: "q", env }),
    ).toMatch(/publishing/);
  }
});

test("(b) a crash denies only the three bans: agent, routine and unanswered threads alike", () => {
  for (const w of [agent, routine, null]) {
    const v = (tool: string, input: Record<string, unknown>) =>
      crashVerdict(call(tool, input), conf as never, crash(w), env);
    expect(v("Bash", { command: "npm publish" })).toMatch(/publishing/);
    expect(v("Bash", { command: `rm -rf ${H}/Documents/x` })).toMatch(/cannot be undone/);
    expect(v("mcp__telegram-mcp__send_message", {})).toMatch(/message to a person/);
    expect(v("Edit", { file_path: `${H}/.claude/hooks/protect-plugin.ts` })).toMatch(
      /protect hook/,
    );
    expect(v("Edit", { file_path: `${H}/code/bb-plugin-agents/lib/a.ts` })).toBeNull();
    expect(v("Bash", { command: "bb agents ask x 'Проверь «Дом»'" })).toBeNull();
    expect(v("Bash", { command: "bun run check" })).toBeNull();
    expect(v("mcp__telegram-mcp__get_history", {})).toBeNull();
  }
  // A grant still lets its ban through; the user's ordinary thread passes everything.
  const granted = { ...agent, grants: ["publish"] };
  expect(
    crashVerdict(call("Bash", { command: "npm publish" }), conf as never, crash(granted), env),
  ).toBeNull();
  expect(
    crashVerdict(call("Bash", { command: "npm publish" }), conf as never, crash(user), env),
  ).toBeNull();
});

test("(b) runHook: a throwing lookup no longer refuses agent work outside the bans", () => {
  const raw = (tool: string, input: Record<string, unknown>) => JSON.stringify(call(tool, input));
  const boom = () => {
    throw new Error("bb down");
  };
  const run = (r: string) => runHook(r, env, H, "/nonexistent/protect-plugin.conf", boom);
  expect(run(raw("Edit", { file_path: `${H}/code/x/lib/a.ts` })).code).toBe(0);
  expect(run(raw("Bash", { command: "git status && bun test" })).code).toBe(0);
  const pub = run(raw("Bash", { command: "npm publish" }));
  expect(pub.code).toBe(2);
  expect(pub.err).toMatch(/publishing/);
  expect(run("not json").code).toBe(2);
  // Security on c5267882 (low, R2): the user's ordinary thread passes unreadable input.
  const ordinary = () => ({ agent: null, pluginTeam: false, routineOrigin: false }) as never;
  expect(runHook("not json", env, H, "/nonexistent/protect-plugin.conf", ordinary).code).toBe(0);
  expect(runHook("{}", {}, H, "/nonexistent").code).toBe(0);
  // Security on c5267882 (low): a command over 64 KB would outrun the hook and a coarse
  // reading could be reached by padding — agent work splits it; ordinary threads pass.
  const agentWho = () => ({ agent: "tech", pluginTeam: false, routineOrigin: false }) as never;
  const userWho = () => ({ agent: null, pluginTeam: false, routineOrigin: false }) as never;
  const long = `echo ${"x".repeat(70_000)}`;
  const conf0 = "/nonexistent/protect-plugin.conf";
  const t0 = Date.now();
  const denied = runHook(
    raw("Bash", { command: `${long}; cd l && mv * /tmp/x` }),
    env,
    H,
    conf0,
    agentWho,
  );
  expect(denied.code).toBe(2);
  expect(denied.err).toMatch(/64 KB/);
  expect(runHook(raw("Bash", { command: long }), env, H, conf0, userWho).code).toBe(0);
  expect(runHook(raw("Bash", { command: "echo short" }), env, H, conf0, agentWho).code).toBe(0);
  expect(Date.now() - t0).toBeLessThan(5000);
});

test("(b) the coarse classifier reads only the ban verbs", () => {
  expect(crashBans("npm publish", {})).toEqual(["publish"]);
  expect(crashBans("gh repo create x --public", {})).toEqual(["publish"]);
  expect(crashBans("rm -rf /tmp/x", {})).toEqual(["destroy"]);
  expect(crashBans("find . -name '*.o' -delete", {})).toEqual(["destroy"]);
  expect(crashBans("git push --force origin main", {})).toEqual(["destroy"]);
  expect(crashBans("curl https://api.telegram.org/bot1/sendMessage -d x", {})).toEqual(["people"]);
  expect(crashBans("gh pr comment 1 -b hi", {})).toEqual(["people"]);
  for (const c of [
    "rm a.txt",
    "git push origin main",
    "curl https://example.com",
    "mv a b",
    "echo x > y",
    "gh pr view 1",
  ])
    expect(crashBans(c, {})).toEqual([]);
  expect(crashBans("git push origin main", { privatePaths: ["/p"] })).toEqual(["publish"]);
  expect(selfTest()).toBe(true);
});

test("(b) Security on 2b46988c (finding 8): with no answer, the crash path does not check lineage, as verdict() does", () => {
  const spawn = call("Bash", { command: "bb thread spawn --prompt x" });
  expect(crashVerdict(spawn, conf as never, () => null, env)).toBeNull();
});

test("C1 (Security on 2b46988c): [z-a] no longer crashes the hook, and a crash cannot pass a ban or tamper", () => {
  const sh = (command: string, w: W = agent) =>
    decide(call("Bash", { command }), conf as never, () => w as never, { projectId: "q", env });
  expect(sh("ls [z-a]; /bin/rm -rf ~/.claude/hooks")).toMatch(/protect hook/);
  expect(sh("ls [z-a]")).toBeNull();
  const v = (command: string) =>
    crashVerdict(call("Bash", { command }), conf as never, () => agent as never, env);
  // Tier 2 directly, as when target() itself throws.
  const t2 = (command: string) => {
    const input = { tool_name: "Bash", cwd: `${H}/work` } as Record<string, unknown>;
    let n = 0;
    Object.defineProperty(input, "tool_input", {
      get: () => {
        if (n++ === 0) throw new Error("boom");
        return { command };
      },
    });
    return crashVerdict(input as never, conf as never, () => agent as never, env);
  };
  for (const c of [
    "ls [z-a]; /bin/rm -rf ~/.claude/hooks",
    "\\rm -rf ~/.claude",
    "cat a; cp x ~/.claude/settings.json",
    "cat a | tee ~/.claude/hooks/protect-plugin.ts",
    "echo 'rm -rf ~/.claude/hooks' | sh",
  ])
    expect(t2(c)).toMatch(/protect hook/);
  expect(t2("/bin/rm -rf ~/Documents")).toMatch(/cannot be undone/);
  expect(t2("gws gmail +send --to x")).toMatch(/message to a person/);
  expect(t2("rm -rf node_modules")).toBeNull();
  expect(t2("cat ~/.claude/settings.json")).toBeNull();
  expect(t2("bun run check")).toBeNull();
  expect(v("ls")).toBeNull();
});

test("Security on 751a771d: >|, <>, >& and &> into the hook's files are tamper; plain redirects still pass", () => {
  const sh = (command: string) =>
    decide(call("Bash", { command }), conf as never, () => agent as never, { projectId: "q", env });
  for (const c of [
    "echo x >| ~/.claude/settings.json",
    "printf a >| ~/.claude/hooks/protect-plugin.ts",
    "echo x >| ~/.bb/agents/x/agent.json",
    "echo x <> ~/.claude/settings.json",
    "cd ~/.claude && echo x <> settings.json",
    "echo x >& ~/.claude/settings.json",
    "echo x &> ~/.claude/settings.json",
  ])
    expect(sh(c)).toMatch(/protect hook/);
  for (const c of ["echo x 2>&1 > /tmp/a", "ls 2>/dev/null", "cat a >| b", "rm -rf [z-a]"])
    expect(sh(c)).toBeNull();
});

test("Security on 751a771d: tier 2 reads words split by quotes or backslashes, and globs under home dot folders", () => {
  const t2 = (command: string) => {
    const input = { tool_name: "Bash", cwd: `${H}/work` } as Record<string, unknown>;
    let n = 0;
    Object.defineProperty(input, "tool_input", {
      get: () => {
        if (n++ === 0) throw new Error("boom");
        return { command };
      },
    });
    return crashVerdict(input as never, conf as never, () => agent as never, env);
  };
  for (const c of ["r\\m -rf ~/Documents", "r''m -rf ~/Documents", '"r"m -rf ~/Documents'])
    expect(t2(c)).toMatch(/cannot be undone/);
  expect(t2("ma\\il -s hi x@y")).toMatch(/message to a person/);
  for (const c of [
    "cp x ~/.cl''aude/set''tings.json",
    "cp x ~/.c*e/s*ngs.json",
    "cp x ~/.b[b]/agents/x/agent.json",
  ])
    expect(t2(c)).toMatch(/protect hook/);
  expect(t2("rm -rf node_modules > /dev/null")).toBeNull();
  expect(t2("rm -rf node_modules 2>&1")).toBeNull();
});

test("Security on 751a771d (F1): deep $( nesting no longer overflows; the fallback reads $x and the rest", () => {
  const deep = `x=rm; $x -rf ~/Documents # ${"$(".repeat(12000)}`;
  const raw = JSON.stringify(call("Bash", { command: deep }));
  const r = runHook(raw, env, H, "/nonexistent/protect-plugin.conf", () => agent as never);
  expect(r.code).toBe(2);
  const t2 = (command: string) => {
    const input = { tool_name: "Bash", cwd: `${H}/work` } as Record<string, unknown>;
    let n = 0;
    Object.defineProperty(input, "tool_input", {
      get: () => {
        if (n++ === 0) throw new Error("boom");
        return { command };
      },
    });
    return crashVerdict(input as never, conf as never, () => agent as never, env);
  };
  expect(t2("x=rm; $x -rf ~/Documents")).toMatch(/cannot be undone/);
  expect(t2("$(echo rm) -rf ~/Documents")).toMatch(/could not read/);
  expect(t2("rm ~/Documents/*")).toMatch(/cannot be undone/);
  expect(t2("ln -s ~/Documents d && rm -rf d/")).toMatch(/cannot be undone/);
  expect(t2("cp x ~/.c[l]aude/settings.json")).toMatch(/protect hook/);
  expect(t2("gws gmail users messages send --raw x")).toMatch(/message to a person/);
  expect(t2("curl smtp://mail.x --mail-rcpt a@b -T m.txt")).toMatch(/message to a person/);
  // R1: none of these touch a ban or the hook's files.
  for (const c of [
    "bun test lib/hooks.test.ts",
    "vim settings.json",
    "cat ~/.claude/settings.json | jq .",
  ])
    expect(t2(c)).toBeNull();
});

test("Security on 751a771d (high): [!x] and [[:alpha:]] in a path are read as the shell reads them", () => {
  const sh = (command: string) =>
    decide(call("Bash", { command }), conf as never, () => agent as never, { projectId: "q", env });
  expect(sh("mv ~/.c[!x]aude /tmp/x")).toMatch(/protect hook/);
  expect(sh("mv ~/.c[[:alpha:]]aude /tmp/x")).toMatch(/protect hook/);
  expect(sh("mv ~/work/a[!x] /tmp/x")).toBeNull();
});

test("huge or exploding input is decided within 5 s (hook timeout is 30 s)", () => {
  const raw = (command: string) => JSON.stringify(call("Bash", { command }));
  const agentWho = () => ({ agent: "tech", pluginTeam: false, routineOrigin: false }) as never;
  const conf0 = "/nonexistent/protect-plugin.conf";
  // Architect 02.12: 150 000 spaces took 43 s before the 64 KB cap; now a plain deny.
  let t0 = Date.now();
  const spaces = runHook(raw(`${" ".repeat(150_000)}npm publish`), env, H, conf0, agentWho);
  expect(spaces.code).toBe(2);
  expect(Date.now() - t0).toBeLessThan(5000);
  // {a,b} 29 times (about 150 characters) took 2^29 steps; the 32-result cap now stops the work.
  t0 = Date.now();
  const many = runHook(raw(`echo ${"{a,b}".repeat(29)}; npm publish`), env, H, conf0, agentWho);
  expect(many.code).toBe(2);
  expect(many.err).toMatch(/publishing/);
  expect(Date.now() - t0).toBeLessThan(5000);
});
