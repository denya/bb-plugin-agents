// AGT-324 (D-023): the plugin installs nothing into ~/.claude; on load it takes the
// old protect hook's leftovers out once and leaves everything else byte-equal.
import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hookLeftovers, removeHookLeftovers } from "./hookCleanup.ts";

const home = () => mkdtempSync(join(tmpdir(), "agt324-"));
const GUARDED =
  '[ ! -x "/h/.claude/hooks/protect-plugin.sh" ] || exec "/h/.claude/hooks/protect-plugin.sh"';

test("AGT-324: a 0.5.16-shaped ~/.claude loses the hook entry and files; other hooks and keys stay", () => {
  const h = home();
  const claude = join(h, ".claude");
  mkdirSync(join(claude, "hooks"), { recursive: true });
  mkdirSync(join(h, ".bb", "protect-plugin-who"), { recursive: true });
  writeFileSync(join(h, ".bb", "protect-plugin-who", "thr_x.json"), "{}");
  const other = { type: "command", command: "/h/.claude/hooks/mine.sh" };
  const settings = {
    model: "opus",
    env: { A: "1" },
    hooks: {
      PreToolUse: [
        { matcher: "*", hooks: [{ type: "command", command: GUARDED }] },
        { matcher: "Bash", hooks: [other] },
      ],
      Stop: [{ hooks: [{ type: "command", command: "say done" }] }],
    },
  };
  writeFileSync(join(claude, "settings.json"), JSON.stringify(settings, null, 2));
  writeFileSync(join(claude, "settings.json.bak-protect-plugin"), "{}");
  for (const f of ["protect-plugin.sh", "protect-plugin.ts", "protect-plugin.conf", "mine.sh"])
    writeFileSync(join(claude, "hooks", f), "x");

  const found = hookLeftovers(h);
  expect(found.entry).toBe(true);
  expect(found.files).toHaveLength(5);
  removeHookLeftovers(h);

  const after = JSON.parse(readFileSync(join(claude, "settings.json"), "utf8"));
  expect(after).toEqual({
    model: "opus",
    env: { A: "1" },
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [other] }],
      Stop: settings.hooks.Stop,
    },
  });
  expect(readdirSync(join(claude, "hooks"))).toEqual(["mine.sh"]);
  expect(existsSync(join(claude, "settings.json.bak-protect-plugin"))).toBe(false);
  expect(existsSync(join(h, ".bb", "protect-plugin-who"))).toBe(false);
  expect(hookLeftovers(h)).toEqual({ entry: false, files: [], unreadable: false });
  // A second load finds nothing and writes nothing.
  const t = statSync(join(claude, "settings.json")).mtimeMs;
  removeHookLeftovers(h);
  expect(statSync(join(claude, "settings.json")).mtimeMs).toBe(t);
});

test("AGT-324: a clean ~/.claude is not written: same bytes, same mtime, no file created", () => {
  const h = home();
  const claude = join(h, ".claude");
  mkdirSync(claude);
  const text = '{\n  "hooks": { "PreToolUse": [{ "hooks": [{ "command": "other.sh" }] }] }\n}';
  writeFileSync(join(claude, "settings.json"), text);
  const t = statSync(join(claude, "settings.json")).mtimeMs;
  expect(removeHookLeftovers(h)).toEqual({ entry: false, files: [], unreadable: false });
  expect(readFileSync(join(claude, "settings.json"), "utf8")).toBe(text);
  expect(statSync(join(claude, "settings.json")).mtimeMs).toBe(t);
  expect(readdirSync(claude)).toEqual(["settings.json"]);
  // No ~/.claude at all: nothing is created.
  const bare = home();
  removeHookLeftovers(bare);
  expect(readdirSync(bare)).toEqual([]);
});

test("AGT-324: a settings.json that is not JSON is left untouched and reported", () => {
  const h = home();
  const claude = join(h, ".claude");
  mkdirSync(join(claude, "hooks"), { recursive: true });
  const text = `{ "hooks": { // ${GUARDED}`;
  writeFileSync(join(claude, "settings.json"), text);
  writeFileSync(join(claude, "hooks", "protect-plugin.sh"), "x");
  const r = removeHookLeftovers(h);
  expect(r.unreadable).toBe(true);
  expect(r.entry).toBe(false);
  expect(readFileSync(join(claude, "settings.json"), "utf8")).toBe(text);
  // The hook's own file goes: without an entry nothing runs it.
  expect(existsSync(join(claude, "hooks", "protect-plugin.sh"))).toBe(false);
});
