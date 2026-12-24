// Thread and project bindings, and the activity marks on an avatar.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { activityMarks, worksNow } from "./activity.ts";
import { agentMenuEntry } from "./agentMenu.ts";
import {
  forThreads,
  onThreadCreated,
  reconcileBindings,
  setProject,
  setThread,
  shouldBindByProject,
} from "./bindings.ts";
import { fakeRuntime } from "./fakes.ts";
import { type DecideInput, decide, recordRoute } from "./route.ts";
import { emptyRoutesFile, newAgentJson } from "./store.ts";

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

test("hidden, internal plugin and archived threads cannot be bound; session-history and case-root can", async () => {
  const { rt } = await setup([
    T("thr_hidden", { visibility: "hidden" }),
    T("thr_worker", { originPluginId: "agents", pluginMetadata: { role: "worker" } }),
    T("thr_old", { archivedAt: 5 }),
    T("thr_ok"),
    T("thr_hist", { originPluginId: "session-history" }),
    T("thr_case", { originPluginId: "agents", pluginMetadata: { role: "case-root" } }),
  ]);
  rt.roles.set("thr_worker", { slug: "s", role: "worker", ref: "t_1" });
  for (const id of ["thr_hidden", "thr_worker", "thr_old"])
    await expect(setThread(rt, id, "s")).rejects.toThrow();
  await expect(setThread(rt, "thr_fd", "s")).rejects.toThrow(); // the agent's own front desk
  await setThread(rt, "thr_ok", "s");
  await setThread(rt, "thr_hist", "s");
  await setThread(rt, "thr_case", "s");
  expect(rt.store.bindings.threads.thr_ok).toMatchObject({ agent: "s", by: "user" });
  expect(rt.store.bindings.threads.thr_hist).toMatchObject({ agent: "s", by: "user" });
  expect(rt.store.bindings.threads.thr_case).toMatchObject({ agent: "s", by: "user" });
});

