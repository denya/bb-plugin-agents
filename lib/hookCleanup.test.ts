// AGT-334 (D-028): the old protect hook's cleanup takes out only the plugin's own
// settings entry, edits the file in place, deletes nothing, runs once.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { doctorFacts, doctorFix, doctorText } from "./doctor.ts";
import { fakeRuntime } from "./fakes.ts";
import {
  cleanupHooks,
  hookLeftovers,
  LEGACY_FORMS,
  MARKER,
  removeHookEntry,
} from "./hookCleanup.ts";

afterEach(() => {
  cleanupHooks.beforeWrite = null;
  cleanupHooks.afterWrite = null;
});

function world() {
  const home = mkdtempSync(join(tmpdir(), "agt334-home-"));
  const data = mkdtempSync(join(tmpdir(), "agt334-data-"));
  const claude = join(home, ".claude");
  mkdirSync(join(claude, "hooks"), { recursive: true });
  const settings = join(claude, "settings.json");
  const guarded = LEGACY_FORMS[1]?.command(home) as string;
  const bare = LEGACY_FORMS[0]?.command(home) as string;
  const plugin = (cmd = guarded) => ({
    matcher: "Edit|Write|MultiEdit|NotebookEdit|Bash|mcp__.*",
    hooks: [{ type: "command", command: cmd, timeout: 30 }],
  });
  return { home, data, claude, settings, guarded, bare, plugin };
}

/** Every path under a folder with its type and content: the "nothing deleted" check. */
function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const st = lstatSync(p);
      const key = relative(root, p);
      if (st.isSymbolicLink()) out[key] = `link:${readlinkSync(p)}`;
      else if (st.isDirectory()) {
        out[key] = "dir";
        walk(p);
      } else if (st.isFile()) out[key] = `file:${readFileSync(p, "utf8")}`;
      else out[key] = "other";
    }
  };
  walk(root);
  return out;
}

const marker = (data: string) => existsSync(join(data, MARKER));

test("1: a clean home is not written; the marker goes into plugin data", () => {
  const w = world();
  expect(removeHookEntry(w.home, w.data).status).toBe("nothing");
  expect(readdirSync(w.claude)).toEqual(["hooks"]);
  expect(marker(w.data)).toBe(true);
  const w2 = world();
  const text = '{"hooks":{"PreToolUse":[{"hooks":[{"command":"other.sh"}]}]}}';
  writeFileSync(w2.settings, text);
  const t = statSync(w2.settings).mtimeMs;
  expect(removeHookEntry(w2.home, w2.data).status).toBe("nothing");
  expect(readFileSync(w2.settings, "utf8")).toBe(text);
  expect(statSync(w2.settings).mtimeMs).toBe(t);
});

test("2: only the plugin's hook objects go; inode, mode and hard links stay", () => {
  const w = world();
  const foreign = { matcher: "Bash", hooks: [{ type: "command", command: "/x/mine.sh" }] };
  const mixed = {
    matcher: "*",
    hooks: [
      { type: "command", command: w.guarded, timeout: 30 },
      { type: "command", command: "/x/also.sh" },
    ],
  };
  const j = {
    model: "opus",
    hooks: {
      PreToolUse: [foreign, w.plugin(), mixed],
      Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
    },
    env: { A: "1" },
  };
  writeFileSync(w.settings, JSON.stringify(j));
  chmodSync(w.settings, 0o644);
  const hard = join(w.home, "hard.json");
  linkSync(w.settings, hard);
  const ino = statSync(w.settings).ino;
  const r = removeHookEntry(w.home, w.data);
  expect(r.status).toBe("removed");
  expect(r.removed).toBe(2);
  const after = JSON.parse(readFileSync(w.settings, "utf8"));
  expect(after).toEqual({
    model: "opus",
    hooks: {
      PreToolUse: [foreign, { matcher: "*", hooks: [{ type: "command", command: "/x/also.sh" }] }],
      Stop: j.hooks.Stop,
    },
    env: { A: "1" },
  });
  expect(Object.keys(after)).toEqual(["model", "hooks", "env"]);
  expect(statSync(w.settings).ino).toBe(ino);
  expect(statSync(w.settings).mode & 0o777).toBe(0o644);
  expect(JSON.parse(readFileSync(hard, "utf8"))).toEqual(after);
  if (process.platform === "darwin") {
    const set = spawnSync("xattr", ["-w", "com.example.t", "v", w.settings]);
    if (set.status === 0) {
      writeFileSync(w.settings, JSON.stringify(j));
      removeHookEntry(w.home, w.data, { force: true });
      const got = spawnSync("xattr", ["-p", "com.example.t", w.settings]).stdout.toString().trim();
      expect(got).toBe("v");
    }
  }
});

