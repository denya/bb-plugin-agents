// Owner 02.12 (hook scope): the protect-plugin hook acts only in sessions tied to agents,
// and it never outlives the plugin. Everything runs in a temporary HOME.
import { expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cleanupIfOrphaned,
  hookRegistered,
  lookup,
  pluginState,
  removeProtectHook,
  runHook,
} from "../scripts/protect-plugin.ts";

// Every test runs the hook wrapper in a shell: slow under a loaded full run.
setDefaultTimeout(30_000);

const SCRIPTS = join(import.meta.dir, "..", "scripts");
const SEND = JSON.stringify({ tool_name: "mcp__telegram-mcp__send_message", tool_input: {} });
const GUARDED_ENV = { PATH: "/usr/bin:/bin" };

const fresh = () => {
  const home = mkdtempSync(join(tmpdir(), "scope-"));
  mkdirSync(join(home, ".claude", "hooks"), { recursive: true });
  return home;
};
const install = (home: string, conf = "") => {
  const hooks = join(home, ".claude", "hooks");
  for (const f of ["protect-plugin.sh", "protect-plugin.ts"])
    copyFileSync(join(SCRIPTS, f), join(hooks, f));
  chmodSync(join(hooks, "protect-plugin.sh"), 0o755);
  writeFileSync(join(hooks, "protect-plugin.conf"), conf);
  return join(hooks, "protect-plugin.sh");
};
const wrapper = (script: string, home: string, env: Record<string, string>) =>
  spawnSync("/bin/bash", [script], {
    input: SEND,
    encoding: "utf8",
    env: { HOME: home, ...GUARDED_ENV, ...env },
  });
const record = (home: string, thread: string, who: Record<string, unknown>) => {
  const dir = join(home, ".bb", "protect-plugin-who");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${thread}.json`), JSON.stringify({ at: Date.now(), who }));
};
const ORDINARY = { agent: null, pluginTeam: false, routineOrigin: false };
const AGENT = { agent: "a", pluginTeam: false, routineOrigin: false };
const fakeBb = (dir: string, body: string) => {
  const bb = join(dir, "bb");
  writeFileSync(bb, `#!/bin/sh\n${body}\n`);
  chmodSync(bb, 0o755);
  return bb;
};
const settingsOf = (home: string, hooks: unknown) =>
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify(hooks, null, 2));

test("no BB_THREAD_ID (plain claude, IDE, other apps): instant pass, nothing printed", () => {
  const home = fresh();
  const script = install(home, `PROTECT_BUN="/nonexistent/bun"\n`);
  const r = wrapper(script, home, {});
  expect([r.status, r.stdout, r.stderr]).toEqual([0, "", ""]);
});

test("an unmarked BB thread, no bun, no conf: routine work (D-013) — only the bans", () => {
  const home = fresh();
  const script = install(home);
  const r = wrapper(script, home, { BB_THREAD_ID: "thr_plain1" });
  expect(r.status).toBe(2);
  const ok = spawnSync("/bin/bash", [script], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls -la" } }),
    encoding: "utf8",
    env: { HOME: home, ...GUARDED_ENV, BB_THREAD_ID: "thr_plain1" },
  });
  expect([ok.status, ok.stdout, ok.stderr]).toEqual([0, "", ""]);
});

test("a thread the plugin answered for as ordinary passes without starting bun", () => {
  const home = fresh();
  const flag = join(home, "bun-ran");
  const bun = join(home, "bun");
  writeFileSync(bun, `#!/bin/sh\ntouch ${flag}\nexit 2\n`);
  chmodSync(bun, 0o755);
  const script = install(home, `PROTECT_BUN="${bun}"\n`);
  record(home, "thr_plain1", ORDINARY);
  const r = wrapper(script, home, { BB_THREAD_ID: "thr_plain1" });
  expect([r.status, r.stderr]).toEqual([0, ""]);
  expect(existsSync(flag)).toBe(false);
});

test("a known agent's thread still fails closed without bun", () => {
  const home = fresh();
  const script = install(home);
  record(home, "thr_agent1", AGENT);
  const r = wrapper(script, home, { BB_THREAD_ID: "thr_agent1" });
  expect(r.status).toBe(2);
});

