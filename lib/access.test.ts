// AGT-331 (D-027): the per-agent access file, add-only merge, guards, bookkeeping.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AccessBook,
  accessFilePath,
  accessHooks,
  copyAccessFile,
  DEFAULT_ACCESS,
  entryId,
  mergeAccess,
  normaliseEntry,
  readAccessFile,
  rejectEntry,
  removeAccess,
  syncDefaults,
} from "./access.ts";

const folder = () => mkdtempSync(join(tmpdir(), "agt331-"));
const book = (): AccessBook => ({ offeredDefaults: [], grants: [], snapshot: null });
const host = (value: string) => ({ kind: "host" as const, value });
afterEach(() => {
  accessHooks.beforeRename = null;
});

test("3: a new agent's file gets the four defaults; the book lists them as offered", () => {
  const f = accessFilePath(folder());
  const b = book();
  expect(syncDefaults(f, b).status).toBe("created");
  const st = readAccessFile(f);
  expect(st.status).toBe("ok");
  expect(JSON.parse(readFileSync(f, "utf8"))).toEqual({
    sandbox: {
      network: {
        allowedDomains: ["pypi.org", "files.pythonhosted.org", "registry.npmjs.org", "github.com"],
      },
    },
  });
  expect(b.offeredDefaults).toEqual(DEFAULT_ACCESS.map(entryId));
  expect(b.grants.map((g) => g.source)).toEqual(["default", "default", "default", "default"]);
  expect(b.snapshot).toBe(readFileSync(f, "utf8"));
});

test("4: the same merge twice and a hundred plugin starts: same bytes, same mtime", () => {
  const f = accessFilePath(folder());
  mergeAccess(f, [host("api.example.com")]);
  const text = readFileSync(f, "utf8");
  const t = statSync(f).mtimeMs;
  expect(mergeAccess(f, [host("api.example.com")]).status).toBe("unchanged");
  const b = book();
  syncDefaults(f, b);
  const t2 = statSync(f).mtimeMs;
  const text2 = readFileSync(f, "utf8");
  for (let i = 0; i < 100; i++) syncDefaults(f, b);
  expect(statSync(f).mtimeMs).toBe(t2);
  expect(readFileSync(f, "utf8")).toBe(text2);
  expect(text2.startsWith(text.slice(0, 20))).toBe(true);
  void t;
});

test("5: the user's own keys and entries survive a grant, a remove of another entry and a new default", () => {
  const dir = folder();
  const f = accessFilePath(dir);
  mkdirSync(join(dir, ".claude"));
  writeFileSync(
    f,
    JSON.stringify({
      model: "opus",
      sandbox: { network: { allowedDomains: ["mine.example.org"], allowLocalBinding: true } },
      permissions: { allow: ["Read(*)"], deny: ["Bash(rm:*)"] },
    }),
  );
  mergeAccess(f, [host("api.example.com"), host("cdn.example.com")]);
  removeAccess(f, [host("cdn.example.com")]);
  const b = book();
  syncDefaults(f, b);
  const j = JSON.parse(readFileSync(f, "utf8"));
  expect(j.model).toBe("opus");
  expect(j.permissions).toEqual({ allow: ["Read(*)"], deny: ["Bash(rm:*)"] });
  expect(j.sandbox.network.allowLocalBinding).toBe(true);
  expect(j.sandbox.network.allowedDomains).toEqual([
    "mine.example.org",
    "api.example.com",
    "pypi.org",
    "files.pythonhosted.org",
    "registry.npmjs.org",
    "github.com",
  ]);
  // Pre-existing entries are logged, not changed.
  expect(b.grants.filter((g) => g.source === "pre-existing").map((g) => g.entry)).toEqual([
    "host:mine.example.org",
    "host:api.example.com",
    "allow:Read(*)",
  ]);
});

test("6: a default the user deleted is not added again on the next plugin start", () => {
  const f = accessFilePath(folder());
  const b = book();
  syncDefaults(f, b);
  removeAccess(f, [host("github.com")]);
  syncDefaults(f, b);
  expect(readAccessFile(f)).toMatchObject({ status: "ok" });
  const st = readAccessFile(f);
  if (st.status !== "ok") throw new Error("bad");
  expect(st.entries.map((e) => e.value)).not.toContain("github.com");
});

