// B-077: `section` on agents_task_start / agents_task_tell puts the worker's
// thread into a BB sidebar section and shows it; an unknown section is refused.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { ensureSidebarSection, resolveSidebarSection, userPlacement } from "./sidebarSection.ts";
import { startTask, tellTask } from "./tasks.ts";

const sections = [
  { id: "sec_alpha00001", name: "Clients General" },
  { id: "sec_beta000002", name: "Clients WIP" },
  { id: "sec_dup1", name: "Twice" },
  { id: "sec_dup2", name: "Twice" },
];
const threadSections = { list: async () => sections };

test("a section resolves by id, exact name, or name ignoring case and spaces", async () => {
  const sdk = { threadSections } as never;
  expect(await resolveSidebarSection(sdk, "sec_beta000002")).toEqual(sections[1] as never);
  expect((await resolveSidebarSection(sdk, "Clients General")).id).toBe("sec_alpha00001");
  expect((await resolveSidebarSection(sdk, "  Clients   general ")).id).toBe("sec_alpha00001");
  await expect(resolveSidebarSection(sdk, "General")).rejects.toThrow(/No sidebar section/);
  await expect(resolveSidebarSection(sdk, "Twice")).rejects.toThrow(/Pass the id/);
  await expect(resolveSidebarSection(sdk, " ")).rejects.toThrow(/empty/);
});

test("AGT-380: matter placement uses the first exact match and creates a missing name once", async () => {
  const made: string[] = [];
  const sdk = {
    threadSections: {
      list: async () => sections,
      create: async ({ name }: { name: string }) => {
        made.push(name);
        return { id: "sec_new", name };
      },
    },
  } as never;
  expect((await ensureSidebarSection(sdk, "Twice")).id).toBe("sec_dup1");
  const [a, b] = await Promise.all([
    ensureSidebarSection(sdk, "Other"),
    ensureSidebarSection(sdk, "Other"),
  ]);
  expect(a).toEqual({ id: "sec_new", name: "Other" });
  expect(b).toEqual(a);
  expect(made).toEqual(["Other"]);
});

const models = {
  providers: {
    list: async () => [],
    models: async () => ({
      models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
      modelLoadError: null,
    }),
  },
};

async function setup() {
  const spawns: Array<Record<string, unknown>> = [];
  const updates: Array<Record<string, unknown>> = [];
  const sends: unknown[] = [];
  const f = await fakeRuntime(
    {
      spawn: async (args: Record<string, unknown>) => {
        spawns.push(args);
        return { id: `thr_w${spawns.length}` };
      },
      list: async () => [],
      get: async ({ threadId }: { threadId: string }) => ({ id: threadId, status: "idle" }),
      update: async (args: Record<string, unknown>) => {
        updates.push(args);
        return {};
      },
      send: async (args: unknown) => {
        sends.push(args);
        return {};
      },
    },
    { ...models, threadSections },
  );
  return { ...f, spawns, updates, sends };
}

const brief = {
  title: "Разбор кейса",
  brief: "Review.",
  kind: "text" as const,
  where: { mode: "scratch" as const },
  separate: true,
};

test("start with a section spawns the worker visible in it, not hidden", async () => {
  const { rt, spawns } = await setup();
  const out = await startTask(rt, "s", { ...brief, section: "Clients General" });
  expect(spawns).toHaveLength(1);
  expect(spawns[0]?.visibility).toBe("visible");
  expect(spawns[0]?.sectionId).toBe("sec_alpha00001");
  expect(rt.store.task("s", out.ref)?.section).toEqual({
    id: "sec_alpha00001",
    name: "Clients General",
  });
});

test("start without a section keeps the worker hidden", async () => {
  const { rt, spawns } = await setup();
  await startTask(rt, "s", brief);
  expect(spawns[0]?.visibility).toBe("hidden");
  expect(spawns[0]?.sectionId).toBeUndefined();
});

test("an unknown section refuses the start and creates no task", async () => {
  const { rt, spawns } = await setup();
  await expect(startTask(rt, "s", { ...brief, section: "Nope" })).rejects.toThrow(
    /No sidebar section «Nope»/,
  );
  expect(spawns).toHaveLength(0);
  expect(rt.store.require("s").tasks.tasks).toHaveLength(0);
});

