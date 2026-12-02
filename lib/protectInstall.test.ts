// 0.5.13 (owner 02.12): the plugin registers its own protect-plugin hook, as on a plain
// marketplace install, and puts it back when someone else's rewrite of settings.json drops
// it (doctor said «registered NO» on 02.12 for exactly that). Everything runs in a temp HOME.
import { expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureProtectHook,
  HOOK_MATCHER,
  hookCommand,
  hookRegistered,
  removeProtectHook,
} from "../scripts/protect-plugin.ts";
import { ensurePluginHook, pluginRoot, scheduleOrphanCheck } from "./protectInstall.ts";

const ROOT = join(import.meta.dir, "..");
const SCRIPTS = join(ROOT, "scripts");
const fresh = () => mkdtempSync(join(tmpdir(), "hookinst-"));
const settingsOf = (home: string) =>
  JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
const script = (home: string) => join(home, ".claude", "hooks", "protect-plugin.sh");
const ensure = (home: string, pluginId = "agents") =>
  ensureProtectHook({ home, srcDir: SCRIPTS, pluginId, repo: ROOT, selfTest: false });
const ours = (home: string) =>
  (
    settingsOf(home).hooks.PreToolUse as Array<{
      matcher: string;
      hooks: Array<{ command: string }>;
    }>
  )
    .flatMap((e) => e.hooks.map((h) => ({ matcher: e.matcher, command: h.command })))
    .filter((h) => h.command.includes("protect-plugin.sh"));

test("an empty home: the plugin registers the guarded entry, copies the scripts, writes the conf", () => {
  const home = fresh();
  const r = ensure(home, "agents-mkt");
  expect(r.problem).toBe("");
  expect(r.registered).toBe(true);
  expect(r.changed).toEqual(["files", "conf", "entry"]);
  expect(hookRegistered(home)).toBe(true);
  expect(ours(home)).toEqual([{ matcher: HOOK_MATCHER, command: hookCommand(script(home)) }]);
  expect(readFileSync(script(home), "utf8")).toBe(
    readFileSync(join(SCRIPTS, "protect-plugin.sh"), "utf8"),
  );
  expect(statSync(script(home)).mode & 0o111).not.toBe(0);
  const conf = readFileSync(join(home, ".claude", "hooks", "protect-plugin.conf"), "utf8");
  // The plugin's own id: with a wrong one the hook would read the plugin as gone.
  expect(conf).toContain('PROTECT_PLUGIN="agents-mkt"');
  expect(conf).toContain(`PROTECT_REPO="${ROOT}"`);
  expect(conf).toContain('PROTECT_PRIVATE_PATHS="~/Documents,~/Desktop,~/Downloads"');
  // Idempotent: the second call writes nothing.
  expect(ensure(home, "agents-mkt").changed).toEqual([]);
});

test("02.12 regression: an entry dropped by another writer while the files stay comes back; other settings stay", () => {
  const home = fresh();
  ensure(home);
  // What happened live: a rewrite added autoMode and lost our entry; files untouched.
  const other = {
    autoMode: { allow: ["$defaults"] },
    permissions: { defaultMode: "auto" },
    hooks: {
      PreToolUse: [{ matcher: "Read", hooks: [{ type: "command", command: "bash x.sh" }] }],
      Stop: [{ hooks: [{ type: "command", command: "bash stop.sh" }] }],
    },
  };
  writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify(other));
  expect(hookRegistered(home)).toBe(false);
  const r = ensure(home);
  expect(r.changed).toEqual(["entry"]);
  expect(r.registered).toBe(true);
  const j = settingsOf(home);
  expect(j.autoMode).toEqual(other.autoMode);
  expect(j.permissions).toEqual(other.permissions);
  expect(j.hooks.Stop).toEqual(other.hooks.Stop);
  expect(j.hooks.PreToolUse[0]).toEqual(other.hooks.PreToolUse[0]);
  expect(ours(home)).toHaveLength(1);
  // The previous file is kept as a backup.
  expect(
    JSON.parse(readFileSync(join(home, ".claude", "settings.json.bak-protect-plugin"), "utf8")),
  ).toEqual(other);
});

