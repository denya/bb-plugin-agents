// Tests only: a small world of threads, one case routine (agent "s") and a second
// agent ("w") whose work may hold a case's thread. All data is made up.
import { caseDispatch, driveCase, saveCaseFact } from "./caseDelivery.ts";
import { type CaseState, type Journal, transaction } from "./caseJournal.ts";
import { fakeRuntime } from "./fakes.ts";
import { scopeHashOf } from "./routines.ts";
import { Runtime } from "./runtime.ts";
import { emptyFrontDesk, newAgentJson } from "./store.ts";
import type { EventRowLike } from "./turns.ts";
import type { Routine, Task } from "./types.ts";

export const HANDLE = "ivan_testov";
export const TITLE = `[Case] Ivan Testov @${HANDLE}`;
export interface FakeThread {
  id: string;
  title: string;
  sectionId: string | null;
  projectId: string;
  environmentId: string;
  visibility: string;
  status: string;
  parentThreadId: string | null;
  originPluginId: string | null;
  archivedAt: number | null;
  deletedAt: number | null;
  queuedMessageCount: number;
  providerId: string;
  mode: string;
}
type Input = { text?: string }[];

export async function caseWorld() {
  const threads = new Map<string, FakeThread>();
  const rows: Record<string, EventRowLike[]> = {};
  const sends: { thread: string; text: string }[] = [];
  const envs: Record<string, { hostId: string; status: string }> = {
    env: { hostId: "host_1", status: "ready" },
    env2: { hostId: "host_1", status: "ready" },
  };
  const sections = [
    { id: "sec", name: "Cases" },
    { id: "sec2", name: "Done cases" },
    { id: "other", name: "Other" },
  ];
  const metadata: { threadId: string; metadata: Record<string, unknown> }[] = [];
  /** What a sent message does: a whole turn, nothing yet, or an error. */
  const on = {
    send: "answer" as "answer" | "silent" | "limit" | "refuse",
    blocked: "",
    /** AGT-572: how BB answers the opening of a case's thread. */
    open: "ok" as "ok" | "lost" | "refuse" | "no environment",
  };
  const spawns: Record<string, unknown>[] = [];
  let turns = 0;
  const add = (id: string, patch: Partial<FakeThread> = {}) => {
    const t: FakeThread = {
      id,
      title: TITLE,
      sectionId: "sec",
      projectId: "project",
      environmentId: "env",
      visibility: "visible",
      status: "idle",
      parentThreadId: null,
      originPluginId: null,
      archivedAt: null,
      deletedAt: null,
      queuedMessageCount: 0,
      providerId: "first",
      mode: "auto",
      ...patch,
    };
    threads.set(id, t);
    rows[id] ??= [];
    return t;
  };
  const push = (id: string, type: string, turnId: string | null, data: unknown) =>
    rows[id]!.push({
      type,
      seq: rows[id]!.length + 1,
      createdAt: Date.now(),
      ...(turnId ? { scope: { kind: "turn", turnId } } : {}),
      data,
    } as EventRowLike);
  const turn = (
    id: string,
    input: Input,
    how: "answer" | "limit" = "answer",
    origin = "agents",
  ) => {
    const turnId = `turn${++turns}`;
    push(id, "client/turn/requested", null, {
      originPluginId: origin || null,
      input,
      requestId: `req${turns}`,
    });
    push(id, "turn/started", turnId, {});
    if (how === "limit") {
      push(id, "turn/completed", turnId, {
        status: "failed",
        error: "You've hit your weekly limit · resets Dec 16 at 3am (Europe/Madrid)",
      });
    } else {
      push(id, "item/completed", turnId, {
        item: { type: "agentMessage", text: "STATUS: done\nNoted in the case." },
      });
      push(id, "turn/completed", turnId, { status: "completed" });
    }
    return turnId;
  };
  /** What the plugin's own dispatch hook says of each message, as BB asks it. */
  const decisions: string[] = [];
  const dispatch = async (id: string, input: Input, model: string) => {
    const t = threads.get(id)!;
    const d = await caseDispatch(world.rt, {
      originPluginId: "agents",
      queuedMessages: [],
      input: { text: input.map((i) => i.text ?? "").join("\n"), blocks: [] },
      attempt: "start-turn",
      thread: { ...t },
      environment: null,
      requestedExecution: { permissionMode: t.mode, providerId: t.providerId, model },
    } as never);
    decisions.push(d?.action ?? "proceed");
    return d?.action !== "reject";
  };
  const world = {} as { rt: Runtime };
  const missing = () => Object.assign(new Error("not found"), { status: 404 });
  const { rt, store, root } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => {
        const t = threads.get(threadId);
        if (!t) throw missing();
        return { ...t };
      },
      update: async ({ threadId, ...patch }: { threadId: string } & Partial<FakeThread>) =>
        Object.assign(threads.get(threadId)!, patch),
      stop: async () => ({}),
      list: async (a: { sectionId?: string; archived?: boolean; offset?: number }) =>
        [...threads.values()]
          .filter((t) => t.sectionId === a.sectionId && !!t.archivedAt === !!a.archived)
          .slice(a.offset ?? 0),
      defaultExecutionOptions: async ({ threadId }: { threadId: string }) => ({
        model: threads.get(threadId)?.providerId === "second" ? "two" : "one",
        permissionMode: threads.get(threadId)?.mode,
        reasoningLevel: "medium",
      }),
      events: {
        list: async (a: { threadId: string; afterSeq?: string; order?: string }) =>
          a.order === "desc"
            ? rows[a.threadId]?.slice(-1)
            : rows[a.threadId]?.filter((r) => r.seq > Number(a.afterSeq ?? 0)),
      },
      queuedMessages: { list: async () => [] },
      interactions: { list: async () => [] },
      spawn: async (a: {
        input: Input;
        pluginMetadata: Record<string, unknown>;
        title: string;
        sectionId: string;
        projectId: string;
        visibility: string;
        permissionMode: string;
      }) => {
        // BB's own rule: a thread starts with a message.
        if (!a.input.length) throw Object.assign(new Error("empty input"), { status: 400 });
        const id = `thr_new${threads.size}`;
        if (a.pluginMetadata.role === "case-root") {
          if (on.open === "refuse") throw Object.assign(new Error("refused"), { status: 422 });
          spawns.push(a);
          add(id, {
            originPluginId: "agents",
            title: a.title,
            sectionId: a.sectionId,
            projectId: a.projectId,
            visibility: a.visibility,
            mode: a.permissionMode,
            environmentId: on.open === "no environment" ? "" : "env",
          });
          metadata.push({ threadId: id, metadata: a.pluginMetadata });
          turn(id, a.input);
          if (on.open === "lost") throw new Error("socket hang up");
          return { id };
        }
        add(id, { providerId: "second", originPluginId: "agents", title: a.title });
        metadata.push({ threadId: id, metadata: a.pluginMetadata });
        sends.push({ thread: id, text: a.input.map((i) => i.text ?? "").join("\n") });
        if (await dispatch(id, a.input, "two")) turn(id, a.input);
        return { id };
      },
      send: async ({ threadId, input }: { threadId: string; input: Input }) => {
        if (on.send === "refuse") throw Object.assign(new Error("refused"), { status: 409 });
        sends.push({ thread: threadId, text: input.map((i) => i.text ?? "").join("\n") });
        const model = threads.get(threadId)?.providerId === "second" ? "two" : "one";
        if ((await dispatch(threadId, input, model)) && on.send !== "silent")
          turn(threadId, input, on.send);
        return { delivery: "queued", queuedMessage: { id: "q" } };
      },
    },
    {
      threadSections: { list: async () => sections },
      environments: {
        get: async ({ environmentId }: { environmentId: string }) => envs[environmentId],
      },
      providers: {
        list: async () =>
          ["first", "second"].map((id) => ({
            id,
            available: true,
            capabilities: { permissionModes: ["auto", "full", "accept-edits"] },
          })),
        models: async () => ({ models: [{ model: "one" }, { model: "two" }] }),
      },
      plugins: {
        experimental_discoverRpc: async () => ["first", "second"].map((pluginId) => ({ pluginId })),
        callRpc: async ({ pluginId, method }: { pluginId: string; method: string }) =>
          method.endsWith("listResources")
            ? {
                resources: [
                  {
                    id: "r",
                    providerId: pluginId,
                    scope: { kind: "host", hostId: "host_1" },
                    accountKey: "acct",
                  },
                ],
              }
            : {
                observedAt: Date.now(),
                usage: {
                  status: "ok",
                  windows: [
                    {
                      id: "week",
                      usedPercent: on.blocked === pluginId ? 100 : 10,
                      resetsAt: new Date(Date.now() + 3600000).toISOString(),
                    },
                  ],
                },
              },
      },
    },
  );
  world.rt = rt;
  rt.settings.fallbackChain = "first/one,second/two";
  rt.ownThreadMetadata = async () => metadata;
  await store.create(
    { ...newAgentJson({ slug: "w", name: "Worker" }), frontDesk: emptyFrontDesk() },
    "",
  );
  const routine = {
    id: "routine",
    title: "Cases",
    rev: 1,
    action: { brief: "[Case update] «Cases» «Done cases»" },
    trigger: {},
    paused: null,
    authorised: [],
  } as unknown as Routine;
  routine.scopeHash = scopeHashOf(routine);
  store.require("s").routines.routines.push(routine);
  const base = {
    revision: 1,
    provider: "first",
    model: "one",
    modelLabel: "One",
    where: { mode: "scratch" },
    eventCursor: 0,
    authorised: [],
    sources: [],
    attachments: [],
    brief: "the work",
    lastInstruction: null,
    result: null,
    needsYou: null,
    wake: false,
    createdAt: new Date().toISOString(),
  };
  const run = {
    ...base,
    ref: "t_run001",
    threadId: "thr_run",
    state: "running",
    title: "Run",
    routine: { id: routine.id, rev: 1, run: "run", report: "when-something" },
  } as unknown as Task;
  store.require("s").tasks.tasks.push(run);
  rt.roles.set("thr_run", { slug: "s", role: "worker", ref: run.ref });
  add("thr_run", { originPluginId: "agents", title: "Run", sectionId: null });

  /** Work of agent "w" whose current thread is `id`. */
  const work = (id: string, patch: Partial<Task> = {}, thread: Partial<FakeThread> = {}) => {
    const ref = `t_${id.slice(4).padEnd(6, "0").slice(0, 6)}`;
    const task = {
      ...base,
      ref,
      threadId: id,
      state: "done",
      title: "Case",
      ...patch,
    } as unknown as Task;
    store.require("w").tasks.tasks.push(task);
    rt.roles.set(id, { slug: "w", role: "worker", ref });
    add(id, { originPluginId: "agents", parentThreadId: "thr_desk", ...thread });
    return task;
  };
  let event = 0;
  const fact = (candidates: string[], over: Record<string, unknown> = {}) => {
    event++;
    return {
      caseKey: "case-0001",
      section: "sec",
      source: "archive",
      event: `10|${event}`,
      version: "1",
      text: `[Case update] fact-${event}`,
      candidates,
      handles: [`@${HANDLE}`],
      ...over,
    };
  };
  const save = (candidates: string[], over: Record<string, unknown> = {}) =>
    saveCaseFact(rt, "s", run, fact(candidates, over));
  const journal = <T>(fn: (j: Journal) => T) => transaction(root, fn);
  const key = () => journal((j) => Object.keys(j.cases)[0]!);
  const state = (): CaseState => journal((j) => Object.values(j.cases)[0]!);
  let current = rt;
  return {
    rt,
    store,
    root,
    threads,
    rows,
    sends,
    spawns,
    decisions,
    envs,
    sections,
    metadata,
    on,
    run,
    routine,
    add,
    turn,
    work,
    fact,
    save,
    journal,
    key,
    state,
    drive: () => driveCase(current, key()),
    /** The same files, a new plugin instance. */
    restart: () => {
      current = new Runtime(rt.bb, store, rt.roles, rt.settings);
      current.ownThreadMetadata = rt.ownThreadMetadata;
      current.primaryHostId = rt.primaryHostId;
      return current;
    },
    /** Skips a wait written in the journal. */
    later: () =>
      journal((j) => {
        for (const c of Object.values(j.cases)) {
          c.due = 0;
          c.checked = 0;
          if (c.flight) c.flight.at -= 600000;
        }
      }),
    notices: (slug = "s") =>
      store.view(slug).flatMap((e) => (e.kind === "notice" ? [`${e.text}`] : [])),
    results: (slug = "w") =>
      store
        .view(slug)
        .filter((e) => e.kind === "task" && ["result", "failed", "review"].includes(e.event)),
  };
}
export type CaseWorld = Awaited<ReturnType<typeof caseWorld>>;