test("3: each exact form an installer wrote is removed", () => {
  for (const form of LEGACY_FORMS) {
    const w = world();
    writeFileSync(
      w.settings,
      JSON.stringify({ hooks: { PreToolUse: [w.plugin(form.command(w.home))] } }),
    );
    const r = removeHookEntry(w.home, w.data);
    expect(r.status).toBe("removed");
    expect(r.versions).toEqual([form.versions]);
    expect(JSON.parse(readFileSync(w.settings, "utf8"))).toEqual({ hooks: { PreToolUse: [] } });
  }
});

test("4: look-alikes stay", () => {
  const w = world();
  const j = {
    hooks: {
      PreToolUse: [
        w.plugin("/opt/x/protect-plugin.sh"),
        w.plugin(join(w.home, ".claude/hooks/my-protect-plugin.sh")),
        w.plugin(`${w.bare} --extra`),
        w.plugin(`${w.guarded} `),
      ],
    },
  };
  const text = JSON.stringify(j);
  writeFileSync(w.settings, text);
  expect(removeHookEntry(w.home, w.data).status).toBe("nothing");
  expect(readFileSync(w.settings, "utf8")).toBe(text);
});

test("5: empty foreign groups, a group with no hooks key and an empty hooks object stay", () => {
  const w = world();
  const j = {
    hooks: {
      PreToolUse: [{ matcher: "A", hooks: [] }, { matcher: "B" }, w.plugin()],
      PostToolUse: [],
    },
  };
  writeFileSync(w.settings, JSON.stringify(j));
  removeHookEntry(w.home, w.data);
  expect(JSON.parse(readFileSync(w.settings, "utf8"))).toEqual({
    hooks: { PreToolUse: [{ matcher: "A", hooks: [] }, { matcher: "B" }], PostToolUse: [] },
  });
  const w2 = world();
  writeFileSync(w2.settings, JSON.stringify({ hooks: {} }));
  expect(removeHookEntry(w2.home, w2.data).status).toBe("nothing");
  expect(readFileSync(w2.settings, "utf8")).toBe('{"hooks":{}}');
});

test("6: a settings link to a dotfiles file stays a link; the target keeps inode and mode", () => {
  const w = world();
  mkdirSync(join(w.home, "dotfiles"));
  const real = join(w.home, "dotfiles", "settings.json");
  writeFileSync(real, JSON.stringify({ a: 1, hooks: { PreToolUse: [w.plugin()] } }));
  chmodSync(real, 0o644);
  symlinkSync(real, w.settings);
  const ino = statSync(real).ino;
  const r = removeHookEntry(w.home, w.data);
  expect(r.status).toBe("removed");
  expect(r.path).toBe(realpathSync(real));
  expect(lstatSync(w.settings).isSymbolicLink()).toBe(true);
  expect(readlinkSync(w.settings)).toBe(real);
  expect(statSync(real).ino).toBe(ino);
  expect(statSync(real).mode & 0o777).toBe(0o644);
  expect(JSON.parse(readFileSync(real, "utf8"))).toEqual({ a: 1, hooks: { PreToolUse: [] } });
});

