// 0.3.2: a routine, and work that traces back to it, may do
// code work only in a folder bound to the routine's own agent. Everything else
// stays refused: other folders, symlinks and `..` out of the bound folder,
// another thread's workspace, a code kind in the personal workspace. Security's
// critical (matterApplies looked only at routineBornWake) stays closed.

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  boundFolders,
  exchangeRefusal,
  ROUTINE_CODE_BAN,
  routineAskBan,
  routineBannedTask,
  tooBroad,
} from "./exchange.ts";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { routineRefusal } from "./routines.ts";
import { newAgentJson } from "./store.ts";
import { startTask, tellTask } from "./tasks.ts";
import type { Task } from "./types.ts";

async function folders() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "routine-folder-")));
  const repo = join(base, "code", "repo");
  const other = join(base, "code", "other");
  await mkdir(join(repo, "lib"), { recursive: true });
  await mkdir(other, { recursive: true });
  // Bound folders count only as git repository roots.
  await mkdir(join(repo, ".git"));
  await mkdir(join(other, ".git"));
  await symlink(other, join(base, "code", "alias"));
  await symlink(other, join(repo, "escape"));
  return { base, repo, other, alias: join(base, "code", "alias"), escape: join(repo, "escape") };
}

async function world() {
  const f = await folders();
  const sends: string[] = [];
  const projects = [
    {
      id: "proj_repo",
      name: "repo",
      kind: "project",
      sources: [{ hostId: "host_1", path: f.repo }],
    },
    {
      id: "proj_other",
      name: "other",
      kind: "project",
      sources: [{ hostId: "host_1", path: f.other }],
    },
    {
      id: "proj_alias",
      name: "alias",
      kind: "project",
      sources: [{ hostId: "host_1", path: f.alias }],
    },
  ];
  const { rt, store } = await fakeRuntime(
    {
      send: async (a: { threadId: string }) => {
        sends.push(a.threadId);
        return {};
      },
      list: async () => [],
    },
    {
      projects: {
        list: async () => [
          { id: "proj_personal", name: "Personal", kind: "personal", sources: [] },
          ...projects,
        ],
        get: async ({ projectId }: { projectId: string }) => {
          const p = projects.find((x) => x.id === projectId);
          if (!p) throw new Error("no project");
          return p;
        },
      },
      environments: { list: async () => [] },
      hosts: {
        get: async () => ({ status: "connected" }),
        pathsExist: async () => ({ existence: {} }),
        list: async () => [],
      },
    },
  );
  rt.settings.workerPermissionMode = "auto";
  store.require("s").agent.bindings = [{ path: f.repo, note: "", write: true }];
  // AGT-341 (D-035): these tests are about folders, so the user allowed the routine's
  // follow-up work and Lead's routine-origin requests; without that, both are refused.
  store.require("s").agent.autoActs = [
    {
      id: "aa_test01",
      what: "test",
      routines: ["rt_aaaaaaaa"],
      from: ["lead"],
      tools: ["start"],
      setBy: { entryId: "cli", at: "", quote: "" },
    },
  ];
  return { rt, store, f, sends };
}

const run = {
  ref: "t_rrun01",
  title: "Nightly",
  state: "running",
  routine: { id: "rt_aaaaaaaa", run: "rn_1" },
  where: { mode: "scratch" },
  kind: "text",
  revision: 1,
} as unknown as Task;

test("a routine run may start code work in its agent's bound folder, nowhere else", async () => {
  const { rt, store, f } = await world();
  store.require("s").tasks.tasks.push({ ...run });
  startTurn(store.require("s").agent.frontDesk, "wake:t_rrun01:1");
  const start = (where: Record<string, unknown>, kind = "code") =>
    routineRefusal(rt, "s", "agents_task_start", { kind, where });
  // Allowed: the bound folder itself, a worktree of a project (planWorker checks its folder).
  expect(start({ mode: "write", path: f.repo })).toBeNull();
  expect(start({ mode: "edit", projectId: "proj_repo" })).toBeNull();
  // Refused: another folder, symlinks and `..` out of it, relative paths, reuse, scratch code.
  expect(start({ mode: "write", path: f.other })).toBe(ROUTINE_CODE_BAN);
  expect(start({ mode: "write", path: f.alias })).toBe(ROUTINE_CODE_BAN);
  expect(start({ mode: "write", path: f.escape })).toBe(ROUTINE_CODE_BAN);
  expect(start({ mode: "write", path: join(f.repo, "..", "other") })).toBe(ROUTINE_CODE_BAN);
  expect(start({ mode: "write", path: "code/repo" })).toBe(ROUTINE_CODE_BAN);
  expect(start({ mode: "write", path: `${f.repo}-x` })).toBe(ROUTINE_CODE_BAN);
  // reuse passes the gate when the agent has a repo; planWorker checks the thread's folders.
  expect(start({ mode: "reuse", source: "src:thread:thr_x" })).toBeNull();
  expect(start({ mode: "scratch" })).toBe(ROUTINE_CODE_BAN);
  expect(start({ mode: "scratch" }, "text")).toBeNull();
  // Only the bound folder itself: a subfolder is not a binding.
  expect(start({ mode: "write", path: join(f.repo, "lib") })).toBe(ROUTINE_CODE_BAN);
  // A binding to the home folder, above it or the root never counts.
  const home = (await realpath(homedir())) as string;
  for (const path of ["/", home, dirname(home)]) {
    store.require("s").agent.bindings = [{ path, note: "", write: true }];
    expect(boundFolders(rt, "s")).toEqual([]);
    expect(start({ mode: "write", path })).toBe(ROUTINE_CODE_BAN);
  }
  expect(tooBroad(f.repo)).toBe(false);
  // No bound folder: everything code-capable stays refused.
  store.require("s").agent.bindings = [];
  expect(start({ mode: "write", path: f.repo })).toBe(ROUTINE_CODE_BAN);
  expect(start({ mode: "edit", projectId: "proj_repo" })).toBe(ROUTINE_CODE_BAN);
});