test("reconcile drops gone threads and keeps the user's 'none' mark", async () => {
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

test("the owner binds new root threads only; existing ones only on request", async () => {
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
  // Fresh thread.created for a spawning worker (before rt.roles is updated) is blocked by pluginMetadata.role.
  expect(
    await onThreadCreated(
      rt,
      T("thr_w", { originPluginId: "agents", pluginMetadata: { role: "worker" } }),
    ),
  ).toBe(false);
  // Visible session-history and case-root threads bind normally on thread.created.
  expect(await onThreadCreated(rt, T("thr_sh", { originPluginId: "session-history" }))).toBe(true);
  expect(
    await onThreadCreated(
      rt,
      T("thr_cr", { originPluginId: "agents", pluginMetadata: { role: "case-root" } }),
    ),
  ).toBe(true);
  const r = await setProject(rt, "proj_a", "s", true);
  expect(r.bound).toBe(2); // thr_old1, thr_old2; the child is skipped
  await expect(setProject(rt, "proj_personal", "s")).rejects.toThrow(/Personal/);
});

const titles = [
  { id: "thr_trip", title: "Поездка · Иванов" },
  { id: "thr_prod", title: "Иванов — продление" },
];
const base = (over: Partial<DecideInput>): DecideInput => ({
  turn: { entryId: "c_000010", sender: "user", text: "документы по Иванову", replyThreadId: null },
  threadId: "thr_trip",
  whyNot: null,
  key: "иванов",
  confirmed: false,
  pending: null,
  routes: [],
  titles,
  ...over,
});

test("Bound beats the title rule; two bound ask; another agent's thread asks", () => {
  const mine = (m: Array<[string, "user" | "project"]>) => ({
    mine: new Map(m),
    other: new Map<string, string>(),
  });
  expect(decide(base({ bound: mine([["thr_trip", "user"]]) }))).toMatchObject({
    send: true,
    rule: "bound",
    teach: true,
  });
  expect(decide(base({ bound: mine([["thr_trip", "project"]]) }))).toMatchObject({
    send: true,
    rule: "bound",
    teach: false,
  });
  expect(
    decide(
      base({
        bound: mine([
          ["thr_trip", "user"],
          ["thr_prod", "user"],
        ]),
      }),
    ),
  ).toEqual({ ask: true, candidates: ["thr_trip", "thr_prod"] });
  const otherOwned = {
    mine: new Map<string, "user">(),
    other: new Map([["thr_trip", "Home"]]),
  };
  expect(
    decide(base({ titles: [titles[0] as { id: string; title: string }], bound: otherOwned })),
  ).toEqual({
    ask: true,
    candidates: ["thr_trip"],
  });
  // After "None" the route is forgotten by setThread; without a binding the title rule asks again.
  const routes = emptyRoutesFile();
  recordRoute(routes, {
    threadId: "thr_trip",
    title: "Поездка · Иванов",
    key: "иванов",
    teach: false,
  });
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

test("activity marks and the accessible name", () => {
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
  // AGT-637: the row's spinner: writing or a running worker, never mere waiting.
  const idle = { thinking: 0, working: 0, waiting: 0, needsYou: 0 };
  expect(worksNow({ ...idle, thinking: 1 })).toBe(true);
  expect(worksNow({ ...idle, working: 1 })).toBe(true);
  expect(worksNow({ ...idle, waiting: 2, needsYou: 1 })).toBe(false);
});

test("reconcile drops a binding whose thread the list returns archived or hidden", async () => {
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

// The "Agent" menu entry: inherited hidden subthreads (since 14bb1a1) and
// plugin workers (since a65f784) lost it without a word.
test("the Agent entry shows for inherited hidden subthreads, and rebinding them holds", async () => {
  const { rt, byId } = await setup([
    T("thr_root"),
    T("thr_kid", { parentThreadId: "thr_root", visibility: "hidden" }),
    T("thr_hidden", { visibility: "hidden" }),
    T("thr_worker", { originPluginId: "agents", pluginMetadata: { role: "worker" } }),
    T("thr_user"),
  ]);
  rt.roles.set("thr_worker", { slug: "s", role: "worker", ref: "t_1" });
  await rt.store.create(newAgentJson({ slug: "t", name: "T" }), "");
  // The list returns asked-for threads whatever their state, as BB's does.
  rt.sdk.threads.list = (async (q: {
    threadIds?: string[];
    hasParent?: boolean;
    offset?: number;
  }) => {
    if (q.offset) return [];
    const all = [...byId.values()].filter((t) => !t.archivedAt);
    if (q.threadIds) return all.filter((t) => q.threadIds?.includes(t.id));
    return q.hasParent ? all.filter((t) => t.parentThreadId) : all;
  }) as never;
  await setThread(rt, "thr_root", "s");
  expect(await onThreadCreated(rt, byId.get("thr_kid") as ReturnType<typeof T>)).toBe(true);

  const ids = ["thr_kid", "thr_hidden", "thr_worker", "thr_user", "thr_gone"];
  let rows = await forThreads(rt, ids);
  expect(rows.thr_kid).toMatchObject({ agent: { slug: "s" }, bindable: true, blocked: null });
  expect(rows.thr_user).toMatchObject({ agent: null, bindable: true, blocked: null });
  expect(rows.thr_hidden).toMatchObject({ bindable: false, blocked: "Hidden thread" });
  expect(rows.thr_worker).toMatchObject({ bindable: false, blocked: "Plugin thread" });
  expect(rows.thr_gone).toMatchObject({ bindable: false, blocked: "Thread not found" });
  // Every loaded row gets an entry: a choice list, or greyed with the reason.
  expect(agentMenuEntry(rows.thr_kid)).toEqual({ kind: "pick", detail: "S" });
  expect(agentMenuEntry(rows.thr_user)).toEqual({ kind: "pick", detail: "None" });
  expect(agentMenuEntry(rows.thr_worker)).toEqual({ kind: "disabled", detail: "Plugin thread" });
  expect(agentMenuEntry(rows.thr_hidden)).toEqual({ kind: "disabled", detail: "Hidden thread" });
  expect(agentMenuEntry(undefined)).toBeNull();

  // Re-picking the inherited agent leaves the row inherited.
  await setThread(rt, "thr_kid", "s");
  expect(rt.store.bindings.threads.thr_kid).toMatchObject({ agent: "s", by: "parent" });
  // Rebinding the hidden subthread by hand works and survives reconcile.
  await setThread(rt, "thr_kid", "t");
  expect(rt.store.bindings.threads.thr_kid).toMatchObject({ agent: "t", by: "user" });
  await reconcileBindings(rt);
  expect(rt.store.bindings.threads.thr_kid).toMatchObject({ agent: "t", by: "user" });
  rows = await forThreads(rt, ["thr_kid"]);
  expect(rows.thr_kid?.agent?.slug).toBe("t");
  // So does "None": reconcile neither drops the mark nor binds it again by parent.
  await setThread(rt, "thr_kid", null);
  await reconcileBindings(rt);
  expect(rt.store.bindings.threads.thr_kid).toMatchObject({ agent: null, by: "user" });
  // A visible user thread binds and rebinds as before; a hidden root still does not.
  await setThread(rt, "thr_user", "s");
  await setThread(rt, "thr_user", "t");
  expect(rt.store.bindings.threads.thr_user?.agent).toBe("t");
  await expect(setThread(rt, "thr_hidden", "s")).rejects.toThrow("hidden");
  await expect(setThread(rt, "thr_worker", "s")).rejects.toThrow("plugin");
});

test("AGT-299: an agent's chat and its work threads name the agent, hidden or not", async () => {
  const { rt } = await fakeRuntime({
    experimental_listPluginMetadata: async () => ({ threads: [] }),
  });
  await rt.store.create(newAgentJson({ slug: "t", name: "Tess" }), "");
  rt.roles.set("thr_chat", { slug: "t", role: "front-desk", ref: null });
  rt.roles.set("thr_old_work", { slug: "t", role: "worker", ref: "T-1" });
  rt.sdk.threads.list = (async (q: { threadIds?: string[] }) =>
    (q.threadIds ?? []).map((id) =>
      T(id, { originPluginId: "agents", visibility: "hidden" }),
    )) as never;
  const rows = await forThreads(rt, ["thr_chat", "thr_old_work", "thr_other"]);
  expect(rows.thr_chat?.worker).toEqual({ slug: "t", name: "Tess" });
  expect(rows.thr_old_work?.worker).toEqual({ slug: "t", name: "Tess" });
  expect(rows.thr_other?.worker).toBeNull();
  // AGT-321: the row says the thread is hidden, for the Move to section entry.
  expect(rows.thr_chat?.hidden).toBe(true);
});

test("AGT-299/300: the sidebar asks for hidden plugin threads; agent threads get a Move entry", () => {
  const src = readFileSync(join(import.meta.dir, "..", "ui", "ThreadAgent.tsx"), "utf8");
  expect(src).toContain("showBound || t.originPluginId === pluginId)");
  expect(src).not.toContain("!t.isHidden)");
  const app = readFileSync(join(import.meta.dir, "..", "app.tsx"), "utf8");
  expect(app).toContain("experimental_threadAction(threadSectionAction)");
});
