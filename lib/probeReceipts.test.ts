// AGT-614. Exercise the durable queue, on-disk files, event reducer and real agent lock.
// The only external services here are a synthetic inbox and a fake thread host.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { pushInbox } from "./inbox.ts";
import { fixtureClassifier, fixtureTrigger } from "./probe-fixtures.ts";
import {
  approvedRunEvents,
  loadProbes,
  probeIO,
  probeRunSettled,
  saveProbes,
  setProbeApproval,
  stopAllProbes,
  sweepProbes,
} from "./probes.ts";
import { MINUTE } from "./routine-time.ts";
import { fireRoutine, saveRoutine, settleRun, sweepRoutines } from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import { recordNone } from "./send.ts";
import { revive } from "./taskLife.ts";
import { answerWorkQuestion, markRevived, stopTask } from "./tasks.ts";
import type { EventRowLike } from "./turns.ts";
import type { Task, TaskEntry } from "./types.ts";

const initial = Date.parse("2026-12-01T10:00:00Z");
const watch = probeIO.watch;
const active: Runtime[] = [];
beforeEach(() => {
  setSystemTime(new Date(initial));
  probeIO.watch = false;
});
afterEach(() => {
  for (const rt of active.splice(0)) rt.dispose();
  probeIO.watch = watch;
  setSystemTime();
});

