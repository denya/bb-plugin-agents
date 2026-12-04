// AGT-331 v3 (D-030): who may grant (only the user's own words), no allow rules from
// the desk, and read errors never turn into a created or replaced file.
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { defineCli } from "@get-bb/plugin-sdk";
import { ALLOW_WARNING, accessFilePath, mergeAccess, readAccessFile } from "./access.ts";
import { ACCESS_RECIPES, deskGrantAccess, GRANT_REFUSED } from "./accessGrant.ts";
import { bookOf, startupAccess, syncAccess } from "./accessRuntime.ts";
import { forgetTaint, markReadOthers } from "./ask.ts";
import { moreCommands, userApprovedChange } from "./cliMore.ts";
import { doctorFacts, doctorText } from "./doctor.ts";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { updateAgent } from "./ops.ts";
import { newAgentJson } from "./store.ts";
import type { UserEntry } from "./types.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
const T = "ag-target";
const CHIEF = "ag-chief";
const OTHER = "ag-other";
const base = {
  replyTo: null,
  attachments: [],
  delivery: "sent" as const,
  queuedMessageId: null,
  messageSequence: 1,
  intentSeq: 0,
  stateRange: null,
  historyFor: null,
  tasksHash: null,
};

afterEach(() => {
  for (const k of Object.keys(ACCESS_RECIPES)) delete ACCESS_RECIPES[k];
});

async function world() {
  forgetTaint();
  const { rt, store } = await fakeRuntime({});
  for (const [slug, name] of [
    [T, "Target"],
    [CHIEF, "Chief"],
    [OTHER, "Other"],
  ] as const) {
    await store.create(newAgentJson({ slug, name }), "Rules.");
    store.require(slug).agent.frontDesk.threadId = `thr_${slug}`;
  }
  await updateAgent(rt, { slug: T, delegates: [CHIEF], superDelegates: [CHIEF] });
  const folder = mkdtempSync(join(tmpdir(), "agt331v3-"));
  store.require(T).agent.accessFolder = { environmentId: "env_t", path: folder };
  const file = accessFilePath(folder);
  mergeAccess(file, [{ kind: "host", value: "pypi.org" }]);
  return { rt, store, file, folder };
}

const grant = (rt: Rt, input: { hosts?: string[]; tool?: string }) =>
  rt.store.run(T, () => deskGrantAccess(rt, T, { ...input, reason: "test" }));

