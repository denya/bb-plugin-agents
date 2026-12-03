// AGT-331 (D-027): the agent's folder stays its own; grants; the CLI's refusals.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineCli } from "@get-bb/plugin-sdk";
import { accessFilePath, mergeAccess, readAccessFile } from "./access.ts";
import { grantAccess } from "./accessGrant.ts";
import { accessEnvironment, bookOf, settleAccessFolder, startupAccess } from "./accessRuntime.ts";
import { moreCommands } from "./cliMore.ts";
import { fakeRuntime, startTurn, waitFor } from "./fakes.ts";
import { startTask } from "./tasks.ts";

type Env = { path: string; status: string; lifecycle: { phase: string } };

async function world() {
  const envs = new Map<string, Env>();
  const threadEnv = new Map<string, string>();
  const spawned: Array<Record<string, unknown>> = [];
  const folder = (id: string) => {
    const path = mkdtempSync(join(tmpdir(), `agt331-${id}-`));
    envs.set(id, { path, status: "ready", lifecycle: { phase: "active" } });
    return path;
  };
  const { rt } = await fakeRuntime(
    {
      spawn: async (a: Record<string, unknown>) => {
        spawned.push(a);
        const id = `thr_w${spawned.length}`;
        const env = a.environment as { type: string; environmentId?: string };
        if (env.type === "reuse" && env.environmentId) threadEnv.set(id, env.environmentId);
        else {
          const e = `env_new${spawned.length}`;
          folder(e);
          threadEnv.set(id, e);
        }
        return { id };
      },
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        environmentId: threadEnv.get(threadId) ?? null,
        projectId: "proj_personal",
        status: "active",
      }),
      update: async () => ({}),
      archive: async () => ({}),
    },
    {
      environments: {
        get: async ({ environmentId }: { environmentId: string }) => {
          const e = envs.get(environmentId);
          if (!e) throw new Error("gone");
          return e;
        },
      },
      providers: {
        list: async () => [],
        models: async () => ({
          models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
          modelLoadError: null,
        }),
      },
    },
  );
  rt.settings = { ...rt.settings, maxWorkers: 2 };
  return { rt, envs, threadEnv, spawned, folder };
}

test("startup: the desk's folder becomes the agent's; its file gets the defaults once", async () => {
  const w = await world();
  w.folder("env_desk");
  w.threadEnv.set("thr_fd", "env_desk");
  const line = await startupAccess(w.rt);
  expect(line).toContain("1 created");
  const a = w.rt.store.require("s").agent;
  expect(a.accessFolder?.environmentId).toBe("env_desk");
  const f = accessFilePath(a.accessFolder?.path as string);
  const t = statSync(f).mtimeMs;
  expect(await startupAccess(w.rt)).toContain("1 unchanged");
  expect(statSync(f).mtimeMs).toBe(t);
});

test("19: a desk-less run reuses the agent's folder; nothing is written at launch", async () => {
  const w = await world();
  const path = w.folder("env_agent");
  const rec = w.rt.store.require("s");
  rec.agent.accessFolder = { environmentId: "env_agent", path };
  mergeAccess(accessFilePath(path), [{ kind: "host", value: "api.example.com" }]);
  const f = accessFilePath(path);
  const before = readFileSync(f, "utf8");
  const t = statSync(f).mtimeMs;
  rec.agent.frontDesk.threadId = null;
  startTurn(rec.agent.frontDesk, null);
  const e = await w.rt.store.append("s", {
    kind: "user",
    text: "go",
    clientKey: "ck_aaaaaaaaaaaaaaaa",
    sender: { kind: "user" },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 1,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  });
  startTurn(rec.agent.frontDesk, e?.id ?? null);
  await startTask(w.rt, "s", {
    title: "Read the site",
    brief: "Read it.",
    kind: "text",
    where: { mode: "scratch" },
  });
  await waitFor(() => w.spawned.length === 1);
  expect(w.spawned[0]?.environment).toEqual({ type: "reuse", environmentId: "env_agent" });
  expect(readFileSync(f, "utf8")).toBe(before);
  expect(statSync(f).mtimeMs).toBe(t);
});

