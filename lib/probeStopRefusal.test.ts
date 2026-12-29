import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { pushInbox } from "./inbox.ts";
import { fixtureClassifier, fixtureTrigger } from "./probe-fixtures.ts";
import {
  loadProbes,
  probeIO,
  probeRunSettled,
  setProbeApproval,
  stopAllProbes,
  sweepProbes,
} from "./probes.ts";
import { saveRoutine, settleRun, sweepRoutines } from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import { startTask, stopTask } from "./tasks.ts";
import type { EventRowLike } from "./turns.ts";
import type { Task } from "./types.ts";

const watch = probeIO.watch;
let runtime: Runtime;
beforeEach(() => {
  setSystemTime(new Date("2026-12-01T10:00:00Z"));
  probeIO.watch = false;
});
afterEach(() => {
  runtime?.dispose();
  probeIO.watch = watch;
  setSystemTime();
});

const flags = (task: Task) => [task.stoppedByPlugin, task.stoppedBy];

async function worker(manual = false) {
  const events: EventRowLike[] = [];
  const host = { status: "active", stop: async () => {}, wait: async () => {}, starts: 0 };
  const { rt, store } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: host.status,
        projectId: "proj_personal",
        environmentId: null,
        queuedMessageCount: 0,
      }),
      spawn: async () => {
        host.status = "active";
        return { id: `thr_worker${++host.starts}` };
      },
      events: {
        list: async ({ threadId, afterSeq = 0 }: { threadId: string; afterSeq?: number }) =>
          threadId === "thr_worker1" ? events.filter((e) => e.seq > afterSeq) : [],
      },
      queuedMessages: { list: async () => [] },
      stop: async () => {
        await host.stop();
        host.status = "idle";
      },
      wait: () => host.wait(),
    },
    {
      providers: {
        list: async () =>
          ["claude-code", "codex"].map((id) => ({
            id,
            available: true,
            capabilities: { permissionModes: ["auto", "full"] },
          })),
        models: async () => ({
          models: [{ id: "w", model: "w", displayName: "W", isDefault: true, sessionOptions: [] }],
        }),
      },
    },
  );
  runtime = rt;
  await userTurn(store);
  const work = { title: "Check", brief: "Check the fixture." };
  if (manual) {
    await startTask(rt, "s", { ...work, kind: "text", where: { mode: "scratch" } });
  } else {
    rt.settings.classifierModel = "codex/w";
    rt.onRoutineSettled = async (slug, task) => {
      await settleRun(rt, slug, task);
      await probeRunSettled(rt, slug, task);
    };
    fixtureClassifier(rt);
    const at = Date.now() - 240_000;
    const saved = await saveRoutine(
      rt,
      "s",
      {
        ...work,
        label: "Watch",
        when: { type: "hook" },
        probe: {
          trigger: fixtureTrigger,
          sources: [{ kind: "inbox", name: "fixture" }],
          everyMinutes: 1,
        },
      },
      at,
    );
    if (!("id" in saved)) throw Error("routine not saved");
    await setProbeApproval(rt, "s", saved.id, true, "all", at);
    startTurn(store.require("s").agent.frontDesk, null);
    await pushInbox(
      store.root,
      "fixture",
      JSON.stringify({ key: "item", text: "body" }),
      Date.now(),
    );
    for (const now of [Date.now(), Date.now() + 60_000]) {
      setSystemTime(new Date(now));
      await sweepRoutines(rt);
      await sweepProbes(rt, now, true, true);
    }
  }
  const task = store.require("s").tasks.tasks[0]!;
  expect(task.state).toBe("running");
  if (manual) expect(task.routine).toBeFalsy();
  else expect(task.routine?.receipt?.events).toHaveLength(1);
  const stop = (byUser = true) => store.run("s", () => stopTask(rt, "s", task.ref, { byUser }));
  const refuse = async () => {
    host.stop = async () => {
      throw Error("refused");
    };
    await expect(stop()).rejects.toThrow("refused");
    expect(rt.hasUserProbeStop(task)).toBe(false);
  };
  const reload = async () => {
    await store.loadAll();
    const saved = store.task("s", task.ref)!;
    expect(saved).not.toBe(task);
    return saved;
  };
  const cards = () =>
    store
      .view("s")
      .filter((e) => e.kind === "task" && e.task === task.ref && e.event === "stopped");
  return { rt, store, host, task, stop, refuse, reload, cards, events };
}

test("[S1] red refused user Stop restores both flags in memory and on disk", async () => {
  const w = await worker();
  expect(flags(w.task)).toEqual([false, undefined]);
  const { threadId, revision } = w.task;
  await w.refuse();
  const saved = await w.reload();
  expect(saved).toMatchObject({ state: "running", threadId, revision });
  expect(saved.routine?.receipt).toEqual(w.task.routine?.receipt);
  expect(saved.routine?.receipt?.events).toHaveLength(1);
  expect(saved.routine?.receipt?.stopRevision).toBeUndefined();
  expect(w.cards()).toHaveLength(0);
  expect(w.host.starts).toBe(1);
  expect([flags(w.task), flags(saved)]).toEqual([
    [false, undefined],
    [false, undefined],
  ]);
});