async function world(n = 1, send = false, launch: "ok" | "lost" | "busy" = "ok") {
  const starts: string[] = [],
    calls: string[] = [],
    prompts: string[] = [];
  const events = new Map<string, EventRowLike[]>();
  const host = {
    status: "active",
    launch,
    queued: false,
    unreadable: false,
    wait: async () => {},
    stop: async () => {},
  };
  const { rt, store, root } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        status: host.status,
        projectId: "proj_personal",
        environmentId: null,
        queuedMessageCount: host.queued ? 1 : 0,
      }),
      spawn: async ({ input }: { input: { text?: string }[] }) => {
        starts.push(input.map((x) => x.text).join("\n"));
        host.status = "active";
        const id = `thr_test${starts.length}`;
        events.set(id, [
          {
            type: "client/turn/requested",
            seq: 1,
            data: { originPluginId: "agents", requestId: `req${starts.length}`, input },
          },
        ]);
        if (host.launch === "lost") throw Error("acknowledgement lost");
        return { id };
      },
      events: {
        list: async ({
          threadId,
          afterSeq,
          types,
          limit,
        }: {
          threadId: string;
          afterSeq: string;
          types?: string[];
          limit?: string;
        }) => {
          if (host.unreadable) throw Error("unavailable");
          return (events.get(threadId) ?? [])
            .filter((e) => e.seq > Number(afterSeq) && (!types || types.includes(e.type)))
            .slice(0, Number(limit ?? 100));
        },
      },
      queuedMessages: {
        list: async () =>
          host.queued
            ? [{ id: "pending", origin: "app", content: [{ type: "text", text: "Wait." }] }]
            : [],
        delete: async () => ({}),
      },
      send: async () => {
        calls.push("send");
        return { delivery: "sent" };
      },
      retry: async () => {
        calls.push("retry");
        return {};
      },
      stop: async () => {
        await host.stop();
        host.status = "idle";
      },
      wait: async () => host.wait(),
      archive: async () => ({}),
    },
    {
      providers: {
        list: async () => [],
        models: async () => ({
          models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
        }),
      },
    },
  );
  active.push(rt);
  rt.settings.classifierModel = "codex/w";
  rt.findOwnThreadByTicket = async () => (host.launch === "lost" ? undefined : null);
  fixtureClassifier(rt);
  const classify = rt.classify!;
  rt.classify = async (...args) => {
    prompts.push(args[1]);
    return classify(...args);
  };
  rt.onRoutineSettled = async (s, t) => {
    await settleRun(rt, s, t);
    await probeRunSettled(rt, s, t);
  };
  const record = () => store.require("s");
  const probe = async () => (await loadProbes(rt, "s")).probes[0]!;
  const reload = async () => {
    rt.probeStopEpoch++;
    await store.loadAll();
    return probe();
  };
  const latest = () => record().tasks.tasks.at(-1)!;
  const routine = () => record().routines.routines[0]!;
  const run = (task: Task) => record().routines.runs.find((x) => x.id === task.routine!.run)!;
  const cards = (task: Task) =>
    store
      .view("s")
      .filter(
        (e): e is TaskEntry =>
          e.kind === "task" &&
          e.task === task.ref &&
          (e.event === "stopped" || e.event === "failed"),
      );
  const stop = (task: Task, byUser = true) =>
    store.run("s", () => stopTask(rt, "s", task.ref, { byUser }));
  const add = async (i: number) => {
    await pushInbox(
      root,
      "fixture",
      JSON.stringify({ key: `event-${i}`, text: `text-${i}`, chat: "source" }),
      Date.now(),
    );
  };
  const tick = async (minutes = 1) => {
    setSystemTime(new Date(Date.now() + minutes * MINUTE));
    await sweepRoutines(rt);
    await sweepProbes(rt, Date.now(), true, true);
  };
  const turn = async (t: Task, text = "STATUS: failed\nfixture failure", state = "completed") => {
    const id = t.threadId!,
      rows = events.get(id)!;
    const scope = { kind: "turn", turnId: `turn${rows.length}` };
    rows.push({ seq: rows.length + 1, type: "turn/started", scope });
    if (state === "failed")
      rows.push({
        seq: rows.length + 1,
        type: "provider/error",
        scope,
        data: { errorInfo: { category: "network" }, message: "network" },
      });
    if (text)
      rows.push({
        seq: rows.length + 1,
        type: "item/completed",
        scope,
        data: { item: { type: "agentMessage", text } },
      });
    rows.push({ seq: rows.length + 1, type: "turn/completed", scope, data: { status: state } });
    host.status = state === "failed" ? "error" : "idle";
    await store.run("s", () => rt.processThread("s", id));
  };
  await userTurn(store);
  const saved = await saveRoutine(
    rt,
    "s",
    {
      title: "Watch",
      label: "Check fixture",
      when: { type: "hook" },
      brief: "Check the selected messages.",
      ...(send ? { sendSections: [{ section: "sec_1" }] } : {}),
      probe: {
        sources: [{ kind: "inbox", name: "fixture" }],
        trigger: fixtureTrigger,
        everyMinutes: 1,
      },
    },
    Date.now() - 4 * MINUTE,
  );
  if (!("id" in saved)) throw Error("routine not saved");
  await setProbeApproval(rt, "s", saved.id, true, "all", Date.now() - 4 * MINUTE);
  startTurn(record().agent.frontDesk, null);
  if (launch === "busy") {
    rt.liveCount = () => rt.maxWorkersFor("s");
  }
  for (let i = 1; i <= n; i++) await add(i);
  await tick(0);
  await tick();
  const t = latest(),
    p = await probe();
  expect(t.state).toBe(launch === "lost" ? "starting" : launch === "busy" ? "queued" : "running");
  expect(p.pending?.approval?.events).toHaveLength(n);
  const keys = [...p.pending!.approval!.events];
  const none = (event: string) => recordNone(rt, t.threadId!, { events: [event], reason: "skip" });
  return {
    rt,
    store,
    root,
    record,
    probe,
    reload,
    latest,
    routine,
    run,
    cards,
    stop,
    add,
    tick,
    turn,
    starts,
    calls,
    prompts,
    events,
    host,
    t,
    p,
    keys,
    none,
  };
}
type World = Awaited<ReturnType<typeof world>>;
const unfinished = "Messages left unfinished: 1 of 1.";
function legacy(w: World) {
  Reflect.deleteProperty(w.p.pending!, "tracked");
  Reflect.deleteProperty(w.t.routine!, "receipt");
}
function lostLines(w: World) {
  return w.store
    .view("s")
    .flatMap((e) => (e.kind === "notice" && e.level === "error" ? [e.text] : []));
}
async function loseTask(w: World) {
  w.record().tasks.tasks = w.record().tasks.tasks.filter((t) => t.ref !== w.t.ref);
  await w.store.saveTasks("s");
}
const missing = (n: number) =>
  `Routine «Watch» lost the record of a run. Messages left unfinished: ${n}. Ask the agent to check those chats.`;