test("7, 10: Security's case: settings links to the .bak file; nothing under HOME is deleted", () => {
  const w = world();
  const bak = join(w.claude, "settings.json.bak-protect-plugin");
  writeFileSync(bak, JSON.stringify({ mine: true, hooks: { PreToolUse: [w.plugin()] } }));
  symlinkSync(bak, w.settings);
  // Directories (with content) at every leftover path, plus the real hook files.
  mkdirSync(join(w.claude, "hooks", "protect-plugin.sh"));
  writeFileSync(join(w.claude, "hooks", "protect-plugin.sh", "keep.txt"), "k");
  writeFileSync(join(w.claude, "hooks", "protect-plugin.ts"), "x");
  writeFileSync(join(w.claude, "hooks", "protect-plugin.conf"), "x");
  mkdirSync(join(w.home, ".bb", "protect-plugin-who"), { recursive: true });
  writeFileSync(join(w.home, ".bb", "protect-plugin-who", "thr_x.json"), "{}");
  const before = tree(w.home);
  const ino = statSync(bak).ino;
  const r = removeHookEntry(w.home, w.data);
  expect(r.status).toBe("removed");
  expect(lstatSync(w.settings).isSymbolicLink()).toBe(true);
  expect(statSync(bak).ino).toBe(ino);
  expect(JSON.parse(readFileSync(bak, "utf8"))).toEqual({ mine: true, hooks: { PreToolUse: [] } });
  const after = tree(w.home);
  const bakKey = relative(w.home, bak);
  for (const k of Object.keys(before)) {
    expect(after[k], k).toBeDefined();
    if (k !== bakKey) expect(after[k], k).toBe(before[k] as string);
  }
  expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
  expect(r.leftovers.map((l) => l.type).sort()).toEqual(["dir", "dir", "file", "file", "file"]);
});

test("8: a dangling link and a link loop are skipped, untouched, the skip recorded", () => {
  const w = world();
  symlinkSync(join(w.home, "nowhere.json"), w.settings);
  const r = removeHookEntry(w.home, w.data);
  expect(r.status).toBe("skipped");
  expect(r.reason).toBe("a dangling link");
  expect(readFileSync(join(w.data, MARKER), "utf8")).toContain("dangling");
  const w2 = world();
  const a = join(w2.claude, "a.json");
  symlinkSync(a, w2.settings);
  symlinkSync(w2.settings, a);
  const r2 = removeHookEntry(w2.home, w2.data);
  expect(r2.status).toBe("skipped");
  expect(r2.reason).toBe("a link loop");
});

test("9: a directory at settings.json is left with its content", () => {
  const w = world();
  mkdirSync(w.settings);
  writeFileSync(join(w.settings, "inside.txt"), "x");
  expect(removeHookEntry(w.home, w.data).status).toBe("skipped");
  expect(readFileSync(join(w.settings, "inside.txt"), "utf8")).toBe("x");
});

test("11: bad JSON: same bytes, marker set", () => {
  const w = world();
  const text = `{ "hooks": { // ${w.guarded}`;
  writeFileSync(w.settings, text);
  const r = removeHookEntry(w.home, w.data);
  expect(r.status).toBe("skipped");
  expect(r.text).toContain("not JSON");
  expect(readFileSync(w.settings, "utf8")).toBe(text);
  expect(marker(w.data)).toBe(true);
});

test("12: a fifo at settings.json returns at once, skipped", () => {
  const w = world();
  if (spawnSync("mkfifo", [w.settings]).status !== 0) return;
  expect(removeHookEntry(w.home, w.data).status).toBe("skipped");
});

test("13: a file over 1 MB is skipped", () => {
  const w = world();
  writeFileSync(
    w.settings,
    JSON.stringify({ pad: "x".repeat(1_100_000), hooks: { PreToolUse: [w.plugin()] } }),
  );
  const r = removeHookEntry(w.home, w.data);
  expect(r.status).toBe("skipped");
  expect(r.reason).toBe("larger than 1 MB");
});

test("14: a change between read and write: no write, no marker; the next run succeeds", () => {
  const w = world();
  writeFileSync(w.settings, JSON.stringify({ hooks: { PreToolUse: [w.plugin()] } }));
  cleanupHooks.beforeWrite = (t) =>
    writeFileSync(t, JSON.stringify({ user: "edit", hooks: { PreToolUse: [w.plugin()] } }));
  const r = removeHookEntry(w.home, w.data);
  expect(r.status).toBe("retry");
  expect(marker(w.data)).toBe(false);
  expect(JSON.parse(readFileSync(w.settings, "utf8")).user).toBe("edit");
  cleanupHooks.beforeWrite = null;
  expect(removeHookEntry(w.home, w.data).status).toBe("removed");
  expect(JSON.parse(readFileSync(w.settings, "utf8"))).toEqual({
    user: "edit",
    hooks: { PreToolUse: [] },
  });
});