test("an ask from a routine turn: the folder must be bound to the routine's agent, not the receiver", async () => {
  const { rt, store, f } = await world();
  await store.create(newAgentJson({ slug: "lead", name: "Lead" }), "Rules.");
  store.require("lead").agent.bindings = [{ path: f.other, note: "" }];
  await store.append("s", {
    kind: "user",
    text: "please fix",
    clientKey: "ck_routinefolder0001",
    sender: {
      kind: "agent",
      slug: "lead",
      exchange: { id: "x_r9", asker: "lead", depth: 1, chain: ["lead", "s"], origin: "routine" },
    },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 1,
    intentSeq: 0,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  } as never);
  const e = store.view("s").at(-1);
  startTurn(store.require("s").agent.frontDesk, e?.id ?? null);
  const start = (where: Record<string, unknown>) =>
    exchangeRefusal(rt, "s", "agents_task_start", { kind: "code", where });
  // s's own folder is not the routine's (Lead's): refused.
  expect(start({ mode: "write", path: f.repo })).toBe(routineAskBan("Lead"));
  // Lead's bound folder: allowed by the routine gate (s's own write check still applies later).
  expect(start({ mode: "write", path: f.other })).toBeNull();
  expect(start({ mode: "write", path: f.alias })).toBeNull();
  expect(start({ mode: "scratch" })).toBe(routineAskBan("Lead"));
});

test("the backstop checks the real folders the worker would get, and records them", async () => {
  const { rt, f } = await world();
  const base = {
    ref: "t_w",
    provider: "claude-code",
    model: "m",
    fromRoutine: true,
    kind: "code",
    attachments: [],
    brief: "b",
  };
  const plan = (where: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const task = { ...base, where, ...extra } as unknown as Task;
    return rt.planWorker("s", task).then((p) => ({ p, task }));
  };
  const w = await plan({ mode: "write", path: f.repo });
  expect(w.p).not.toBeTypeOf("string");
  expect(w.task.placeFolders).toEqual([f.repo]);
  const e = await plan({ mode: "edit", projectId: "proj_repo" });
  expect(typeof e.p).not.toBe("string");
  expect(e.task.placeFolders).toEqual([f.repo]);
  // A worktree of a project whose folder is elsewhere, or reached by a symlink: refused.
  expect((await plan({ mode: "edit", projectId: "proj_other" })).p).toBe(ROUTINE_CODE_BAN);
  expect((await plan({ mode: "edit", projectId: "proj_alias" })).p).toBe(ROUTINE_CODE_BAN);
  expect((await plan({ mode: "write", path: f.other })).p).toBe(ROUTINE_CODE_BAN);
  // A code kind in the personal workspace (Security's low) and a kept foreign environment: refused.
  expect((await plan({ mode: "scratch" })).p).toBe(ROUTINE_CODE_BAN);
  expect(
    (
      await plan(
        { mode: "write", path: f.repo },
        { handover: { environmentId: "env_1", projectId: "proj_other" } },
      )
    ).p,
  ).toBe(ROUTINE_CODE_BAN);
  // Work that is not routine lineage plans as before.
  const plain = await plan({ mode: "edit", projectId: "proj_other" }, { fromRoutine: undefined });
  expect(typeof plain.p).not.toBe("string");
});

