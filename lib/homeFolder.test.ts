import { DESK_ONLY_HEADING, DESK_TEXT_HEADING } from "./handoffPhrases.ts";
import { fence } from "./seed.ts";
// AGT-468: work without a place, and reads, of an agent bound to one folder
// with write access run in that folder (its CLAUDE.md, hooks, skills and data
// outside git), shared by several workers at once; anything less clear falls
// back to the personal workspace; routine lineage only in the routine agent's
// own bound folder.

import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROUTINE_CODE_BAN } from "./exchange.ts";
import { fakeRuntime, userTurn } from "./fakes.ts";
import { homeFolder } from "./home.ts";
import { newAgentJson } from "./store.ts";
import { homeBriefLine, startTask, tellTask } from "./tasks.ts";
import type { Task } from "./types.ts";

type Env = { id: string; path: string };

async function world() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "home-folder-")));
  const repo = join(base, "code", "repo");
  const other = join(base, "code", "other");
  const loose = join(base, "notes");
  for (const d of [repo, other, loose]) await mkdir(d, { recursive: true });
  await mkdir(join(repo, ".git"));
  await mkdir(join(other, ".git"));
  const projects = [
    { id: "proj_repo", name: "repo", kind: "project", sources: [{ hostId: "host_1", path: repo }] },
    {
      id: "proj_other",
      name: "other",
      kind: "project",
      sources: [{ hostId: "host_1", path: other }],
    },
  ];
  const envs: Env[] = [{ id: "env_personal", path: join(base, "personal") }];
  const active: Record<string, string[]> = {};
  const spawns: Array<{ environment: unknown; input: Array<{ text?: string }> }> = [];
  const { rt, store } = await fakeRuntime(
    {
      list: async ({ environmentId }: { environmentId?: string }) =>
        (active[environmentId ?? ""] ?? []).map((id) => ({ id, status: "active" })),
      spawn: async (a: { environment: unknown; input: Array<{ text?: string }> }) => {
        spawns.push(a);
        return { id: `thr_new${spawns.length}` };
      },
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: "idle",
        projectId: threadId === "thr_old" ? "proj_personal" : "proj_repo",
        environmentId: threadId === "thr_old" ? "env_personal" : "env_repo",
      }),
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
      environments: {
        list: async ({ path }: { path?: string }) => envs.filter((e) => e.path === path),
        get: async ({ environmentId }: { environmentId: string }) => {
          const e = envs.find((x) => x.id === environmentId);
          if (!e) throw new Error("no environment");
          return { ...e, status: "ready", lifecycle: { phase: "active" } };
        },
      },
      hosts: {
        get: async () => ({ status: "connected" }),
        pathsExist: async ({ paths }: { paths: string[] }) => ({
          existence: Object.fromEntries(paths.map((p) => [p, true])),
        }),
        list: async () => [],
      },
    },
  );
  rt.settings.workerPermissionMode = "auto";
  await rt.ensureContext();
  store.require("s").agent.bindings = [
    { projectId: "proj_repo", note: "" },
    { path: repo, note: "", write: true },
  ];
  return { rt, store, repo, other, loose, envs, active, spawns };
}

const task = (extra: Record<string, unknown> = {}) =>
  ({
    ref: "t_home01",
    provider: "claude-code",
    model: "m",
    kind: "text",
    attachments: [],
    brief: "b",
    where: { mode: "scratch" },
    ...extra,
  }) as unknown as Task;

const unmanaged = (path: string) => ({
  type: "host",
  hostId: "host_1",
  workspace: { type: "unmanaged", path },
});

