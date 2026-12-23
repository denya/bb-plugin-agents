// AGT-627: all threads of all live agents in one list, one row per thread.

import { expect, test } from "bun:test";
import { listAllThreads } from "./bindings.ts";
import { fakeRuntime } from "./fakes.ts";
import { filterThreads, houseThreads, type ThreadsAgent } from "./houseThreads.ts";
import { newAgentJson } from "./store.ts";

const agent = (slug: string, extra: Partial<ThreadsAgent> = {}): ThreadsAgent => ({
  slug,
  name: slug.toUpperCase(),
  archived: false,
  bound: [],
  matters: [],
  routes: [],
  ...extra,
});
const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T12:00:00.000Z`;
const listed = (rows: Record<string, number>) =>
  new Map(
    Object.entries(rows).map(([id, day]) => [
      id,
      { title: `Thread ${id}`, project: "P", updatedAt: at(day) },
    ]),
  );
const hide = (id: string) => `hidden-${id.length}`;

test("a thread tied to several agents is one row, one chip per agent with its ties", () => {
  const route = (threadId: string) => ({ threadId, title: "Old name", lastAt: at(1) });
  const rows = houseThreads(
    [
      agent("a", { bound: ["thr_x"], routes: [route("thr_x")] }),
      agent("b", { matters: [{ threadId: "thr_x", title: "Matter" }], routes: [route("thr_x")] }),
      agent("c", { matters: [{ threadId: "thr_m", title: "Matter alone" }] }),
      agent("d", { routes: [route("thr_r")] }),
    ],
    listed({ thr_x: 5, thr_m: 4, thr_r: 3 }),
    hide,
  );
  expect(rows.map((r) => [r.threadId, r.title, r.agents.map((a) => [a.name, a.ties])])).toEqual([
    // Bound: the thread's own title, as the agent's thread list gives it.
    [
      "thr_x",
      "Thread thr_x",
      [
        ["A", ["bound", "writes"]],
        ["B", ["matter", "writes"]],
      ],
    ],
    ["thr_m", "Matter alone", [["C", ["matter"]]]],
    ["thr_r", "Thread thr_r", [["D", ["writes"]]]],
  ]);
});

test("newest first; a route BB no longer lists keeps its time and name but no thread id", () => {
  const rows = houseThreads(
    [
      agent("a", {
        bound: ["thr_old", "thr_gone_bound"],
        matters: [
          { threadId: "thr_gone_matter", title: "Lost" },
          { threadId: null, title: "No thread yet" },
        ],
        routes: [{ threadId: "thr_secret", title: "Written once", lastAt: at(6) }],
      }),
      agent("b", {
        bound: ["thr_new"],
        routes: [{ threadId: "thr_secret", title: "Written last", lastAt: at(8) }],
      }),
    ],
    listed({ thr_old: 2, thr_new: 9 }),
    hide,
  );
  expect(rows.map((r) => [r.title, r.threadId, r.updatedAt, r.agents.length])).toEqual([
    ["Thread thr_new", "thr_new", at(9), 1],
    ["Written last", null, at(8), 2],
    ["Thread thr_old", "thr_old", at(2), 1],
  ]);
  expect(JSON.stringify(rows)).not.toContain("thr_secret");
  expect(new Set(rows.map((r) => r.key)).size).toBe(3);
});

test("archived agents are left out, their ties on a shared thread too", () => {
  const rows = houseThreads(
    [
      agent("a", { bound: ["thr_x"] }),
      agent("z", {
        archived: true,
        bound: ["thr_x", "thr_z"],
        routes: [{ threadId: "thr_y", title: "Y", lastAt: at(1) }],
      }),
    ],
    listed({ thr_x: 5, thr_z: 4 }),
    hide,
  );
  expect(rows.map((r) => [r.threadId, r.agents.map((a) => a.slug)])).toEqual([["thr_x", ["a"]]]);
});

test("the search looks at the title, the project and the agents' names, in any case", () => {
  const rows = houseThreads(
    [
      agent("a", { name: "Помощник", bound: ["thr_x"] }),
      agent("b", { name: "Builder", bound: ["thr_y"] }),
    ],
    new Map([
      ["thr_x", { title: "Weekly Notes", project: "Garden", updatedAt: at(2) }],
      ["thr_y", { title: "Other", project: "Workshop", updatedAt: at(1) }],
    ]),
    hide,
  );
  const found = (q: string) => filterThreads(rows, q).map((r) => r.threadId);
  expect(found("  ")).toEqual(["thr_x", "thr_y"]);
  expect(found("weekly")).toEqual(["thr_x"]);
  expect(found("WORKSHOP")).toEqual(["thr_y"]);
  expect(found("ПОМОЩ")).toEqual(["thr_x"]);
  expect(found("nothing")).toEqual([]);
});

test("the page alone reads the list, with one batched lookup of the threads", async () => {
  const lookups: string[][] = [];
  const { rt } = await fakeRuntime({
    list: async ({ threadIds }: { threadIds: string[] }) => {
      lookups.push(threadIds);
      return threadIds
        .filter((id) => id !== "thr_gone")
        .map((id) => ({ id, projectId: "proj_a", title: null, titleFallback: id, updatedAt: 1 }));
    },
  });
  await rt.store.create({ ...newAgentJson({ slug: "t", name: "T" }) }, "");
  const bound = (agent: string) => ({ agent, by: "user" as const, at: at(1) });
  // A test agent is left out, as in the work list.
  await rt.store.create({ ...newAgentJson({ slug: "sandbox-x", name: "X" }) }, "");
  rt.store.bindings.threads = { thr_1: bound("s"), thr_2: bound("t"), thr_9: bound("sandbox-x") };
  rt.store.require("s").routes.routes.push(
    {
      threadId: "thr_2",
      title: "Two",
      keys: [],
      count: 1,
      lastAt: at(1),
      confirmedByUser: false,
    },
    {
      threadId: "thr_gone",
      title: "G",
      keys: [],
      count: 1,
      lastAt: at(2),
      confirmedByUser: false,
    },
  );
  rt.store.require("t").tasks.tasks.push({
    ref: "t_1",
    title: "Matter",
    state: "done",
    threadId: "thr_3",
    projectId: "proj_a",
    createdAt: at(1),
    matter: { key: "m", title: "Matter" },
  } as never);

  await expect(listAllThreads(rt, { kind: "plugin", pluginId: "other" })).rejects.toThrow(
    "Agents page only",
  );
  expect(lookups).toEqual([]);
  const { rows } = await listAllThreads(rt, { kind: "client" });
  expect(lookups.map((ids) => [...ids].sort())).toEqual([["thr_1", "thr_2", "thr_3", "thr_gone"]]);
  expect(rows.map((r) => r.threadId).sort()).toEqual([null, "thr_1", "thr_2", "thr_3"].sort());
  expect(JSON.stringify(rows)).not.toContain("thr_gone");
});