test("15: a write error keeps the original bytes and sets no marker", () => {
  const w = world();
  const text = JSON.stringify({ hooks: { PreToolUse: [w.plugin()] } });
  writeFileSync(w.settings, text);
  chmodSync(w.settings, 0o444);
  if (process.getuid?.() === 0) return;
  const r = removeHookEntry(w.home, w.data);
  expect(r.status).toBe("retry");
  expect(readFileSync(w.settings, "utf8")).toBe(text);
  expect(marker(w.data)).toBe(false);
  chmodSync(w.settings, 0o644);
});

test("16: with the marker ~/.claude is not read; without it a cleaned file is not written", () => {
  const w = world();
  writeFileSync(w.settings, JSON.stringify({ hooks: { PreToolUse: [w.plugin()] } }));
  removeHookEntry(w.home, w.data);
  // The entry comes back (say, an old version ran): the marker keeps the plugin away.
  const text = JSON.stringify({ hooks: { PreToolUse: [w.plugin()] } });
  writeFileSync(w.settings, text);
  chmodSync(w.claude, 0o000);
  try {
    expect(removeHookEntry(w.home, w.data).status).toBe("done-before");
  } finally {
    chmodSync(w.claude, 0o755);
  }
  expect(readFileSync(w.settings, "utf8")).toBe(text);
  // Marker deleted, file already clean: nothing is written.
  const w2 = world();
  writeFileSync(w2.settings, JSON.stringify({ hooks: { PreToolUse: [w2.plugin()] } }));
  removeHookEntry(w2.home, w2.data);
  const clean = readFileSync(w2.settings, "utf8");
  const t = statSync(w2.settings).mtimeMs;
  rmSync(join(w2.data, MARKER));
  expect(removeHookEntry(w2.home, w2.data).status).toBe("nothing");
  expect(readFileSync(w2.settings, "utf8")).toBe(clean);
  expect(statSync(w2.settings).mtimeMs).toBe(t);
});

test("17: the read-only report finds the entry and the files; force runs past the marker, deleting nothing", () => {
  const w = world();
  writeFileSync(w.settings, JSON.stringify({ hooks: { PreToolUse: [w.plugin()] } }));
  writeFileSync(join(w.claude, "hooks", "protect-plugin.sh"), "x");
  const before = readFileSync(w.settings, "utf8");
  const rep = hookLeftovers(w.home);
  expect(rep.entry).toBe(true);
  expect(rep.leftovers).toEqual([
    expect.objectContaining({ path: join(w.claude, "hooks", "protect-plugin.sh"), type: "file" }),
  ]);
  expect(readFileSync(w.settings, "utf8")).toBe(before);
  writeFileSync(join(w.data, MARKER), "{}");
  const r = removeHookEntry(w.home, w.data, { force: true });
  expect(r.status).toBe("removed");
  expect(existsSync(join(w.claude, "hooks", "protect-plugin.sh"))).toBe(true);
});

test("18: the log line and the marker name the path, the count and the files left in place", () => {
  const w = world();
  writeFileSync(w.settings, JSON.stringify({ hooks: { PreToolUse: [w.plugin()] } }));
  writeFileSync(join(w.claude, "settings.json.bak-protect-plugin"), "{}");
  const r = removeHookEntry(w.home, w.data, { version: "0.5.19" });
  expect(r.text).toContain(`from ${r.path}`);
  expect(r.text).toContain("1 hook object(s)");
  expect(r.text).toContain("formatting normalised");
  expect(r.text).toContain("settings.json.bak-protect-plugin (file)");
  const m = JSON.parse(readFileSync(join(w.data, MARKER), "utf8"));
  expect(m).toMatchObject({ version: "0.5.19", result: r.text });
});