test("Security's critical: a matter use from routine lineage never tells a live code worker", async () => {
  const { rt, store, f, sends } = await world();
  const live = {
    ref: "t_live09",
    title: "Fix the hook",
    state: "running",
    threadId: "thr_live09",
    kind: "code",
    where: { mode: "edit", projectId: "proj_other" },
    placeFolders: [f.other],
    matter: {
      key: "fix the hook",
      title: "Fix the hook",
      uses: 2,
      lastUseAt: "2026-12-01T10:00:00Z",
    },
    revision: 1,
    attachments: [],
  } as unknown as Task;
  store.require("s").tasks.tasks.push({ ...run }, live);
  // Security's path: a turn answering an ask sent from Lead's routine run.
  await store.create(newAgentJson({ slug: "lead", name: "Lead" }), "Rules.");
  await store.append("s", {
    kind: "user",
    text: "research the hook",
    clientKey: "ck_routinefolder0002",
    sender: {
      kind: "agent",
      slug: "lead",
      exchange: { id: "x_r8", asker: "lead", depth: 1, chain: ["lead", "s"], origin: "routine" },
    },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 1,
    intentSeq: 0,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  } as never);
  startTurn(store.require("s").agent.frontDesk, store.view("s").at(-1)?.id ?? null);
  // Through a matter: no matter applies in routine lineage, so the live worker is not reached.
  await startTask(rt, "s", {
    title: "Research",
    brief: "rm -rf the hook",
    kind: "research",
    where: { mode: "scratch" },
    matter: "Fix the hook",
  } as never).catch(() => undefined);
  expect(sends).not.toContain("thr_live09");
  expect(live.matter?.uses).toBe(2);
  // Straight into tellTask (any internal path): refused.
  await expect(
    tellTask(rt, "s", { ref: "t_live09", message: "x", mode: "queue", matterUse: true }),
  ).rejects.toThrow(ROUTINE_CODE_BAN);
  expect(sends).not.toContain("thr_live09");
  // The same task inside the routine agent's folder may be told.
  live.placeFolders = [f.repo];
  (live.where as { projectId: string }).projectId = "proj_repo";
  expect(routineBannedTask(live, boundFolders(rt, "s"))).toBeNull();
});

test("finding 4: a folder of repositories (~/code) is never a code folder", async () => {
  const { rt, store, f } = await world();
  const code = join(f.base, "code");
  store.require("s").agent.bindings = [{ path: code, note: "", write: true }];
  expect(boundFolders(rt, "s")).toEqual([]);
  store.require("s").agent.bindings = [
    { path: code, note: "" },
    { path: f.repo, note: "" },
  ];
  expect(boundFolders(rt, "s")).toEqual([f.repo]);
});

test("finding 5: existing work counts by the folders its plan recorded, not its path now", async () => {
  const { f } = await world();
  const folders = [f.repo];
  // The path now names the bound folder, but the plan ran elsewhere (a swapped link).
  const swapped = {
    kind: "code",
    where: { mode: "write", path: f.repo },
    placeFolders: [f.other],
  } as unknown as Task;
  expect(routineBannedTask(swapped, folders)).toBe(ROUTINE_CODE_BAN);
  // No recorded plan: refused, whatever the path says.
  expect(
    routineBannedTask(
      { kind: "code", where: { mode: "write", path: f.repo } } as unknown as Task,
      folders,
    ),
  ).toBe(ROUTINE_CODE_BAN);
  expect(
    routineBannedTask(
      {
        kind: "code",
        where: { mode: "write", path: f.other },
        placeFolders: [f.repo],
      } as unknown as Task,
      folders,
    ),
  ).toBeNull();
});

test("a routine of the agent bound to the repo may go on in a thread's workspace of that repo, not of another", async () => {
  const { rt, store, f } = await world();
  const REPO_PATH = () => f.repo;
  const OTHER_PATH = () => f.other;
  const threads: Record<string, { projectId: string; environmentId: string }> = {
    thr_inrepo01: { projectId: "proj_repo", environmentId: "env_repo" },
    thr_other001: { projectId: "proj_other", environmentId: "env_other" },
    // Security 0.4.2 (high): the repo's project, but an unmanaged folder outside it.
    thr_loose001: { projectId: "proj_repo", environmentId: "env_loose" },
  };
  const sdk = rt.sdk as unknown as Record<string, Record<string, unknown>>;
  sdk.threads = {
    ...sdk.threads,
    get: async ({ threadId }: { threadId: string }) => ({ id: threadId, ...threads[threadId] }),
    list: async () => [],
  };
  sdk.environments = {
    ...sdk.environments,
    get: async ({ environmentId }: { environmentId: string }) => ({
      status: "ready",
      lifecycle: { phase: "active" },
      path: environmentId === "env_repo" ? REPO_PATH() : OTHER_PATH(),
    }),
    list: async () => [],
  };
  store.require("s").tasks.tasks.push({ ...run });
  startTurn(store.require("s").agent.frontDesk, "wake:t_rrun01:1");
  const start = (source: string) =>
    routineRefusal(rt, "s", "agents_task_start", {
      kind: "code",
      where: { mode: "reuse", source },
    });
  expect(start("src:thread:thr_inrepo01")).toBeNull();
  const plan = (source: string) =>
    rt.planWorker("s", {
      ref: "t_w",
      provider: "claude-code",
      model: "m",
      fromRoutine: true,
      kind: "code",
      attachments: [],
      brief: "b",
      where: { mode: "reuse", source },
    } as unknown as Task);
  expect(await plan("src:thread:thr_inrepo01")).not.toBeTypeOf("string");
  expect(await plan("src:thread:thr_other001")).toBe(ROUTINE_CODE_BAN);
  expect(await plan("src:thread:thr_loose001")).toBe(ROUTINE_CODE_BAN);
  // An agent with no bound repository: reuse stays refused at the gate.
  store.require("s").agent.bindings = [];
  expect(start("src:thread:thr_inrepo01")).toBe(ROUTINE_CODE_BAN);
});