test("[S3] red a missing task is counted once across both sweep orders and reload", async () => {
  for (const probesFirst of [true, false]) {
    const w = await world(2, true);
    await w.none(w.keys[0]!);
    await loseTask(w);
    if (probesFirst) await sweepProbes(w.rt, Date.now(), true, true);
    await w.tick(4);
    await w.reload();
    await w.tick(4);
    expect(lostLines(w)).toEqual([missing(1)]);
    expect(w.starts).toHaveLength(1);
    expect((await w.probe()).pending).toBeNull();
  }
});
test("[S3] red even a lost task with fully recorded outcomes says zero", async () => {
  const w = await world(1, true);
  await w.none(w.keys[0]!);
  await loseTask(w);
  await w.tick(4);
  expect(lostLines(w)).toEqual([missing(0)]);
});
test("[S3] red missing task after an accepted spawn with lost acknowledgement leaves a notice and never restarts", async () => {
  const w = await world(1, false, "lost");
  expect(w.t.spawnTicket).toBeTruthy();
  expect(w.run(w.t).started).toBeUndefined();
  await loseTask(w);
  w.host.launch = "ok";
  await w.reload();
  await w.tick(4);
  await w.tick(10);
  expect(w.starts).toHaveLength(1);
  expect(w.run(w.t).neverStarted).toBeUndefined();
  expect(lostLines(w)).toEqual([missing(1)]);
});
test("[S3] red append failure retries the notice, and lost save acknowledgement cannot duplicate it", async () => {
  for (const fault of ["append", "save"]) {
    const w = await world();
    await loseTask(w);
    await sweepRoutines(w.rt);
    const append = w.rt.append.bind(w.rt),
      save = w.store.saveProbesFile.bind(w.store);
    if (fault === "append")
      w.rt.append = async (s, e) => {
        if (e.kind === "notice") throw Error("log unavailable");
        return append(s, e);
      };
    else
      w.store.saveProbesFile = async () => {
        throw Error("write interrupted");
      };
    await sweepProbes(w.rt, Date.now(), true, true);
    w.rt.append = append;
    w.store.saveProbesFile = save;
    await w.tick(2);
    await w.reload();
    await w.tick(5);
    expect(lostLines(w)).toEqual([missing(1)]);
    expect(w.starts).toHaveLength(1);
  }
});
test("[S3] red unreadable outcomes on a lost record show uncertainty, never a made-up count", async () => {
  const w = await world();
  await writeFile(join(w.root, "delivery.sqlite"), "broken".repeat(40));
  await loseTask(w);
  await w.tick(4);
  await w.tick(5);
  expect(lostLines(w)).toEqual([
    "Routine «Watch» lost the record of a run. The unfinished count is unavailable. Ask the agent to check those chats.",
  ]);
  expect(w.starts).toHaveLength(1);
  expect(w.p.pending).toBeNull();
});
test("[S3] red a vanished worker has one stopped card with its count, and no extra notice", async () => {
  const w = await world(2, true);
  await w.none(w.keys[0]!);
  await w.store.run("s", () => w.rt.endGone("s", w.t, "deleted"));
  await w.reload();
  await w.tick(3);
  expect(w.cards(w.t)).toHaveLength(1);
  expect(w.cards(w.t)[0]?.text).toContain("Messages left unfinished: 1 of 2.");
  expect(lostLines(w)).toEqual([]);
  expect(w.starts).toHaveLength(1);
});
test("[S3] keep legacy lost work remains unchanged", async () => {
  const w = await world();
  legacy(w);
  await saveProbes(w.rt, "s");
  await loseTask(w);
  await w.reload();
  await w.tick(6);
  expect(lostLines(w)).toEqual([]);
  expect(w.run(w.t).status).toBe("reported");
  expect(w.starts).toHaveLength(1);
});
test("[S3] keep pruning after a failed card leaves the original count, no duplicate", async () => {
  const w = await world();
  await w.turn(w.t);
  for (let i = 1; i <= 12; i++)
    w.record().tasks.tasks.push({
      ...w.t,
      ref: `t_other${i}`,
      threadId: null,
      state: "done",
      finishedAt: new Date(Date.now() + i).toISOString(),
    });
  w.rt.pruneTasks("s");
  await w.store.saveTasks("s");
  await w.reload();
  await w.tick(5);
  expect(w.store.task("s", w.t.ref)).toBeUndefined();
  expect(w.record().tasks.tasks).toHaveLength(10);
  expect(w.cards(w.t)).toHaveLength(1);
  expect(w.cards(w.t)[0]?.text).toContain(unfinished);
  expect(lostLines(w)).toEqual([]);
});
test("[S3] keep user Stop, follow-up, then archived thread shows the count once", async () => {
  const w = await world();
  await w.stop(w.t);
  await markRevived(w.rt, "s", w.t);
  await w.store.run("s", () => w.rt.endGone("s", w.t, "archived"));
  expect(w.cards(w.t).filter((c) => /unfinished|recorded outcome/.test(c.text ?? ""))).toHaveLength(
    1,
  );
});
test("[S3] keep failed card, follow-up, then archived thread shows the count once", async () => {
  const w = await world();
  await w.turn(w.t);
  expect(w.p.pending).toBeNull();
  await markRevived(w.rt, "s", w.t);
  await w.store.run("s", () => w.rt.endGone("s", w.t, "archived"));
  expect(w.cards(w.t).filter((c) => /unfinished|recorded outcome/.test(c.text ?? ""))).toHaveLength(
    1,
  );
});
test("[S3] keep queued unlaunched task with missing run row keeps its messages", async () => {
  const w = await world(1, false, "busy");
  w.record().routines.runs = [];
  await w.store.saveRoutines("s");
  await sweepProbes(w.rt, Date.now(), true, true);
  expect(w.p.queue?.length).toBe(1);
  expect(lostLines(w)).toEqual([]);
});
test("[S3] keep queued unlaunched task with missing run row reaches a worker once free", async () => {
  const w = await world(1, false, "busy");
  w.record().routines.runs = [];
  await w.store.saveRoutines("s");
  await sweepProbes(w.rt, Date.now(), true, true);
  w.rt.liveCount = () => 0;
  await w.store.run("s", () => w.rt.drain("s"));
  await w.tick(3);
  await w.tick(5);
  await w.tick(5);
  expect(w.starts.some((x) => x.includes("text-1"))).toBe(true);
});