test("[S1] red refusal preserves a plugin stop in flight without attributing it to the user", async () => {
  const w = await worker();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  w.host.wait = () => {
    entered.resolve();
    return release.promise;
  };
  const plugin = w.stop(false);
  await entered.promise;
  try {
    expect(flags(w.task)).toEqual([true, undefined]);
    await w.refuse();
    expect(flags(w.task)).toEqual([true, undefined]);
  } finally {
    release.resolve();
    await plugin;
  }
  const saved = await w.reload();
  expect(saved.state).toBe("stopped");
  expect(saved.routine?.receipt?.stopRevision).toBeUndefined();
  expect(w.cards()).toHaveLength(1);
  expect(flags(saved)).toEqual([false, undefined]);
});

test("[S1] keep a refusal preserves both previously set flags across reload", async () => {
  const w = await worker();
  w.task.stoppedByPlugin = true;
  w.task.stoppedBy = "user";
  await w.store.saveTasks("s");
  await w.refuse();
  expect(flags(await w.reload())).toEqual([true, "user"]);
});

test("[S1] keep accepted user Stop commits the receipt and settles once", async () => {
  const w = await worker();
  await w.stop();
  const saved = await w.reload();
  expect(saved.state).toBe("stopped");
  expect(flags(saved)).toEqual([false, "user"]);
  expect(saved.routine?.receipt?.stopRevision).toBe(saved.revision);
  expect(w.store.require("s").routines.runs[0]?.status).toBe("skipped");
  expect((await loadProbes(w.rt, "s")).probes[0]?.pending).toBeNull();
  expect(w.cards()).toHaveLength(1);
});

test("[S1] keep a missing thread still commits the user Stop", async () => {
  const w = await worker();
  w.host.stop = async () => {
    throw Object.assign(Error("missing"), { status: 404 });
  };
  await w.stop();
  const saved = await w.reload();
  expect(saved.state).toBe("stopped");
  expect(saved.routine?.receipt?.stopRevision).toBe(saved.revision);
  expect(flags(saved)).toEqual([false, "user"]);
  expect(w.cards()).toHaveLength(1);
});

test("[S1] keep refusal at a probe question still rolls back", async () => {
  const w = await worker();
  w.task.state = "needs_you";
  w.task.needsYou = { type: "question", text: "Which?", interactionId: null };
  await w.store.saveTasks("s");
  await w.refuse();
  const saved = await w.reload();
  expect(saved.state).toBe("needs_you");
  expect(flags(saved)).toEqual([false, undefined]);
});

test("[S1] keep refused global stop retains its stop flag and no user receipt", async () => {
  const w = await worker();
  w.rt.settings.probesStopped = true;
  w.host.stop = async () => {
    throw Error("refused");
  };
  expect(await stopAllProbes(w.rt)).toBe(1);
  const saved = await w.reload();
  expect(saved.state).toBe("running");
  expect(flags(saved)).toEqual([true, undefined]);
  expect(saved.routine?.receipt?.stopRevision).toBeUndefined();
  expect(w.rt.settings.probesStopped).toBe(true);
});

test("[S1] keep a refused manual Stop still leaves the user stop flags set", async () => {
  const w = await worker(true);
  await w.refuse();
  const saved = await w.reload();
  expect(saved.state).toBe("running");
  expect(flags(saved)).toEqual([true, "user"]);
});

test("[S1] keep a probe without a receipt follows the existing refusal path", async () => {
  const w = await worker();
  delete w.task.routine!.receipt;
  await w.store.saveTasks("s");
  await w.refuse();
  const saved = await w.reload();
  expect(saved.state).toBe("running");
  expect(flags(saved)).toEqual([true, "user"]);
});

test("[S1] keep a starting worker with a thread stays outside the running rollback", async () => {
  const w = await worker();
  w.task.state = "starting";
  await w.store.saveTasks("s");
  await w.refuse();
  const saved = await w.reload();
  expect(saved.state).toBe("starting");
  expect(flags(saved)).toEqual([true, "user"]);
});

async function providerMove(w: Awaited<ReturnType<typeof worker>>) {
  const task = await w.reload();
  expect(task.provider).toBe("claude-code");
  w.rt.settings.fallbackChain = "claude-code/w, codex/w";
  w.host.status = "error";
  w.host.stop = async () => {};
  const scope = { kind: "turn", turnId: "turn" };
  w.events.push(
    { seq: 1, type: "turn/started", scope },
    {
      seq: 2,
      type: "provider/error",
      scope,
      data: { errorInfo: { category: "rate-limit" }, message: "limit" },
    },
    { seq: 3, type: "turn/completed", scope, data: { status: "failed" } },
  );
  await w.store.run("s", async () => {
    await w.rt.processThread("s", task.threadId!);
    await w.rt.decideLimits("s", Date.now() + w.rt.limitDecideMs);
  });
  expect([task.state, task.provider, task.threadId]).toEqual(["running", "codex", "thr_worker2"]);
  expect(task.routine?.receipt).toEqual(w.task.routine?.receipt);
  expect(flags(task)).toEqual([false, undefined]);
  expect(w.cards()).toHaveLength(0);
}

test("[S1] keep a provider limit moves running work with its receipt", async () => {
  await providerMove(await worker());
});

test("[S1] red refused Stop leaves a later provider move available after reload", async () => {
  const w = await worker();
  await w.refuse();
  await providerMove(w);
});