test("7: bad JSON or a non-list owned key is left byte-equal and reported", () => {
  for (const text of [
    "{ not json",
    '{"sandbox":{"network":{"allowedDomains":"x.example.com"}}}',
    "[]",
  ]) {
    const dir = folder();
    mkdirSync(join(dir, ".claude"));
    const f = accessFilePath(dir);
    writeFileSync(f, text);
    const b = book();
    const r = syncDefaults(f, b);
    expect(r.status).toBe("invalid");
    expect(readFileSync(f, "utf8")).toBe(text);
    expect(b.offeredDefaults).toEqual([]);
    expect(mergeAccess(f, [host("api.example.com")]).status).toBe("invalid");
    expect(readFileSync(f, "utf8")).toBe(text);
  }
});

test("8: a file edited between read and rename loses no entry", () => {
  const f = accessFilePath(folder());
  mergeAccess(f, [host("a.example.com")]);
  let once = true;
  accessHooks.beforeRename = (path) => {
    if (!once) return;
    once = false;
    const j = JSON.parse(readFileSync(path, "utf8"));
    j.sandbox.network.allowedDomains.push("user.example.com");
    j.theme = "dark";
    writeFileSync(path, JSON.stringify(j, null, 2));
  };
  mergeAccess(f, [host("b.example.com")]);
  const j = JSON.parse(readFileSync(f, "utf8"));
  expect(j.sandbox.network.allowedDomains).toEqual([
    "a.example.com",
    "user.example.com",
    "b.example.com",
  ]);
  expect(j.theme).toBe("dark");
});

test("11: wide or dangerous entries are rejected", () => {
  const home = "/home/user";
  const bad = [
    host("*"),
    host("*.com"),
    host("ex*ample.com"),
    { kind: "dir" as const, value: "/" },
    { kind: "dir" as const, value: "~" },
    { kind: "dir" as const, value: "~/.ssh" },
    { kind: "dir" as const, value: "~/.claude" },
    { kind: "dir" as const, value: "~/.codex/x" },
    { kind: "dir" as const, value: "~/work/.claude/hooks" },
    { kind: "allow" as const, value: "Bash(*)" },
    { kind: "allow" as const, value: "Bash(gh:*)" },
    { kind: "allow" as const, value: "mcp__gmail" },
    { kind: "mach" as const, value: "*" },
  ];
  for (const e of bad) expect(rejectEntry(normaliseEntry(e, home), home)).not.toBeNull();
  const good = [
    host("api.example.com"),
    host("*.example.com"),
    { kind: "dir" as const, value: "~/Documents/Vault" },
    { kind: "allow" as const, value: "mcp__notes__search_notes" },
    // AGT-331 v3.2: a name proves nothing; only the user's CLI writes allow rules.
    { kind: "allow" as const, value: "mcp__gmail__send_message" },
    { kind: "mach" as const, value: "com.apple.trustd.agent" },
  ];
  for (const e of good) expect(rejectEntry(normaliseEntry(e, home), home)).toBeNull();
});

test("15: a pre-written file keeps every entry; only missing defaults are added", () => {
  const dir = folder();
  mkdirSync(join(dir, ".claude"));
  const f = accessFilePath(dir);
  const pre = {
    sandbox: {
      network: { allowedDomains: ["api.example.com", "github.com"] },
      filesystem: { allowWrite: ["/tmp/example"] },
    },
  };
  writeFileSync(f, JSON.stringify(pre, null, 2));
  const b = book();
  syncDefaults(f, b);
  const j = JSON.parse(readFileSync(f, "utf8"));
  expect(j.sandbox.filesystem.allowWrite).toEqual(["/tmp/example"]);
  expect(j.sandbox.network.allowedDomains).toEqual([
    "api.example.com",
    "github.com",
    "pypi.org",
    "files.pythonhosted.org",
    "registry.npmjs.org",
  ]);
});

test("19 (part): a byte-equal copy into a new folder; never over an existing file", () => {
  const a = folder();
  const f = accessFilePath(a);
  mergeAccess(f, [host("api.example.com")]);
  const b = folder();
  expect(copyAccessFile(f, b)).toBe(true);
  expect(readFileSync(accessFilePath(b), "utf8")).toBe(readFileSync(f, "utf8"));
  expect(copyAccessFile(f, b)).toBe(false);
});