test("the one write-bound project folder is the agent's home; anything else falls back", async () => {
  const { rt, store, repo, other, loose } = await world();
  expect(await homeFolder(rt, "s")).toEqual({ path: repo, projectId: "proj_repo" });
  const agent = store.require("s").agent;
  // Two writable folders: which one is not ours to guess.
  agent.bindings = [
    { path: repo, note: "", write: true },
    { path: other, note: "", write: true },
  ];
  expect(await homeFolder(rt, "s")).toBeNull();
  // Read-only binding: a worker there could write, so it is no home.
  agent.bindings = [{ path: repo, note: "" }];
  expect(await homeFolder(rt, "s")).toBeNull();
  // A folder no BB project has as its source.
  agent.bindings = [{ path: loose, note: "", write: true }];
  expect(await homeFolder(rt, "s")).toBeNull();
  agent.bindings = [];
  expect(await homeFolder(rt, "s")).toBeNull();
  const plan = await rt.planWorker("s", task());
  expect(plan).not.toBeTypeOf("string");
  expect((plan as { environment: unknown }).environment).toEqual({
    type: "host",
    hostId: "host_1",
    workspace: { type: "personal" },
  });
});

test("scratch and read work plan into the home folder, several at once", async () => {
  const { rt, store, repo, other, envs, active } = await world();
  const t = task();
  const plan = await rt.planWorker("s", t);
  expect(plan).not.toBeTypeOf("string");
  expect((plan as { projectId: string }).projectId).toBe("proj_repo");
  expect((plan as { environment: unknown }).environment).toEqual(unmanaged(repo));
  expect(t.placeFolders).toEqual([repo]);
  // A second worker while the first one runs there: no one-writer refusal.
  envs.push({ id: "env_repo", path: repo });
  active.env_repo = ["thr_w1"];
  store.require("s").tasks.tasks.push({ ...t, threadId: "thr_w1", state: "running" } as Task);
  rt.roles.set("thr_w1", { slug: "s", role: "worker", ref: "t_home01" });
  const second = await rt.planWorker("s", task({ ref: "t_home02" }));
  expect((second as { environment: unknown }).environment).toEqual(unmanaged(repo));
  // A read of the folder itself or of another folder also runs at home.
  const read = await rt.planWorker("s", task({ where: { mode: "read", path: repo } }));
  expect((read as { environment: unknown }).environment).toEqual(unmanaged(repo));
  const elsewhere = await rt.planWorker("s", task({ where: { mode: "read", path: other } }));
  expect((elsewhere as { environment: unknown }).environment).toEqual(unmanaged(repo));
  // The agent's shared workers do not make the folder busy for a writer.
  const write = await rt.planWhere({ mode: "write", path: repo });
  expect(write).not.toBeTypeOf("string");
  // Any other live thread there still does.
  active.env_repo = ["thr_w1", "thr_user"];
  expect(await rt.planWhere({ mode: "write", path: repo })).toContain("one writer per workspace");
});

test("a handover from a thread outside the home folder does not keep the worker out", async () => {
  const { rt, repo, envs } = await world();
  const away = task({
    handover: { brief: "go on", projectId: "proj_personal", environmentId: "env_personal" },
  });
  const plan = await rt.planWorker("s", away);
  expect((plan as { environment: unknown }).environment).toEqual(unmanaged(repo));
  // The moved worker's brief says how to share the folder.
  const text = (plan as { input: Array<{ text?: string }> }).input[0]?.text ?? "";
  expect(text).toContain(homeBriefLine(repo));
  // An environment BB cannot report (a lookup blip) keeps the handover: nothing moves.
  const blip = await rt.planWorker(
    "s",
    task({ handover: { brief: "go on", projectId: "proj_repo", environmentId: "env_gone" } }),
  );
  expect((blip as { environment: unknown }).environment).toEqual({
    type: "reuse",
    environmentId: "env_gone",
  });
  // A handover inside the home folder keeps its environment.
  envs.push({ id: "env_repo", path: repo });
  const home = task({
    handover: { brief: "go on", projectId: "proj_repo", environmentId: "env_repo" },
  });
  const kept = await rt.planWorker("s", home);
  expect((kept as { environment: unknown }).environment).toEqual({
    type: "reuse",
    environmentId: "env_repo",
  });
});