test("an orphaned entry is a no-op: script, ts or the whole folder gone", () => {
  const home = fresh();
  const script = install(home);
  const entry = `[ ! -x "${script}" ] || exec "${script}"`;
  const run = () =>
    spawnSync("/bin/sh", ["-c", entry], {
      input: SEND,
      encoding: "utf8",
      env: { HOME: home, ...GUARDED_ENV, BB_THREAD_ID: "thr_agent1" },
    });
  rmSyncQuiet(join(home, ".claude", "hooks", "protect-plugin.ts"));
  expect(run().status).toBe(0); // script without its ts
  rmSyncQuiet(script);
  const r = run(); // script gone
  expect([r.status, r.stdout, r.stderr]).toEqual([0, "", ""]);
});

function rmSyncQuiet(p: string) {
  spawnSync("rm", ["-f", p]);
}

test("missing state: no answer from the plugin and none remembered → routine work (D-013): the bans apply, the rest passes", () => {
  const home = "/h";
  const confPath = join(fresh(), "none.conf");
  const send = { tool_name: "mcp__telegram-mcp__send_message", tool_input: {} };
  const env = { BB_THREAD_ID: "thr_plain1" };
  const none = runHook(JSON.stringify(send), env, home, confPath, () => null);
  expect(none.code).toBe(2);
  const read = { tool_name: "mcp__telegram-mcp__get_messages", tool_input: {} };
  expect(runHook(JSON.stringify(read), env, home, confPath, () => null).code).toBe(0);
  const agent = runHook(JSON.stringify(send), env, home, confPath, () => ({ ...AGENT }));
  expect(agent.code).toBe(2);
  const noThread = runHook(JSON.stringify(send), {}, home, confPath, () => ({ ...AGENT }));
  expect(noThread).toEqual({ code: 0 });
  const ordinary = runHook(JSON.stringify(send), env, home, confPath, () => ({ ...ORDINARY }));
  expect(ordinary).toEqual({ code: 0 });
});

test("a removed or disabled plugin: one try, no waiting, the hook takes itself out; a reload keeps retrying", () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-bb-"));
  const calls = join(dir, "calls");
  const gone = fakeBb(
    dir,
    `echo "$1 $2" >>${calls}\nif [ "$1" = plugin ]; then echo '{"plugins":[{"id":"other","enabled":true}]}'; else exit 1; fi`,
  );
  let went = 0;
  const t0 = Date.now();
  expect(lookup(gone, "thr_plain1", join(dir, "who"), 3, 5000, () => (went += 1))).toBeNull();
  expect(Date.now() - t0).toBeLessThan(4000);
  expect(went).toBe(1);
  expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
    "agents thread-agent",
    "plugin list",
  ]);
  const dir2 = mkdtempSync(join(tmpdir(), "scope-bb-"));
  const reload = fakeBb(
    dir2,
    `if [ "$1" = plugin ]; then echo '{"plugins":[{"id":"agents","enabled":true}]}'; else exit 1; fi`,
  );
  let again = 0;
  expect(lookup(reload, "thr_plain1", join(dir2, "who"), 2, 0, () => (again += 1))).toBeNull();
  expect(again).toBe(0);
});

test("pluginState: enabled, disabled, absent, unreadable", () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-bb-"));
  const of = (out: string) => pluginState(fakeBb(dir, `echo '${out}'`), "agents");
  expect(of('{"plugins":[{"id":"agents","enabled":true}]}')).toBe("enabled");
  expect(of('{"plugins":[{"id":"agents","enabled":false}]}')).toBe("gone");
  expect(of('{"plugins":[{"id":"x","enabled":true}]}')).toBe("gone");
  expect(of("not json")).toBe("unknown");
  expect(pluginState(join(dir, "missing-bb"), "agents")).toBe("unknown");
});