test("a stale installed copy is replaced; the user's project and private folders are kept", () => {
  const home = fresh();
  ensure(home);
  const hooks = join(home, ".claude", "hooks");
  writeFileSync(join(hooks, "protect-plugin.ts"), "// old build\n");
  writeFileSync(
    join(hooks, "protect-plugin.conf"),
    'PROTECT_PROJECT="proj_x"\nPROTECT_PRIVATE_PATHS="none"\n',
  );
  const r = ensure(home);
  expect(r.changed).toEqual(["files", "conf"]);
  expect(readFileSync(join(hooks, "protect-plugin.ts"), "utf8")).toBe(
    readFileSync(join(SCRIPTS, "protect-plugin.ts"), "utf8"),
  );
  const conf = readFileSync(join(hooks, "protect-plugin.conf"), "utf8");
  expect(conf).toContain('PROTECT_PROJECT="proj_x"');
  expect(conf).toContain('PROTECT_PRIVATE_PATHS="none"');
});

test("the 0.5.x bare entry is upgraded to the guarded one, never doubled", () => {
  const home = fresh();
  mkdirSync(join(home, ".claude"), { recursive: true });
  const bare = { type: "command", command: script(home), timeout: 30 };
  writeFileSync(
    join(home, ".claude", "settings.json"),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [bare] },
          { matcher: "Edit", hooks: [bare, { type: "command", command: "keep.sh" }] },
        ],
      },
    }),
  );
  ensure(home);
  expect(ours(home)).toEqual([{ matcher: HOOK_MATCHER, command: hookCommand(script(home)) }]);
  // Our hook gets an entry of its own; another tool's hook keeps its own matcher.
  expect(settingsOf(home).hooks.PreToolUse).toEqual([
    { matcher: "Edit", hooks: [{ type: "command", command: "keep.sh" }] },
    {
      matcher: HOOK_MATCHER,
      hooks: [{ type: "command", command: hookCommand(script(home)), timeout: 30 }],
    },
  ]);
});

test("Security v0.5.13: no foreign matcher widened, foreign empty entries kept, links never followed", () => {
  const home = fresh();
  const claude = join(home, ".claude");
  mkdirSync(claude, { recursive: true });
  const outside = join(home, "outside.txt");
  writeFileSync(outside, "keep me");
  const foreign = [
    { matcher: "Bash", hooks: [{ type: "command", command: "bash-only.sh" }] },
    { matcher: "Read", hooks: [] },
  ];
  writeFileSync(join(claude, "settings.json"), JSON.stringify({ hooks: { PreToolUse: foreign } }));
  // A link planted at the backup name and at the old fixed temp name.
  symlinkSync(outside, join(claude, "settings.json.bak-protect-plugin"));
  symlinkSync(outside, join(claude, "settings.json.tmp-protect-plugin"));
  const conf = join(claude, "hooks", "protect-plugin.conf");
  mkdirSync(join(claude, "hooks"), { recursive: true });
  writeFileSync(conf, 'PROTECT_WHO_DIR=""\n');
  const r = ensure(home);
  expect(r.registered).toBe(true);
  expect(readFileSync(outside, "utf8")).toBe("keep me");
  expect(lstatSync(join(claude, "settings.json.bak-protect-plugin")).isSymbolicLink()).toBe(false);
  const pre = settingsOf(home).hooks.PreToolUse;
  expect(pre.slice(0, 2)).toEqual(foreign);
  expect(pre).toHaveLength(3);
  expect(readFileSync(conf, "utf8")).toContain('PROTECT_WHO_DIR=""');
  // No temp file is left behind.
  expect(readdirSync(claude).filter((f) => f.includes(".tmp-"))).toEqual([
    "settings.json.tmp-protect-plugin",
  ]);
});