test("19: the folder's environment is gone → the new folder gets a byte-equal copy, never defaults", async () => {
  const w = await world();
  const old = w.folder("env_old");
  const rec = w.rt.store.require("s");
  rec.agent.accessFolder = { environmentId: "env_old", path: old };
  mergeAccess(accessFilePath(old), [{ kind: "host", value: "api.example.com" }]);
  const { file, book } = bookOf(w.rt, "s");
  book.offeredDefaults = [
    "host:pypi.org",
    "host:files.pythonhosted.org",
    "host:registry.npmjs.org",
    "host:github.com",
  ];
  (await import("./access.ts")).writeBook(file, book);
  const bytes = readFileSync(accessFilePath(old), "utf8");
  // BB dropped the environment (the folder is still on disk).
  w.envs.delete("env_old");
  expect(await accessEnvironment(w.rt, "s")).toBeNull();
  const fresh = w.folder("env_fresh");
  w.threadEnv.set("thr_new", "env_fresh");
  await settleAccessFolder(w.rt, "s", "thr_new");
  expect(rec.agent.accessFolder).toEqual({ environmentId: "env_fresh", path: fresh });
  expect(readFileSync(accessFilePath(fresh), "utf8")).toBe(bytes);
});

test("grant: entries added once, notes line, one reply line; wide entries refused; codex degrades", async () => {
  const w = await world();
  const path = w.folder("env_g");
  const rec = w.rt.store.require("s");
  rec.agent.accessFolder = { environmentId: "env_g", path };
  const r = await grantAccess(
    w.rt,
    "s",
    {
      hosts: ["api.example.com", "*.com"],
      dirs: ["~/.ssh"],
      allow: ["mcp__notes__search_notes", "mcp__mail__send_message"],
      tool: "Example Notes",
      reason: "the user asked",
      userQuote: "use Example Notes",
    },
    "user-named",
  );
  expect(r.added.map((e) => e.value)).toEqual(["api.example.com", "mcp__notes__search_notes"]);
  expect(r.rejected).toHaveLength(3);
  expect(r.line).toContain(
    "Added api.example.com, allow mcp__notes__search_notes to my access for Example Notes.",
  );
  const st = readAccessFile(accessFilePath(path));
  if (st.status !== "ok") throw new Error("bad file");
  expect(st.json).toEqual({
    sandbox: { network: { allowedDomains: ["api.example.com"] } },
    permissions: { allow: ["mcp__notes__search_notes"] },
  });
  await waitFor(() => rec.notes.notes.some((n) => n.text.startsWith("Access: ")));
  expect(bookOf(w.rt, "s").book.grants.map((g) => [g.entry, g.source])).toEqual([
    ["host:api.example.com", "user-named"],
    ["allow:mcp__notes__search_notes", "user-named"],
  ]);
  const again = await grantAccess(
    w.rt,
    "s",
    { hosts: ["api.example.com"], reason: "x" },
    "user-named",
  );
  expect(again.added).toEqual([]);
  expect(again.line).toContain("Already there");
  // 14: a Codex worker model: recorded, and the user is told where to open it.
  rec.agent.workerModel = { provider: "codex", model: "x", reasoning: "medium" };
  const cx = await grantAccess(
    w.rt,
    "s",
    { hosts: ["cdn.example.com"], reason: "x" },
    "user-named",
  );
  expect(cx.line).toContain("codex does not read this agent's access file");
});

test("10: `bb agents access add` from a desk, worker or routine thread is refused; list still runs", async () => {
  const w = await world();
  const path = w.folder("env_c");
  w.rt.store.require("s").agent.accessFolder = { environmentId: "env_c", path };
  const needAgent = (slug: string) => slug;
  const cli = defineCli({ name: "agents", summary: "t", commands: moreCommands(w.rt, needAgent) });
  const ctx = { signal: new AbortController().signal };
  const add = ["access", "s", "add", "host", "api.example.com", "--json"];
  const fromDesk = await cli.run(add, { ...ctx, threadId: "thr_fd" });
  expect(fromDesk.exitCode).not.toBe(0);
  expect(readAccessFile(accessFilePath(path)).status).toBe("missing");
  const list = await cli.run(["access", "s", "--json"], { ...ctx, threadId: "thr_fd" });
  expect(list.exitCode).toBe(0);
  // The user's own terminal (no thread): added.
  const own = await cli.run(add, ctx);
  expect(own.exitCode).toBe(0);
  expect(readAccessFile(accessFilePath(path))).toMatchObject({ status: "ok" });
});