test("tell with a section moves the running worker's thread and shows it", async () => {
  const { rt, updates, sends } = await setup();
  const { ref } = await startTask(rt, "s", brief);
  const task = rt.store.task("s", ref);
  if (!task) throw new Error("no task");
  task.threadId = "thr_w1";
  task.state = "running";
  await tellTask(rt, "s", { ref, message: "go on", mode: "queue", section: "sec_beta000002" });
  expect(updates).toContainEqual({
    threadId: "thr_w1",
    sectionId: "sec_beta000002",
    visibility: "visible",
  });
  expect(task.section?.id).toBe("sec_beta000002");
  expect(sends).toHaveLength(1);
});

test("tell with an unknown section sends nothing", async () => {
  const { rt, updates, sends } = await setup();
  const { ref } = await startTask(rt, "s", brief);
  const task = rt.store.task("s", ref);
  if (!task) throw new Error("no task");
  task.threadId = "thr_w1";
  task.state = "running";
  await expect(
    tellTask(rt, "s", { ref, message: "go on", mode: "queue", section: "Nope" }),
  ).rejects.toThrow(/No sidebar section/);
  expect(updates).toHaveLength(0);
  expect(sends).toHaveLength(0);
});

test("AGT-467: a shown top-level thread keeps its place, Threads included", () => {
  expect(
    userPlacement({ parentThreadId: null, visibility: "visible", sectionId: "sec_a" }),
  ).toEqual({ sectionId: "sec_a" });
  expect(userPlacement({ parentThreadId: null, visibility: "visible", sectionId: null })).toEqual({
    sectionId: null,
  });
  expect(userPlacement({ parentThreadId: null, visibility: "hidden", sectionId: "sec_a" })).toBe(
    null,
  );
  expect(
    userPlacement({ parentThreadId: "thr_desk", visibility: "visible", sectionId: null }),
  ).toBe(null);
  expect(userPlacement(null)).toBe(null);
});

test("AGT-467: a tell with the same section again does not move the thread back", async () => {
  const { rt, updates, sends } = await setup();
  const { ref } = await startTask(rt, "s", { ...brief, section: "Clients General" });
  const task = rt.store.task("s", ref);
  if (!task) throw new Error("no task");
  task.threadId = "thr_w1";
  task.state = "running";
  updates.length = 0;
  await tellTask(rt, "s", { ref, message: "go on", mode: "queue", section: "Clients General" });
  expect(updates.filter((u) => "sectionId" in u)).toEqual([]);
  expect(sends).toHaveLength(1);
});

test("AGT-467: a new worker thread for the same work takes the place the user gave the old one", async () => {
  const { rt, spawns, updates } = await setup();
  rt.sdk.threads.get = (async ({ threadId }: { threadId: string }) => ({
    id: threadId,
    status: "idle",
    parentThreadId: null,
    visibility: "visible",
    sectionId: threadId === "thr_old" ? null : "sec_x",
  })) as typeof rt.sdk.threads.get;
  rt.store.require("s").agent.frontDesk.threadId = "thr_desk";
  const { ref } = await startTask(rt, "s", brief);
  const task = rt.store.task("s", ref);
  if (!task) throw new Error("no task");
  task.placeFrom = "thr_old";
  task.threadId = null;
  task.state = "queued";
  spawns.length = 0;
  await rt.spawnWorker("s", task, true);
  expect(spawns[0]?.visibility).toBe("visible");
  expect(spawns[0]?.sectionId).toBeNull();
  expect(task.placeFrom).toBeNull();
  expect(spawns[0]?.parentThreadId).toBe("thr_desk");
  expect(updates).toContainEqual({ threadId: "thr_w1", parentThreadId: null, sectionId: null });
});