test("10: directories with content at the leftover paths: untouched; only the settings content differs", () => {
  const w = world();
  writeFileSync(w.settings, JSON.stringify({ a: 1, hooks: { PreToolUse: [w.plugin()] } }));
  for (const d of [
    join(w.claude, "hooks", "protect-plugin.sh"),
    join(w.claude, "settings.json.bak-protect-plugin"),
    join(w.home, ".bb", "protect-plugin-who"),
  ]) {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "inside.txt"), "keep");
  }
  const before = tree(w.home);
  expect(removeHookEntry(w.home, w.data).status).toBe("removed");
  const after = tree(w.home);
  expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
  for (const k of Object.keys(before))
    if (k !== ".claude/settings.json") expect(after[k], k).toBe(before[k] as string);
});

test("15: a failed re-read check puts the original bytes back; no marker", () => {
  const w = world();
  const text = JSON.stringify({ hooks: { PreToolUse: [w.plugin()] } });
  writeFileSync(w.settings, text);
  cleanupHooks.afterWrite = (t) => writeFileSync(t, "{ torn");
  const r = removeHookEntry(w.home, w.data);
  expect(r.status).toBe("retry");
  expect(r.text).toContain("original bytes are back");
  expect(readFileSync(w.settings, "utf8")).toBe(text);
  expect(marker(w.data)).toBe(false);
});

test("errors never throw: an unreadable file, an unreadable ~/.claude, an unwritable data folder", () => {
  if (process.getuid?.() === 0) return;
  const w = world();
  const text = JSON.stringify({ hooks: { PreToolUse: [w.plugin()] } });
  writeFileSync(w.settings, text);
  chmodSync(w.settings, 0o000);
  try {
    const r = removeHookEntry(w.home, w.data);
    expect(r.status).toBe("retry");
    expect(marker(w.data)).toBe(false);
  } finally {
    chmodSync(w.settings, 0o644);
  }
  chmodSync(w.claude, 0o000);
  try {
    const r = removeHookEntry(w.home, w.data);
    expect(r.status).toBe("retry");
    expect(r.reason).toBe("unreadable");
    expect(marker(w.data)).toBe(false);
  } finally {
    chmodSync(w.claude, 0o755);
  }
  chmodSync(w.data, 0o500);
  try {
    const r = removeHookEntry(w.home, w.data);
    expect(r.status).toBe("retry");
    expect(readFileSync(w.settings, "utf8")).toBe(text);
  } finally {
    chmodSync(w.data, 0o755);
  }
  expect(removeHookEntry(w.home, w.data).status).toBe("removed");
});

test("17: doctor reports the entry and the files and changes nothing; --fix removes only the entry past the marker", async () => {
  const w = world();
  const { rt } = await fakeRuntime({});
  writeFileSync(w.settings, JSON.stringify({ hooks: { PreToolUse: [w.plugin()] } }));
  writeFileSync(join(w.claude, "hooks", "protect-plugin.sh"), "x");
  mkdirSync(join(w.home, ".bb", "protect-plugin-who"), { recursive: true });
  const before = tree(w.home);
  const text = doctorText(await doctorFacts(rt, "/nonexistent", w.home));
  expect(text).toContain("settings entry found");
  expect(text).toContain("left in place: ~/.claude/hooks/protect-plugin.sh (file)");
  expect(text).toContain('To remove: rm "~/.claude/hooks/protect-plugin.sh"');
  expect(text).toContain("left in place: ~/.bb/protect-plugin-who (dir)");
  expect(text).toContain('rm -r "~/.bb/protect-plugin-who"');
  expect(tree(w.home)).toEqual(before);
  writeFileSync(join(rt.store.root, MARKER), "{}");
  const done = await doctorFix(rt, w.home);
  expect(done.some((l) => l.startsWith("removed the old protect hook entry"))).toBe(true);
  const after = tree(w.home);
  expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
  expect(JSON.parse(readFileSync(w.settings, "utf8"))).toEqual({ hooks: { PreToolUse: [] } });
  expect(doctorText(await doctorFacts(rt, "/nonexistent", w.home))).toContain("no settings entry");
  rt.dispose();
});