test("[S1] red user Stop settles before return and only newer messages in the same source run after reload", async () => {
  const w = await world();
  await w.add(2);
  await w.tick();
  expect(w.p.queue?.length).toBe(2);
  await w.stop(w.t);
  expect(w.p.pending).toBeNull();
  expect(w.run(w.t).status).toBe("skipped");
  expect(w.routine().failures).toBe(0);
  expect(w.cards(w.t).map((c) => c.text)).toEqual([unfinished]);
  expect(w.p.queue?.map((x) => x.id)).toEqual(["inbox:fixture|event-2"]);
  await w.reload();
  await w.tick();
  await w.tick();
  expect(w.starts).toHaveLength(2);
  expect(w.starts[1]).toContain("text-2");
  expect(w.starts[1]).not.toContain("text-1");
});
test("[S1] red interrupted Stop reports only missing outcomes once, with no automatic replay", async () => {
  const w = await world(2, true);
  await w.none(w.keys[0]!);
  w.host.wait = () => w.turn(w.t, "", "interrupted");
  await w.stop(w.t);
  await w.reload();
  await w.tick(5);
  await w.tick(20);
  expect(w.starts).toHaveLength(1);
  expect(w.routine().failures).toBe(0);
  expect(w.cards(w.t).map((c) => c.text)).toEqual(["Messages left unfinished: 1 of 2."]);
});
test("[S1] red stopped worker with every outcome recorded gets a zero-left line", async () => {
  const w = await world(1, true);
  await w.none(w.keys[0]!);
  await w.stop(w.t);
  expect(w.cards(w.t).map((c) => c.text)).toEqual(["All 1 messages have a recorded outcome."]);
});
test("[S1] red a stopped task saved just before a crash cannot replay on startup", async () => {
  const w = await world();
  const append = w.rt.append.bind(w.rt);
  w.rt.append = async (s, e) => {
    if (e.kind === "task" && e.event === "stopped") throw Error("power cut");
    return append(s, e);
  };
  await w.stop(w.t).catch(() => {});
  w.rt.append = append;
  const p = await w.reload();
  expect(w.latest().state).toBe("stopped");
  await sweepProbes(w.rt, Date.now(), true, true);
  await w.tick(3);
  await w.tick(5);
  expect(p.queue).toEqual([]);
  expect(p.pending).toBeNull();
  expect(w.starts).toHaveLength(1);
  expect(w.cards(w.t).map((c) => c.text)).toEqual([unfinished]);
});
test("[S1] red queued recovery of a previously started worker is a started batch", async () => {
  const w = await world();
  expect(w.run(w.t).started).toBe(true);
  w.t.handover = { brief: w.t.brief, projectId: null, environmentId: null };
  revive(w.t, { newThread: true, note: "recovery" });
  await w.store.saveTasks("s");
  await w.stop(w.t);
  expect(w.p.pending).toBeNull();
  expect(w.cards(w.t)[0]?.text).toBe(unfinished);
  await w.tick(6);
  expect(w.starts).toHaveLength(1);
});
test("[S1] red Stop while a send routine waits on a question retires its batch", async () => {
  const w = await world(1, true);
  await w.turn(w.t, "STATUS: question\nWhich?");
  expect(w.t.state).toBe("needs_you");
  expect(w.p.pending).toBeTruthy();
  await w.stop(w.t);
  expect(w.t.state).toBe("stopped");
  expect(w.p.pending).toBeNull();
  expect(w.cards(w.t)[0]?.text).toBe(unfinished);
  expect(w.routine().failures).toBe(0);
});
test("[S1] red an unreadable outcome store cannot abort Stop or claim a count", async () => {
  const w = await world();
  await writeFile(join(w.root, "delivery.sqlite"), "broken".repeat(40));
  await w.stop(w.t);
  expect(w.cards(w.t)).toHaveLength(1);
  expect(w.cards(w.t)[0]?.text).toBeUndefined();
  expect(w.p.pending).toBeNull();
});
test("[S1] keep previous-build work and an agent stop retain the ordinary cursor and retry rules", async () => {
  for (const old of [true, false]) {
    const w = await world();
    if (old) {
      legacy(w);
      await saveProbes(w.rt, "s");
      await w.store.saveTasks("s");
      await w.reload();
    }
    const t = w.latest(),
      p = await w.probe();
    await w.stop(t, old);
    expect(p.pending?.run).toBe(t.routine!.run);
    expect(w.cards(t)[0]?.text).toBeUndefined();
    await w.tick(3);
    await w.tick(4);
    expect(w.starts).toHaveLength(2);
  }
});
test("[S1] keep Stop before first launch has no count and leaves pending for normal reconciliation", async () => {
  const w = await world(1, false, "busy");
  expect(w.run(w.t).started).toBeUndefined();
  await w.stop(w.t);
  expect(w.p.pending).toBeTruthy();
  expect(w.cards(w.t)[0]?.text).toBeUndefined();
  expect(w.starts).toHaveLength(0);
});
test("[S1] keep global stop racing completion, failure or BB refusal never pins the next message", async () => {
  for (const mode of ["done", "failed", "refused"]) {
    const w = await world();
    if (mode === "refused")
      w.host.stop = async () => {
        throw Error("offline");
      };
    else w.host.wait = () => w.turn(w.t, `STATUS: ${mode}\nresult`);
    w.rt.settings.probesStopped = true;
    await stopAllProbes(w.rt);
    w.rt.settings.probesStopped = false;
    if (mode === "refused") await w.turn(w.t, "STATUS: done\nok");
    await w.add(2);
    await w.reload();
    await w.tick(2);
    await w.tick(2);
    expect(w.starts).toHaveLength(2);
    expect(w.starts[1]).toContain("text-2");
  }
});
test("[S1] keep user Stop wins a thread deletion race without pausing the routine", async () => {
  const w = await world();
  w.routine().failures = 2;
  w.host.wait = () => w.store.run("s", () => w.rt.endGone("s", w.t, "deleted"));
  await w.stop(w.t);
  expect(w.routine().failures).toBe(2);
  expect(w.routine().paused).toBeNull();
  expect(w.p.pending).toBeNull();
});
test("[S1] keep stale failed result after activation never counts a user's Stop", async () => {
  const w = await world();
  w.rt.onRoutineSettled = null;
  await w.turn(w.t);
  await w.reload();
  const t = w.latest();
  await markRevived(w.rt, "s", t);
  await w.stop(t);
  await w.tick(3);
  expect(w.routine().failures).toBe(0);
});
test("[S1] keep clean finish wins the stop race, and manual thread loss remains reported", async () => {
  const w = await world();
  w.host.wait = () => w.turn(w.t, "STATUS: done\ncomplete");
  await w.stop(w.t);
  expect(w.run(w.t).status).toBe("reported");
  expect(w.cards(w.t)).toEqual([]);
  expect(w.p.pending).toBeNull();
  const fired = await fireRoutine(w.rt, "s", w.routine().id, {
    cause: "manual",
    scheduledFor: null,
    now: Date.now() + 120 * MINUTE,
  });
  expect(fired.status).toBe("started");
  const manual = w.latest();
  await w.rt.endGone("s", manual, "deleted");
  expect(w.run(manual).status).toBe("reported");
  expect(w.routine().failures).toBe(0);
  expect(w.cards(manual)[0]?.text).not.toContain("Messages left unfinished");
});
test("[S1] red Stop during automatic recovery retires the original events", async () => {
  const w = await world();
  await w.turn(w.t, "", "failed");
  expect(w.t.recovery?.cause).toBe("transient");
  expect(approvedRunEvents(w.rt, "s", w.t)).toEqual(w.keys);
  await w.stop(w.t);
  expect(w.p.pending).toBeNull();
  await w.tick(10);
  expect(w.routine().failures).toBe(0);
  expect(w.starts).toHaveLength(1);
});
test("[S1] red only the Stop card gets the count when a late failed turn arrives", async () => {
  const w = await world();
  await w.stop(w.t);
  await w.turn(w.t);
  expect(
    w
      .cards(w.t)
      .filter((e) => e.text?.includes(unfinished))
      .map((e) => e.event),
  ).toEqual(["stopped"]);
});
test("[S1] keep refused user Stop on a waiting question leaves no intent flag and keeps recovery", async () => {
  const w = await world(1, true);
  await w.turn(w.t, "STATUS: question\nWhich?");
  w.host.stop = async () => {
    throw Error("offline");
  };
  await w.stop(w.t).catch(() => {});
  w.host.stop = async () => {};
  expect(w.t.stoppedByPlugin).toBe(false);
  expect(w.t.stoppedBy).toBeUndefined();
  await markRevived(w.rt, "s", w.t);
  await w.turn(w.t, "", "failed");
  expect(w.t.recovery?.cause).toBe("transient");
  expect(w.routine().failures).toBe(0);
});
test("[S1] keep refused user Stop on a waiting question still recovers after a real user answer", async () => {
  const w = await world(1, true);
  await w.turn(w.t, "STATUS: question\nWhich?");
  w.host.stop = async () => {
    throw Error("offline");
  };
  await w.stop(w.t).catch(() => {});
  w.host.stop = async () => {};
  await w.store.run("s", () =>
    answerWorkQuestion(w.rt, "s", w.t, "The first.", { fromUser: true }),
  );
  expect(w.t.state).toBe("running");
  expect(w.t.stoppedByPlugin).toBe(false);
  await w.turn(w.t, "", "failed");
  expect(w.t.recovery?.cause).toBe("transient");
  expect(w.routine().failures).toBe(0);
});