test("routine lineage: home only when it is the routine agent's own bound folder", async () => {
  const { rt, store, repo } = await world();
  // The agent's own routine run: its home is its routine's folder.
  const run = task({
    routine: { id: "rt_aaaaaaaa", run: "rn_1" },
    brief:
      "Check.\nYour workspace is shared with other work of this agent. Put every file you create under ./work-x/ and list those paths under FILES:.",
  });
  const plan = await rt.planWorker("s", run);
  expect((plan as { environment: unknown }).environment).toEqual(unmanaged(repo));
  // The run's brief loses the personal-workspace subfolder and gets the home line once.
  const runText = (plan as { input: Array<{ text?: string }> }).input[0]?.text ?? "";
  expect(runText).not.toContain("./work-x/");
  expect(runText.split(homeBriefLine(repo)).length).toBe(2);
  // An ask from another agent's routine run: the folder is not that agent's: personal workspace.
  await store.create(newAgentJson({ slug: "lead", name: "Lead" }), "Rules.");
  const asked = task({
    fromRoutine: true,
    exchange: { id: "x_1", asker: "lead", depth: 1, chain: ["lead", "s"], origin: "routine" },
  });
  const fallback = await rt.planWorker("s", asked);
  expect((fallback as { environment: { workspace?: unknown } }).environment.workspace).toEqual({
    type: "personal",
  });
  // A code kind in scratch from a routine stays refused, home or not.
  expect(await rt.planWorker("s", task({ fromRoutine: true, kind: "code" }))).toBe(
    ROUTINE_CODE_BAN,
  );
});

test("a fresh start without where and a continuation of older work both land at home", async () => {
  const { rt, store, repo, envs, spawns } = await world();
  envs.push({ id: "env_repo", path: repo });
  await userTurn(store, "s", "draft the reply");
  const started = await startTask(rt, "s", {
    title: "Draft",
    brief: "Draft the reply.",
    kind: "text",
    where: { mode: "scratch" },
  });
  const fresh = store.task("s", started.ref) as Task;
  expect(fresh.projectId).toBe("proj_repo");
  expect(fresh.brief).toContain(homeBriefLine(repo));
  expect(fresh.brief).not.toContain("Shared workspace: put every file");
  expect(spawns.at(-1)?.environment).toEqual(unmanaged(repo));
  // Work that ran in the personal workspace before: its follow-up moves home.
  store.require("s").tasks.tasks.push(
    task({
      ref: "t_old001",
      title: "Old draft",
      state: "done",
      threadId: "thr_old",
      environmentId: "env_personal",
      projectId: "proj_personal",
      revision: 1,
    }),
  );
  await userTurn(store, "s", "and one more line");
  const before = spawns.length;
  await tellTask(rt, "s", { ref: "t_old001", message: "Add one more line.", mode: "queue" });
  expect(spawns.length).toBe(before + 1);
  expect(spawns.at(-1)?.environment).toEqual(unmanaged(repo));
  expect(spawns.at(-1)?.input[0]?.text).toContain(homeBriefLine(repo));
  expect(spawns.at(-1)?.input[0]?.text).toContain("and one more line");
  expect(spawns.at(-1)?.input[0]?.text).toContain(
    `${DESK_TEXT_HEADING}\n${fence("Add one more line.")}`,
  );
  expect(store.task("s", "t_old001")?.threadId).not.toBe("thr_old");
});

test("the desk's instruction reaches a worker at home whole, also a line like the plugin's own (AGT-642)", async () => {
  const { rt, store, repo, spawns } = await world();
  store.require("s").agent.frontDesk.turnEntryId = "wake:t_x:1";
  const brief = "Shared workspace: put every file you create under ./exports/";
  await startTask(rt, "s", { title: "Export", brief, kind: "text", where: { mode: "scratch" } });
  const text = spawns.at(-1)?.input[0]?.text ?? "";
  expect(text).toContain(`\n\n${DESK_ONLY_HEADING}\n${fence(brief)}\n\nOn whose behalf: `);
  expect(text).toContain(homeBriefLine(repo));
});