test("a settings.json kept as a link (dotfiles) stays a link; its target gets the entry", () => {
  const home = fresh();
  const claude = join(home, ".claude");
  mkdirSync(claude, { recursive: true });
  const real = join(home, "dotfiles-settings.json");
  writeFileSync(real, JSON.stringify({ theme: "dark" }));
  symlinkSync(real, join(claude, "settings.json"));
  expect(ensure(home).registered).toBe(true);
  expect(lstatSync(join(claude, "settings.json")).isSymbolicLink()).toBe(true);
  const j = JSON.parse(readFileSync(real, "utf8"));
  expect(j.theme).toBe("dark");
  expect(j.hooks.PreToolUse).toHaveLength(1);
  expect(removeProtectHook(home).entry).toBe(true);
  expect(lstatSync(join(claude, "settings.json")).isSymbolicLink()).toBe(true);
  expect(JSON.parse(readFileSync(real, "utf8"))).toEqual({ theme: "dark" });
});

test("a settings.json that is not JSON is never rewritten", () => {
  const home = fresh();
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), "{ not json");
  const r = ensure(home);
  expect(r.registered).toBe(false);
  expect(r.problem).toContain("not valid JSON");
  expect(readFileSync(join(home, ".claude", "settings.json"), "utf8")).toBe("{ not json");
});

test("removal after the plugin's install still takes everything out", () => {
  const home = fresh();
  ensure(home);
  const r = removeProtectHook(home);
  expect(r.entry).toBe(true);
  expect(r.files.sort()).toEqual(["protect-plugin.conf", "protect-plugin.sh", "protect-plugin.ts"]);
  expect(hookRegistered(home)).toBe(false);
});

test("the plugin finds its scripts from source and from the built dist/server.js", () => {
  expect(pluginRoot(join(ROOT, "lib", "protectInstall.ts"))).toBe(ROOT);
  expect(pluginRoot(join(ROOT, "dist", "server.js"))).toBe(ROOT);
  const home = fresh();
  const r = ensurePluginHook("agents", home, { PATH: "/usr/bin:/bin" }, ROOT);
  expect(r.registered).toBe(true);
  // Run under bun, so the copy passed its own --self-test and the conf names this bun.
  const conf = readFileSync(join(home, ".claude", "hooks", "protect-plugin.conf"), "utf8");
  expect(conf).toContain(`PROTECT_BUN="${process.execPath}"`);
}, 60_000);

test("the plugin registers the hook on load and re-checks it (no manual installer)", () => {
  const server = readFileSync(join(ROOT, "server.ts"), "utf8");
  expect(server).toContain('keepHook("startup")');
  expect(server).toContain('keepHook("check")');
  expect(server).toContain("ensurePluginHook(");
});

test("on dispose the orphan check starts on the conf's bun (the plugin host is node)", async () => {
  const home = fresh();
  ensure(home);
  const hooks = join(home, ".claude", "hooks");
  const log = join(home, "argv.txt");
  const fakeBun = join(home, "fake-bun");
  writeFileSync(fakeBun, `#!/bin/sh\necho "$@" > "${log}"\n`, { mode: 0o755 });
  const conf = readFileSync(join(hooks, "protect-plugin.conf"), "utf8").replace(
    /^PROTECT_BUN=.*$/m,
    `PROTECT_BUN="${fakeBun}"`,
  );
  writeFileSync(join(hooks, "protect-plugin.conf"), conf);
  expect(scheduleOrphanCheck(home)).toBe(true);
  for (let i = 0; i < 50 && !existsSync(log); i++) await new Promise((r) => setTimeout(r, 20));
  expect(readFileSync(log, "utf8").trim()).toBe(
    `${join(hooks, "protect-plugin.ts")} --cleanup-if-orphaned 45`,
  );
  // No entry: nothing to check, nothing started.
  removeProtectHook(home);
  expect(scheduleOrphanCheck(home)).toBe(false);
});