const LEGACY = (home: string) => join(home, ".claude", "hooks", "protect-plugin.sh");
const withEntries = (home: string, cmd: string) =>
  settingsOf(home, {
    model: "x",
    hooks: {
      PreToolUse: [
        { matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/other.sh" }] },
        { matcher: "Edit|Bash", hooks: [{ type: "command", command: cmd, timeout: 30 }] },
      ],
      Stop: [{ hooks: [{ type: "command", command: "/x/stop-protect-plugin.shx" }] }],
    },
  });

test("uninstall removes the entry (0.5.x bare path and guarded form), the copy and the records; other hooks stay", () => {
  for (const mk of [LEGACY, (h: string) => `[ ! -x "${LEGACY(h)}" ] || exec "${LEGACY(h)}"`]) {
    const home = fresh();
    install(home, "X=1\n");
    mkdirSync(join(home, ".bb", "protect-plugin-who"), { recursive: true });
    withEntries(home, mk(home));
    expect(hookRegistered(home)).toBe(true);
    const r = removeProtectHook(home);
    expect(r.entry).toBe(true);
    expect(r.files.sort()).toEqual([
      "protect-plugin.conf",
      "protect-plugin.sh",
      "protect-plugin.ts",
    ]);
    const j = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
    expect(j.model).toBe("x");
    expect(j.hooks.PreToolUse).toEqual([
      { matcher: "Bash", hooks: [{ type: "command", command: "/usr/local/bin/other.sh" }] },
    ]);
    expect(j.hooks.Stop).toHaveLength(1);
    expect(existsSync(`${join(home, ".claude", "settings.json")}.bak-protect-plugin`)).toBe(true);
    expect(existsSync(LEGACY(home))).toBe(false);
    expect(existsSync(join(home, ".bb", "protect-plugin-who"))).toBe(false);
    expect(hookRegistered(home)).toBe(false);
  }
});

test("uninstall leaves scripts kept without an entry, and a settings file that is not JSON", () => {
  const home = fresh();
  install(home, "X=1\n");
  settingsOf(home, { hooks: {} });
  expect(removeProtectHook(home)).toEqual({ entry: false, files: [], unreadable: false });
  expect(existsSync(LEGACY(home))).toBe(true);
  const bad = fresh();
  install(bad);
  writeFileSync(join(bad, ".claude", "settings.json"), "{ not json // protect-plugin.sh");
  expect(removeProtectHook(bad).unreadable).toBe(true);
  expect(readFileSync(join(bad, ".claude", "settings.json"), "utf8")).toContain("not json");
  expect(existsSync(LEGACY(bad))).toBe(true);
  expect(hookRegistered(bad)).toBe(false);
});

test("a settings entry that only mentions the name in other words is not this hook", () => {
  const home = fresh();
  settingsOf(home, {
    hooks: {
      PreToolUse: [{ hooks: [{ type: "command", command: "echo protect-plugin.shx" }] }],
    },
  });
  expect(hookRegistered(home)).toBe(false);
});

test("plugin removed or disabled → cleanup takes the hook out; enabled or unknown → it stays", () => {
  const mk = (out: string) => {
    const home = fresh();
    install(home);
    withEntries(home, LEGACY(home));
    const bb = fakeBb(home, `echo '${out}'`);
    return { home, bb };
  };
  const off = mk('{"plugins":[]}');
  expect(cleanupIfOrphaned(off.home, off.bb)).toBe(true);
  expect(hookRegistered(off.home)).toBe(false);
  const on = mk('{"plugins":[{"id":"agents","enabled":true}]}');
  expect(cleanupIfOrphaned(on.home, on.bb)).toBe(false);
  expect(hookRegistered(on.home)).toBe(true);
  const dead = mk("");
  expect(cleanupIfOrphaned(dead.home, dead.bb)).toBe(false);
  expect(hookRegistered(dead.home)).toBe(true);
});

test("the installer writes the guarded entry once; the uninstaller removes it", () => {
  const home = fresh();
  const bin = join(home, "bin");
  mkdirSync(bin);
  fakeBb(
    bin,
    `echo '{"plugins":[{"id":"agents","enabled":true,"source":"path:/x/bb-plugin-agents","rootDir":"/x/bb-plugin-agents"}]}'`,
  );
  const env = { HOME: home, PATH: `${bin}:${process.env.PATH}`, BB_CLI: join(bin, "bb") };
  const sh = (f: string) =>
    spawnSync("/bin/bash", [join(SCRIPTS, f), "proj_x"], { encoding: "utf8", env });
  const a = sh("install-protect-plugin.sh");
  expect(a.status).toBe(0);
  sh("install-protect-plugin.sh");
  const j = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
  expect(j.hooks.PreToolUse).toHaveLength(1);
  expect(j.hooks.PreToolUse[0].hooks[0].command).toBe(
    `[ ! -x "${LEGACY(home)}" ] || exec "${LEGACY(home)}"`,
  );
  expect(readFileSync(join(home, ".claude", "hooks", "protect-plugin.conf"), "utf8")).toContain(
    'PROTECT_PLUGIN="agents"',
  );
  const b = sh("uninstall-protect-plugin.sh");
  expect(b.status).toBe(0);
  expect(hookRegistered(home)).toBe(false);
  expect(existsSync(LEGACY(home))).toBe(false);
});