test("AGT-590: replaced worker with place keeps sectionId when detaching from front desk under BB PATCH rule", async () => {
  type FakeThread = {
    id: string;
    status: string;
    parentThreadId: string | null;
    visibility: string;
    sectionId: string | null;
  };
  const threads = new Map<string, FakeThread>([
    [
      "thr_desk",
      {
        id: "thr_desk",
        status: "idle",
        parentThreadId: null,
        visibility: "hidden",
        sectionId: null,
      },
    ],
    [
      "thr_old",
      {
        id: "thr_old",
        status: "idle",
        parentThreadId: null,
        visibility: "visible",
        sectionId: "sec_beta000002",
      },
    ],
  ]);
  const updates: Array<Record<string, unknown>> = [];
  let seq = 0;
  const { rt } = await fakeRuntime(
    {
      spawn: async (args: Record<string, unknown>) => {
        const id = `thr_w${++seq}`;
        threads.set(id, {
          id,
          status: "active",
          parentThreadId: (args.parentThreadId as string | null | undefined) ?? null,
          visibility: (args.visibility as string | undefined) ?? "hidden",
          sectionId: (args.sectionId as string | null | undefined) ?? null,
        });
        return { id };
      },
      list: async () => [],
      get: async ({ threadId }: { threadId: string }) =>
        threads.get(threadId) ?? {
          id: threadId,
          status: "idle",
          parentThreadId: null,
          visibility: "hidden",
          sectionId: null,
        },
      update: async (args: Record<string, unknown>) => {
        updates.push(args);
        const cur = threads.get(args.threadId as string);
        if (cur) {
          if (args.sectionId !== undefined) {
            cur.sectionId = args.sectionId as string | null;
          } else if (args.parentThreadId === null && cur.parentThreadId !== null) {
            cur.sectionId = threads.get(cur.parentThreadId)?.sectionId ?? null;
          }
          if (args.parentThreadId !== undefined)
            cur.parentThreadId = args.parentThreadId as string | null;
          if (args.visibility !== undefined) cur.visibility = args.visibility as string;
        }
        return {};
      },
      send: async () => ({}),
    },
    { ...models, threadSections },
  );
  rt.store.require("s").agent.frontDesk.threadId = "thr_desk";
  const { ref } = await startTask(rt, "s", brief);
  const task = rt.store.task("s", ref);
  if (!task) throw new Error("no task");
  task.placeFrom = "thr_old";
  task.threadId = null;
  task.state = "queued";
  updates.length = 0;
  await rt.spawnWorker("s", task, true);
  const spawnedId = rt.store.task("s", ref)?.threadId;
  expect(spawnedId).toBeTruthy();
  const spawned = threads.get(spawnedId as string);
  expect(spawned).toMatchObject({
    parentThreadId: null,
    visibility: "visible",
    sectionId: "sec_beta000002",
  });
  expect(updates).toContainEqual({
    threadId: spawnedId,
    parentThreadId: null,
    sectionId: "sec_beta000002",
  });
});

test("AGT-467: a replaced agent chat the user put in a section starts there, not hidden", async () => {
  const { rt, spawns } = await setup();
  rt.sdk.threads.get = (async ({ threadId }: { threadId: string }) => ({
    id: threadId,
    status: "idle",
    parentThreadId: null,
    visibility: threadId === "thr_fd_old" ? "visible" : "hidden",
    sectionId: "sec_alpha00001",
  })) as typeof rt.sdk.threads.get;
  const fd = rt.store.require("s").agent.frontDesk;
  fd.threadId = "thr_fd_old";
  await rt.forgetFrontDesk("s");
  expect(fd.prevThreadId).toBe("thr_fd_old");
  const entry = await rt.store.append("s", {
    kind: "user",
    text: "go",
    clientKey: "ck_aaaaaaaaaaaaaaab",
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
  const desk = rt.deskModel("s", null);
  const spawnDesk = (
    rt as unknown as { spawnFrontDesk: (...a: unknown[]) => Promise<void> }
  ).spawnFrontDesk.bind(rt);
  await spawnDesk("s", entry, [{ type: "text", text: "go", mentions: [] }], desk);
  expect(spawns.at(-1)).toMatchObject({ visibility: "visible", sectionId: "sec_alpha00001" });
  expect(fd.prevThreadId).toBeNull();
});