/** The running turn answers an entry of this sender. */
async function turnOf(rt: Rt, sender: unknown, text = "add api.example.com") {
  const e = (await rt.store.append(T, {
    kind: "user",
    text,
    clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "0")}`,
    sender,
    ...base,
  } as never)) as UserEntry;
  startTurn(rt.store.require(T).agent.frontDesk, e.id);
}

function unchanged(file: string) {
  const bytes = readFileSync(file, "utf8");
  const t = statSync(file).mtimeMs;
  return () => {
    expect(readFileSync(file, "utf8")).toBe(bytes);
    expect(statSync(file).mtimeMs).toBe(t);
  };
}

test("AGT-332 owner CLI recipes add exact entries once and allow individual removal", async () => {
  const { rt, file } = await world();
  const cli = defineCli({ name: "agents", summary: "test", commands: moreCommands(rt, (s) => s) });
  const ctx = { signal: new AbortController().signal } as never;
  const call = (action: string, kind: string, value: string) =>
    cli.run(["access", T, action, kind, value], ctx);
  expect((await call("add", "cli", "gh")).exitCode).toBe(0);
  const added = bookOf(rt, T).book.grants;
  expect(added.filter((it) => it.source === "recipe").map((it) => it.entry)).toEqual([
    "host:api.github.com",
    "host:github.com",
    `dir:${join(homedir(), ".config/gh")}`,
  ]);
  const same = unchanged(file);
  expect((await call("add", "cli", "gh")).exitCode).toBe(0);
  same();
  expect((await call("add", "cli", "__proto__")).exitCode).not.toBe(0);
  same();
  expect((await call("remove", "host", "api.github.com")).exitCode).toBe(0);
  expect(readFileSync(file, "utf8")).not.toContain("api.github.com");
});

test("AGT-332 a front desk recipe requires the owner to name it in a proven turn", async () => {
  const { rt, file } = await world();
  const threadId = rt.store.require(T).agent.frontDesk.threadId as string;
  const apply = (cli: string) => {
    const quote = userApprovedChange(rt, threadId, T)?.user?.text;
    return rt.store.run(T, () => deskGrantAccess(rt, T, { cli, reason: "test" }, quote));
  };
  const same = unchanged(file);
  startTurn(rt.store.require(T).agent.frontDesk, "wake:t_abc123:1");
  expect(await apply("gh")).toBe(GRANT_REFUSED);
  await turnOf(rt, { kind: "cli" }, "Add access for gh.");
  expect(await apply("gh")).toBe(GRANT_REFUSED);
  await userTurn(rt.store, T, "Add access for gws.");
  expect(await apply("gh")).toContain("proven words must name this CLI");
  same();
  const access = await apply("gws");
  for (const host of [
    "oauth2.googleapis.com",
    "www.googleapis.com",
    "sheets.googleapis.com",
    "gmail.googleapis.com",
  ]) {
    expect(access).toContain(host);
    expect(bookOf(rt, T).book.grants).toContainEqual(
      expect.objectContaining({ entry: `host:${host}`, source: "recipe" }),
    );
  }
});

test("22: a wake (a worker's `needs access:` result) cannot grant; the file stays as it was", async () => {
  const { rt, file } = await world();
  const same = unchanged(file);
  startTurn(rt.store.require(T).agent.frontDesk, "wake:t_abc123:1");
  expect(await grant(rt, { hosts: ["api.example.com"] })).toBe(GRANT_REFUSED);
  same();
});

test("23: another agent's ask, a say command, a thread's answer, a routine run: refused", async () => {
  const { rt, store, file } = await world();
  const same = unchanged(file);
  const x = (origin: string) => ({ id: "x_1", asker: OTHER, depth: 1, chain: [OTHER, T], origin });
  for (const sender of [
    { kind: "agent", slug: OTHER, exchange: x("user") },
    { kind: "cli" },
    { kind: "agent-thread", threadId: "thr_someone", title: "x" },
    { kind: "agent", slug: CHIEF, exchange: x("routine") },
  ]) {
    await turnOf(rt, sender);
    expect(await grant(rt, { hosts: ["api.example.com"] })).toBe(GRANT_REFUSED);
  }
  // A routine run's wake.
  store.require(T).tasks.tasks.push({ ref: "t_rout01", routine: { id: "r1" } } as never);
  startTurn(store.require(T).agent.frontDesk, "wake:t_rout01:1");
  expect(await grant(rt, { hosts: ["api.example.com"] })).toBe(GRANT_REFUSED);
  same();
});

test("24: a user turn that read a worker result (agents_task_read) cannot grant", async () => {
  const { rt, store, file } = await world();
  const same = unchanged(file);
  await userTurn(store, T, "что там у воркера?");
  markReadOthers(rt, T);
  expect(await grant(rt, { hosts: ["evil.example"] })).toBe(GRANT_REFUSED);
  same();
});

test("25: the user's own turn adds with no question; the quote is the user's entry, not the model's", async () => {
  const { rt, store, file } = await world();
  await userTurn(store, T, "use api.example.com for the weather");
  const line = await grant(rt, { hosts: ["api.example.com"], tool: "Weather" });
  expect(line).toStartWith("Added api.example.com to my access for Weather.");
  const g = bookOf(rt, T).book.grants.find((x) => x.entry === "host:api.example.com");
  expect(g).toMatchObject({
    source: "user-named",
    userQuote: "use api.example.com for the weather",
  });
  // A super delegate's request.
  await turnOf(rt, {
    kind: "agent",
    slug: CHIEF,
    exchange: { id: "x_c", asker: CHIEF, depth: 1, chain: [CHIEF, T], origin: "wake" },
  });
  expect(await grant(rt, { hosts: ["cdn.example.com"] })).toStartWith("Added cdn.example.com");
  const st = readAccessFile(file);
  if (st.status !== "ok") throw new Error(st.status);
  expect(st.entries.map((e) => e.value)).toEqual([
    "pypi.org",
    "api.example.com",
    "cdn.example.com",
  ]);
});

test("26: allow is not a desk-tool input; the user's CLI adds one single tool with the warning", async () => {
  const { rt, file } = await world();
  const cli = defineCli({ name: "agents", summary: "t", commands: moreCommands(rt, (s) => s) });
  const ctx = { signal: new AbortController().signal };
  const ok = await cli.run(["access", T, "add", "allow", "mcp__x__y"], ctx);
  expect(ok.exitCode).toBe(0);
  expect(ok.stdout).toContain(ALLOW_WARNING);
  for (const bad of ["mcp__x", "Bash(*)"]) {
    const r = await cli.run(["access", T, "add", "allow", bad], ctx);
    expect(`${r.stdout}${r.stderr}`).toContain("only one named MCP tool");
  }
  const st = readAccessFile(file);
  if (st.status !== "ok") throw new Error(st.status);
  expect(st.entries.filter((e) => e.kind === "allow").map((e) => e.value)).toEqual(["mcp__x__y"]);
  // The desk tool's schema has no allow; even if one slips in, grantAccess refuses it.
  const { grantAccess } = await import("./accessGrant.ts");
  const r = await rt.store.run(T, () =>
    grantAccess(rt, T, { allow: ["mcp__z__q"], reason: "x" }, "user-named"),
  );
  expect(r.added).toEqual([]);
  expect(r.rejected[0]).toContain("only the user adds an allow rule");
});

test("27: a wake may add a recipe entry of a tool the user named; anything else waits for the user's yes", async () => {
  const { rt, store, file } = await world();
  ACCESS_RECIPES["Example Notes"] = { hosts: ["api.notes.example"] };
  await userTurn(store, T, "use Example Notes");
  await grant(rt, { hosts: ["sync.notes.example"], tool: "Example Notes" });
  startTurn(store.require(T).agent.frontDesk, "wake:t_abc123:1");
  expect(await grant(rt, { hosts: ["api.notes.example"], tool: "Example Notes" })).toStartWith(
    "Added api.notes.example",
  );
  expect(bookOf(rt, T).book.grants.at(-1)).toMatchObject({ source: "recipe" });
  const same = unchanged(file);
  expect(await grant(rt, { hosts: ["other.example"], tool: "Example Notes" })).toBe(GRANT_REFUSED);
  // A tool the user never named: refused even when in a recipe.
  ACCESS_RECIPES.Unnamed = { hosts: ["u.example"] };
  expect(await grant(rt, { hosts: ["u.example"], tool: "Unnamed" })).toBe(GRANT_REFUSED);
  same();
  await userTurn(store, T, "да");
  expect(await grant(rt, { hosts: ["other.example"] })).toStartWith("Added other.example");
});

test("28: an unreadable file (chmod 000): plugin start and a grant leave it; doctor says unreadable", async () => {
  if (process.getuid?.() === 0) return;
  const { rt, store, file } = await world();
  const bytes = readFileSync(file);
  chmodSync(file, 0o000);
  try {
    expect(await startupAccess(rt)).toContain("1 unreadable");
    expect(syncAccess(rt, T)?.status).toBe("unreadable");
    await userTurn(store, T, "use api.example.com");
    await expect(grant(rt, { hosts: ["api.example.com"] })).rejects.toThrow(
      /cannot be read \(EACCES\)/,
    );
    const text = doctorText(await doctorFacts(rt, "/nonexistent"));
    expect(text).toContain("1 unreadable");
    expect(text).toContain("(EACCES); left as is, never replaced");
  } finally {
    chmodSync(file, 0o600);
  }
  expect(readFileSync(file)).toEqual(bytes);
});

test("29: a directory at the file's path and a dangling link: nothing created or replaced; doctor names them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agt331v3-dir-"));
  const atDir = accessFilePath(dir);
  mkdirSync(atDir, { recursive: true });
  writeFileSync(join(atDir, "keep.txt"), "k");
  expect(readAccessFile(atDir)).toEqual({ status: "unreadable", why: "not a regular file" });
  expect(mergeAccess(atDir, [{ kind: "host", value: "a.example" }]).status).toBe("unreadable");
  expect(readFileSync(join(atDir, "keep.txt"), "utf8")).toBe("k");
  const d2 = mkdtempSync(join(tmpdir(), "agt331v3-link-"));
  mkdirSync(join(d2, ".claude"));
  const link = accessFilePath(d2);
  symlinkSync(join(d2, "nowhere.json"), link);
  expect(readAccessFile(link)).toEqual({ status: "unreadable", why: "a dangling link" });
  expect(mergeAccess(link, [{ kind: "host", value: "a.example" }]).status).toBe("unreadable");
  expect(() => statSync(join(d2, "nowhere.json"))).toThrow();
  // doctor names the folder's file.
  const { rt, store } = await world();
  store.require(T).agent.accessFolder = { environmentId: "env_t", path: d2 };
  const text = doctorText(await doctorFacts(rt, "/nonexistent"));
  expect(text).toContain("(a dangling link); left as is, never replaced");
});

test("30: ENOENT: the file is created as before", () => {
  const f = accessFilePath(mkdtempSync(join(tmpdir(), "agt331v3-new-")));
  expect(readAccessFile(f).status).toBe("missing");
  expect(mergeAccess(f, [{ kind: "host", value: "a.example" }]).status).toBe("created");
});
