// Spec v3 19.10, unit parts of tests 77, 78, 79, 84, 85 and 96.

import { expect, test } from "bun:test";
import { activityMarks } from "./activity.ts";
import {
  onThreadCreated,
  reconcileBindings,
  setProject,
  setThread,
  shouldBindByProject,
} from "./bindings.ts";
import { fakeRuntime } from "./fakes.ts";
import { type DecideInput, decide, emptyRoutes, recordRoute } from "./route.ts";

const T = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  projectId: "proj_a",
  title: id,
  titleFallback: null,
  visibility: "visible",
  originPluginId: null,
  archivedAt: null as number | null,
  deletedAt: null,
  parentThreadId: null as string | null,
  status: "idle",
  updatedAt: 1,
  createdAt: Date.now(),
  ...extra,
});

async function setup(threads: ReturnType<typeof T>[]) {
  const byId = new Map(threads.map((t) => [t.id, t]));
  const { rt } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => {
        const t = byId.get(threadId);
        if (!t) throw new Error("404");
        return t;
      },
      list: async (a: { threadIds?: string[]; projectId?: string; offset?: number }) => {
        if (a.offset) return [];
        const all = [...byId.values()].filter((t) => !t.archivedAt && t.visibility === "visible");
        if (a.threadIds) return all.filter((t) => a.threadIds?.includes(t.id));
        return a.projectId ? all.filter((t) => t.projectId === a.projectId) : all;
      },
    },
    {
      projects: {
        list: async () => [
          { id: "proj_a", name: "A" },
          { id: "proj_personal", name: "Personal" },
        ],
      },
    },
  );
  return { rt, byId };
}

test("78: hidden, plugin-made and archived threads cannot be bound", async () => {
  const { rt } = await setup([
    T("thr_hidden", { visibility: "hidden" }),
    T("thr_worker", { originPluginId: "agents" }),
    T("thr_old", { archivedAt: 5 }),
    T("thr_ok"),
  ]);
  for (const id of ["thr_hidden", "thr_worker", "thr_old"])
    await expect(setThread(rt, id, "s")).rejects.toThrow();
  await expect(setThread(rt, "thr_fd", "s")).rejects.toThrow(); // the agent's own front desk
  await setThread(rt, "thr_ok", "s");
  expect(rt.store.bindings.threads.thr_ok).toMatchObject({ agent: "s", by: "user" });
});

test("79 and 85: reconcile drops gone threads and keeps the user's 'none' mark", async () => {
  const { rt, byId } = await setup([T("thr_a"), T("thr_b")]);
  await setThread(rt, "thr_a", "s");
  await setThread(rt, "thr_b", null);
  const a = byId.get("thr_a");
  if (a) a.archivedAt = 9;
  await reconcileBindings(rt);
  expect(rt.store.bindings.threads.thr_a).toBeUndefined();
  expect(rt.store.bindings.threads.thr_b).toMatchObject({ agent: null, by: "user" });
  // Ownership never re-binds a thread the user unbound.
  await setProject(rt, "proj_a", "s");
  expect(shouldBindByProject(rt, T("thr_b"))).toBeNull();
});

test("83 and 84: the owner binds new root threads only; existing ones only on request", async () => {
  const { rt } = await setup([
    T("thr_old1"),
    T("thr_old2"),
    T("thr_child", { parentThreadId: "thr_old1" }),
  ]);
  await setProject(rt, "proj_a", "s");
  expect(Object.keys(rt.store.bindings.threads)).toEqual([]);
  expect(await onThreadCreated(rt, T("thr_new"))).toBe(true);
  expect(rt.store.bindings.threads.thr_new).toMatchObject({ agent: "s", by: "project" });
  expect(await onThreadCreated(rt, T("thr_h", { visibility: "hidden" }))).toBe(false);
  // THREAD-ASK: a subthread follows its bound parent, not the project rule.
  expect(await onThreadCreated(rt, T("thr_c", { parentThreadId: "thr_new" }))).toBe(true);
  expect(rt.store.bindings.threads.thr_c).toMatchObject({
    agent: "s",
    by: "parent",
    via: "thr_new",
  });
  expect(await onThreadCreated(rt, T("thr_w", { originPluginId: "agents" }))).toBe(false);
  const r = await setProject(rt, "proj_a", "s", true);
  expect(r.bound).toBe(2); // thr_old1, thr_old2; the child is skipped
  await expect(setProject(rt, "proj_personal", "s")).rejects.toThrow(/Personal/);
});

const titles = [
  { id: "thr_vnz", title: "ВНЖ · Иванов" },
  { id: "thr_prod", title: "Иванов — продление" },
];
const base = (over: Partial<DecideInput>): DecideInput => ({
  turn: { entryId: "c_000010", sender: "user", text: "документы по Иванову", replyThreadId: null },
  threadId: "thr_vnz",
  whyNot: null,
  key: "иванов",
  confirmed: false,
  pending: null,
  routes: [],
  titles,
  ...over,
});

test("77: Bound beats the title rule; two bound ask; another agent's thread asks", () => {
  const mine = (m: Array<[string, "user" | "project"]>) => ({
    mine: new Map(m),
    other: new Map<string, string>(),
  });
  expect(decide(base({ bound: mine([["thr_vnz", "user"]]) }))).toMatchObject({
    send: true,
    rule: "bound",
    teach: true,
  });
  expect(decide(base({ bound: mine([["thr_vnz", "project"]]) }))).toMatchObject({
    send: true,
    rule: "bound",
    teach: false,
  });
  expect(
    decide(
      base({
        bound: mine([
          ["thr_vnz", "user"],
          ["thr_prod", "user"],
        ]),
      }),
    ),
  ).toEqual({ ask: true, candidates: ["thr_vnz", "thr_prod"] });
  const otherOwned = {
    mine: new Map<string, "user">(),
    other: new Map([["thr_vnz", "Home"]]),
  };
  expect(
    decide(base({ titles: [titles[0] as { id: string; title: string }], bound: otherOwned })),
  ).toEqual({
    ask: true,
    candidates: ["thr_vnz"],
  });
  // After "None" the route is forgotten by setThread; without a binding the title rule asks again.
  const routes = emptyRoutes();
  recordRoute(routes, { threadId: "thr_vnz", title: "ВНЖ · Иванов", key: "иванов", teach: false });
  expect(decide(base({ routes: routes.routes }))).toHaveProperty("ask");
});

test("unbinding removes the agent's route to that thread", async () => {
  const { rt } = await setup([T("thr_a")]);
  await setThread(rt, "thr_a", "s");
  recordRoute(rt.store.require("s").routes, {
    threadId: "thr_a",
    title: "A",
    key: "a",
    teach: true,
  });
  await setThread(rt, "thr_a", null);
  expect(rt.store.require("s").routes.routes).toEqual([]);
});

test("96: activity marks and the accessible name", () => {
  expect(activityMarks("Budget", { thinking: 1, working: 2, waiting: 1, needsYou: 0 }, 40)).toEqual(
    {
      ring: true,
      dots: ["work", "work", "wait"],
      plus: false,
      label: "Budget: thinking, 2 working, 1 waiting",
    },
  );
  expect(
    activityMarks("Budget", { thinking: 0, working: 4, waiting: 1, needsYou: 1 }, 40),
  ).toMatchObject({
    dots: ["needs", "work"],
    plus: true,
  });
  expect(
    activityMarks("Budget", { thinking: 0, working: 3, waiting: 0, needsYou: 0 }, 28).dots,
  ).toHaveLength(1);
  expect(
    activityMarks("Budget", { thinking: 0, working: 0, waiting: 0, needsYou: 0 }, 40).label,
  ).toBe("");
});

test("Neon §19 #3: reconcile drops a binding whose thread the list returns archived or hidden", async () => {
  const { rt, byId } = await setup([T("thr_a"), T("thr_b"), T("thr_c")]);
  for (const id of ["thr_a", "thr_b", "thr_c"]) await setThread(rt, id, "s");
  const a = byId.get("thr_a");
  if (a) a.archivedAt = 9;
  const b = byId.get("thr_b");
  if (b) b.visibility = "hidden";
  // This list returns asked-for threads whatever their state.
  rt.sdk.threads.list = (async (q: { threadIds?: string[]; offset?: number }) =>
    q.offset ? [] : [...byId.values()].filter((t) => q.threadIds?.includes(t.id))) as never;
  await reconcileBindings(rt);
  expect(Object.keys(rt.store.bindings.threads)).toEqual(["thr_c"]);
});
