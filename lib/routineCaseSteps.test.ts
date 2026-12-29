import { afterEach, expect, setSystemTime, test } from "bun:test";
import { saveCaseFact } from "./caseDelivery.ts";
import { NO_BINDING, transaction } from "./caseJournal.ts";
import { caseProblem, caseStep } from "./caseSteps.ts";
import { fakeRuntime } from "./fakes.ts";
import { sha256 } from "./ids.ts";
import { scopeHashOf } from "./routines.ts";
import { Runtime } from "./runtime.ts";
import type { PublicEntry, Routine, Task } from "./types.ts";
import type { runPrompt } from "./verify.ts";

afterEach(() => setSystemTime());
const account = "archive-a";
const evidence = "Question and verified supporting facts";
const approved = {
  caseKey: "sample-01",
  source: account,
  event: "10|1",
  version: "0",
  text: "[Case update] test",
  section: "sec",
  project: "test",
  thread: null,
  local: true,
};
const ids = ["claude-code", "antigravity-plus", "codex"];
const models = ["claude-fable-5-2", "gemini-4-neon", "gpt-6.3-astra"];
async function setup(blocked = 2) {
  const calls: string[] = [];
  const { rt, store } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        providerId: "codex",
        environmentId: "env",
        projectId: "test",
        sectionId: "sec",
        visibility: "visible",
        status: "idle",
      }),
      defaultExecutionOptions: async () => ({
        model: models[2],
        permissionMode: "auto",
        reasoningLevel: "medium",
      }),
      spawn: async () => {
        throw new Error("no real executor in fixtures");
      },
    },
    {
      environments: { get: async () => ({ hostId: "host_1", status: "ready" }) },
      threadSections: { list: async () => [{ id: "sec", name: "Cases" }] },
      providers: {
        list: async () =>
          ids.map((id) => ({
            id,
            available: true,
            capabilities: { permissionModes: ["auto", "accept-edits"] },
          })),
        models: async () => ({ models: models.map((model) => ({ model, id: model })) }),
      },
      plugins: {
        experimental_discoverRpc: async () => ids.map((pluginId) => ({ pluginId })),
        callRpc: async ({ pluginId, method }: { pluginId: string; method: string }) =>
          method.endsWith("listResources")
            ? {
                resources: [
                  {
                    id: "res",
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
                      usedPercent: ids.indexOf(pluginId) < blocked ? 100 : 10,
                      resetsAt: new Date(Date.now() + 3600000).toISOString(),
                    },
                  ],
                },
              },
      },
    },
  );
  rt.settings.fallbackChain = ids.map((p, i) => `${p}/${models[i]}`).join(",");
  const r = {
    id: "routine",
    rev: 1,
    action: { brief: "[Case update] «Cases»" },
    trigger: {},
    paused: null,
    authorised: [],
  } as unknown as Routine;
  r.scopeHash = scopeHashOf(r);
  store.require("s").routines.routines.push(r);
  const t = {
    ref: "t_abcdef",
    revision: 1,
    threadId: "worker",
    state: "running",
    title: "Routine",
    provider: "codex",
    model: models[2],
    where: { mode: "scratch" },
    routine: { id: r.id, rev: 1, run: "run", report: "when-something" },
    eventCursor: 0,
    authorised: [],
    sources: [],
    attachments: [],
    brief: "case",
    createdAt: new Date().toISOString(),
  } as unknown as Task;
  store.require("s").tasks.tasks.push(t);
  rt.roles.set("worker", { slug: "s", role: "worker", ref: t.ref });
  const register = async (step = "draft", input = evidence, event = approved.event) => {
    const out = await saveCaseFact(rt, "s", t, {
      ...approved,
      event,
      steps: [{ step, input: sha256(input), preferred: "claude-code/claude-fable-5-2" }],
    });
    return out.steps![0]!;
  };
  const runner: typeof runPrompt = async (_rt, prompt, _title, pick) => {
    calls.push(pick!.model);
    return {
      text: JSON.stringify({
        input: prompt.match(/"input":"([a-f0-9]+)"/)?.[1],
        status: "complete",
        result: "reviewed all inputs",
      }),
      executor: "reviewer",
      model: pick!.model,
      ms: 2,
    };
  };
  const act = (data: unknown, run = runner, runtime = rt) =>
    caseStep(runtime, "worker", t, data, run);
  return { rt, t, register, act, calls, runner };
}
const live = (n: number, slot = "") => ({
  account,
  chat: "10",
  observed: Date.now() - 100 + n,
  slot,
  journal: sha256("journal"),
  current: true,
  answered: false,
  reacted: false,
});
const plan = { decision: "write", before: "", expected: "Verified draft" };
test("four arrivals over three runs: owner answers supersede pending drafts, including 19 minutes before the report", async () => {
  const w = await setup();
  for (const [i, time] of ["11:25:05", "11:29:35", "12:02:55"].entries()) {
    setSystemTime(new Date(`2026-12-15T${time}+01:00`));
    w.t.routine!.run = `run${i}`;
    for (const event of i === 0 ? ["10|1", "10|2"] : [`10|${i + 2}`]) {
      const id = await w.register("draft", evidence, event);
      const answeredAt = Date.parse(`2026-12-15T${["11:25:00", "11:29:00", "11:43:55"][i]}+01:00`);
      const out = await w.act({
        id,
        phase: "prepare",
        live: { ...live(1), answered: answeredAt < Date.now() },
        evidence,
      });
      expect(out).toMatchObject({ state: "confirmed", receipt: { kind: "answered" } });
    }
    expect(caseProblem(w.rt, "s", w.t)).toBeNull();
  }
  expect(w.calls).toEqual([]);
});
test("no permanent thread: blocked writers skipped, verified Astra draft survives restart and repeated event", async () => {
  const w = await setup();
  const id = await w.register();
  expect(await w.act({ id, phase: "prepare", live: live(1), evidence })).toMatchObject({
    state: "prepare-here",
    model: "codex/gpt-6.3-astra",
  });
  expect(await w.act({ id, phase: "write", live: live(2), plan })).toMatchObject({
    state: "write",
  });
  expect(caseProblem(w.rt, "s", w.t)).toContain("read-back");
  const restarted = new Runtime(w.rt.bb, w.rt.store, w.rt.roles, w.rt.settings);
  expect(
    await w.act({ id, phase: "readback", live: live(3, "wrong") }, w.runner, restarted),
  ).toMatchObject({ state: "reconcile" });
  await expect(
    w.act({ id, phase: "readback", live: { ...live(4, plan.expected), account: "other" } }),
  ).rejects.toThrow("original account");
  expect(
    await w.act({ id, phase: "readback", live: live(5, plan.expected) }, w.runner, restarted),
  ).toMatchObject({ state: "confirmed", receipt: { kind: "saved" } });
  expect(await w.register()).toBe(id);
  expect(await w.act({ id, phase: "prepare", live: live(6), evidence })).toMatchObject({
    state: "confirmed",
  });
  expect(w.calls).toEqual([]);
  expect(caseProblem(restarted, "s", w.t)).toBeNull();
});
test("answer, reaction, slot and journal races cannot authorize a write", async () => {
  for (const delta of [
    { answered: true },
    { reacted: true },
    { slot: "owner edit" },
    { journal: sha256("changed") },
  ]) {
    const w = await setup();
    const id = await w.register();
    await w.act({ id, phase: "prepare", live: live(1), evidence });
    const result = await w.act({ id, phase: "write", plan, live: { ...live(2), ...delta } });
    expect(result.state).toBe(
      "answered" in delta || "reacted" in delta ? "confirmed" : "reconcile",
    );
  }
});
test("independent versioned receipt for eight originals, one executor and no repeat on replay", async () => {
  const w = await setup();
  const inputs = Array.from({ length: 8 }, (_, i) => sha256(String(i))).join("\n");
  const id = await w.register("validate", inputs);
  const cmd = { id, phase: "run", evidence: inputs };
  await Promise.all([w.act(cmd), w.act(cmd)]);
  expect(w.calls).toEqual([models[2]!]);
  expect(await w.act(cmd)).toMatchObject({
    state: "confirmed",
    receipt: { kind: "checked", executor: "reviewer" },
  });
  expect(caseProblem(w.rt, "s", w.t)).toBeNull();
  await w.register("validate", `${inputs}changed`);
  expect(caseProblem(w.rt, "s", w.t)).toContain("validate");
});
test("a denial after admission only moves the nested step, no quota or self-validation stays pending", async () => {
  const w = await setup(0);
  const id = await w.register("extract");
  const run: typeof runPrompt = async (...args) =>
    args[3]?.provider === "claude-code"
      ? {
          outage: "limit",
          limit: { kind: "limit", scope: "account", resetsAtMs: null },
          ms: 1,
          model: "first",
        }
      : w.runner(...args);
  expect(await w.act({ id, phase: "run", evidence }, run)).toMatchObject({ state: "confirmed" });
  expect(w.calls).toEqual([models[1]!]);
  const offline = await setup(3);
  expect(
    await offline.act({ id: await offline.register("validate"), phase: "run", evidence }),
  ).toMatchObject({ state: "pending", due: expect.any(Number) });
  const self = await setup();
  const sid = await self.register("validate");
  await self.act({ id: sid, phase: "run", evidence }, async () => ({
    executor: "worker",
    model: "self",
    ms: 1,
    text: JSON.stringify({ input: sha256(evidence), result: "ok", status: "complete" }),
  }));
  // The worker's own word is no answer: it never becomes a receipt.
  const own = transaction(self.rt.store.root, (j) => j.steps![sid]!);
  expect(own.receipt).toBeUndefined();
  expect(own.insufficient?.cause).toBe("answer");
});
test("done and quiet are rejected without the mandatory step, and local and routed paths exclude each other", async () => {
  for (const status of ["done", "nothing"]) {
    const w = await setup();
    await w.register();
    await expect(
      saveCaseFact(w.rt, "s", w.t, { ...approved, thread: "thr_target", local: false }),
    ).rejects.toThrow("different delivery path");
    const scope = { kind: "turn", turnId: "turn" };
    Object.assign(w.rt.sdk.threads.events, {
      list: async () => [
        { scope, type: "turn/started", seq: 1 },
        {
          scope,
          type: "item/completed",
          seq: 2,
          data: { item: { type: "agentMessage", text: `STATUS: ${status}\nAll done` } },
        },
        { scope, type: "turn/completed", seq: 3, data: { status: "completed" } },
      ],
    });
    await w.rt.processThread("s", "worker");
    expect(w.t.state).not.toBe("done");
    expect(w.t.routine?.quiet).not.toBe(true);
  }
});

test("bound case thread alone runs the registered step and a queued turn is not proof", async () => {
  const w = await setup();
  const { driveCase } = await import("./caseDelivery.ts");
  const { keyFor } = await import("./caseJournal.ts");
  const key = keyFor("test", "sample-01");
  const rows: unknown[] = [];
  Object.assign(w.rt.sdk.threads.events, { list: async () => rows });
  Object.assign(w.rt.sdk.threads, {
    send: async ({ input }: { input: unknown[] }) => {
      const scope = { kind: "turn", turnId: "routed" };
      rows.push(
        {
          seq: 1,
          type: "client/turn/requested",
          data: { originPluginId: "agents", input, requestId: "req" },
        },
        { seq: 2, type: "turn/started", scope },
        {
          seq: 3,
          type: "item/completed",
          scope,
          data: { item: { type: "agentMessage", text: "Done" } },
        },
        { seq: 4, type: "turn/completed", scope, data: { status: "completed" } },
      );
      return { delivery: "queued", queuedMessage: { id: "q" } };
    },
  });
  await saveCaseFact(w.rt, "s", w.t, {
    ...approved,
    local: false,
    thread: "thr_target",
    steps: [{ step: "validate", evidence, input: sha256(evidence) }],
  });
  const snapshot = () => transaction(w.rt.store.root, (j) => j.cases[key]!);
  const id = snapshot().pending[0]!.steps![0]!;
  await driveCase(w.rt, key);
  expect(snapshot().flight?.phase).toBe("queued");
  // Not confirmed yet, and still no reason to hold the run that handed it over (AGT-596).
  expect(snapshot().done ?? []).toHaveLength(0);
  expect(caseProblem(w.rt, "s", w.t)).toBeNull();
  await expect(w.act({ id, phase: "run", evidence })).rejects.toThrow();
  const result = await caseStep(w.rt, "thr_target", undefined, { id, phase: "run" }, w.runner);
  expect(result.state).toBe("confirmed");
  await driveCase(w.rt, key);
  expect(snapshot().done).toHaveLength(1);
  expect(caseProblem(w.rt, "s", w.t)).toBeNull();
});
test("strict model and a mismatched input cannot start an alternative executor", async () => {
  const w = await setup(3);
  w.t.strictModel = true;
  const id = await w.register("validate");
  await expect(w.act({ id, phase: "run", evidence: "changed" })).rejects.toThrow();
  expect((await w.act({ id, phase: "run", evidence })).state).toBe("pending");
  expect(w.calls).toHaveLength(0);
});

test("a crash before the write allows only a reconciled retry of the identical plan", async () => {
  const w = await setup();
  const id = await w.register();
  await w.act({ id, phase: "prepare", live: live(1), evidence });
  expect((await w.act({ id, phase: "write", live: live(2), plan })).state).toBe("write");
  const rt = new Runtime(w.rt.bb, w.rt.store, w.rt.roles, w.rt.settings);
  const retry = { decision: "write", reason: "recorded_write_retry", expected: plan.expected };
  const write = (n: number, expected = plan.expected) =>
    w.act({ id, phase: "write", live: live(n), plan: { ...retry, expected } }, w.runner, rt);
  expect((await write(3)).state).toBe("reconcile");
  expect((await w.act({ id, phase: "readback", live: live(4) }, w.runner, rt)).state).toBe(
    "retry-plan",
  );
  expect((await write(5, "changed")).state).toBe("reconcile");
  expect((await write(6)).state).toBe("write");
  expect((await write(7)).state).toBe("reconcile");
  expect(
    (await w.act({ id, phase: "readback", live: live(8, plan.expected) }, w.runner, rt)).state,
  ).toBe("confirmed");
});
test("plan-draft reuse has no before field and preserves the exact live text", async () => {
  const w = await setup();
  const id = await w.register();
  const slot = "existing text\n";
  await w.act({ id, phase: "prepare", live: live(1, slot), evidence });
  const reuse = { decision: "reuse", reason: "already_present", expected: slot };
  expect(
    (
      await w.act({
        id,
        phase: "write",
        live: live(2, slot),
        plan: { ...reuse, expected: "changed" },
      })
    ).state,
  ).toBe("reconcile");
  expect((await w.act({ id, phase: "write", live: live(3, slot), plan: reuse })).state).toBe(
    "confirmed",
  );
});
test("a definite rejection before validation moves once, an unknown launch is never duplicated", async () => {
  const w = await setup(0);
  const id = await w.register("validate");
  const { runPrompt } = await import("./verify.ts");
  let attempts = 0;
  Object.assign(w.rt.sdk.threads, {
    spawn: async () => {
      attempts++;
      throw Object.assign(new Error("unsupported execution mode"), { status: 400 });
    },
  });
  const invoke: typeof runPrompt = (...args) =>
    args[3]?.provider === "claude-code" ? runPrompt(...args) : w.runner(...args);
  expect((await w.act({ id, phase: "run", evidence }, invoke)).state).toBe("confirmed");
  expect(attempts).toBe(1);
  expect(w.calls).toEqual([models[1]!]);
  const other = await setup(0);
  const next = await other.register("validate");
  Object.assign(other.rt.sdk.threads, {
    spawn: async () => {
      attempts++;
      throw new Error("transport lost reply");
    },
  });
  const cmd = { id: next, phase: "run", evidence };
  expect((await other.act(cmd, invoke)).state).toBe("pending");
  expect((await other.act(cmd, invoke)).state).toBe("pending");
  expect(attempts).toBe(2);
  expect(w.calls).toHaveLength(1);
});
test("a dependent draft waits for independent validation and rechecks the input version before write", async () => {
  const w = await setup();
  const did = await w.register();
  const vid = await w.register("validate", "version one");
  const prepare = (n: number) => w.act({ id: did, phase: "prepare", live: live(n), evidence });
  expect((await prepare(1)).state).toBe("pending");
  expect(w.calls).toHaveLength(0);
  expect((await w.act({ id: vid, phase: "run", evidence: "version one" })).state).toBe("confirmed");
  expect((await prepare(2)).state).toBe("prepare-here");
  await w.register("validate", "version two");
  expect((await w.act({ id: did, phase: "write", plan, live: live(3) })).state).toBe("pending");
  expect(
    (await w.act({ id: did, phase: "prepare", evidence, live: { ...live(4), answered: true } }))
      .state,
  ).toBe("confirmed");
  expect(caseProblem(w.rt, "s", w.t)).toContain("validate");
});

test("same-case sibling documents gate preparation and saving across restart, in either registration order", async () => {
  const w = await setup();
  const v = await w.register("validate", "first attachment", "10|1");
  const id = await w.register("draft", evidence, "10|2");
  const next = new Runtime(w.rt.bb, w.rt.store, w.rt.roles, w.rt.settings);
  const prepare = (n: number) =>
    w.act({ id, phase: "prepare", live: live(n), evidence }, w.runner, next);
  const write = (n: number) => w.act({ id, phase: "write", live: live(n), plan }, w.runner, next);
  expect((await prepare(1)).state).toBe("pending");
  expect((await write(2)).state).toBe("pending");
  expect(w.calls).toEqual([]);
  await w.act({ id: v, phase: "run", evidence: "first attachment" });
  expect((await prepare(3)).state).toBe("prepare-here");
  const second = await w.register("validate", "revised attachment", "10|1");
  expect((await write(4)).state).toBe("pending");
  await w.act({ id: second, phase: "run", evidence: "revised attachment" });
  expect((await write(5)).state).toBe("reconcile");
  expect((await prepare(6)).state).toBe("prepare-here");
  expect((await write(7)).state).toBe("write");
  expect((await w.act({ id, phase: "readback", live: live(8, plan.expected) })).state).toBe(
    "confirmed",
  );
  expect(caseProblem(w.rt, "s", w.t)).toBeNull();
  next.dispose();
});
test("independent replies and other cases proceed, but independence cannot bypass a same-message validation", async () => {
  const w = await setup();
  await w.register("validate", "first attachment", "10|1");
  const submit = async (event: string, caseKey: string, independent: boolean) => {
    const out = await saveCaseFact(w.rt, "s", w.t, {
      ...approved,
      event,
      caseKey,
      steps: [
        { step: "draft", input: sha256(evidence), ...(independent ? { independent: true } : {}) },
      ],
    });
    return w.act({ id: out.steps![0], phase: "prepare", live: live(1), evidence });
  };
  expect((await submit("10|2", approved.caseKey, true)).state).toBe("prepare-here");
  expect((await submit("10|3", "other-case", false)).state).toBe("prepare-here");
  expect((await submit("10|1", approved.caseKey, true)).state).toBe("pending");
  w.t.routine!.run = "separate";
  expect((await submit("10|4", approved.caseKey, false)).state).toBe("prepare-here");
});
test("a routed draft cannot hold its sibling validator behind itself in the case queue", async () => {
  const w = await setup();
  const { acquire, keyFor } = await import("./caseJournal.ts");
  const key = keyFor(approved.project, approved.caseKey);
  for (const [event, step] of [
    ["10|1", "draft"],
    ["10|2", "validate"],
  ] as const) {
    await saveCaseFact(w.rt, "s", w.t, {
      ...approved,
      event,
      local: false,
      thread: "thr_target",
      steps: [{ step, input: sha256(evidence) }],
    });
  }
  const root = w.rt.store.root;
  expect(acquire(root, key, Date.now())).toBeTruthy();
  const order = transaction(root, (j) =>
    j.cases[key]!.pending.map((f) => j.steps![f.steps![0]!]!.step),
  );
  expect(order).toEqual(["validate", "draft"]);
});

test("a later document invalidates an unwritten plan without losing reconciliation", async () => {
  const w = await setup();
  const id = await w.register("draft", evidence, "10|2");
  await w.act({ id, phase: "prepare", live: live(1), evidence });
  expect((await w.act({ id, phase: "write", plan, live: live(2) })).state).toBe("write");
  const v = await w.register("validate", "new attachment", "10|3");
  await w.act({ id: v, phase: "run", evidence: "new attachment" });
  expect((await w.act({ id, phase: "readback", live: live(3) })).state).toBe("prepare-again");
  expect(
    (
      await w.act({
        id,
        phase: "write",
        plan: { ...plan, reason: "recorded_write_retry" },
        live: live(4),
      })
    ).state,
  ).toBe("reconcile");
  expect((await w.act({ id, phase: "prepare", live: live(5), evidence })).state).toBe(
    "prepare-here",
  );
});

test("revoking independence before or after preparation binds the same draft to sibling checks across restart", async () => {
  const { Store } = await import("./store.ts");
  const { Roles } = await import("./roles.ts");
  for (const prepared of [false, true]) {
    const w = await setup();
    const validator = await w.register("validate", "attachment", "10|1");
    const declared = await saveCaseFact(w.rt, "s", w.t, {
      ...approved,
      event: "10|3",
      steps: [{ step: "draft", input: sha256(evidence), independent: true }],
    });
    const id = declared.steps![0]!;
    if (prepared)
      expect((await w.act({ id, phase: "prepare", live: live(1), evidence })).state).toBe(
        "prepare-here",
      );
    expect(await w.register("draft", evidence, "10|3")).toBe(id);
    expect((await w.act({ id, phase: "write", live: live(2), plan })).state).toBe("pending");
    await w.rt.store.saveTasks("s");
    const store = new Store(w.rt.store.root);
    await store.loadAll();
    store.require("s").routines = structuredClone(w.rt.store.require("s").routines);
    const rt = new Runtime(w.rt.bb, store, new Roles(), w.rt.settings);
    const task = store.task("s", w.t.ref)!;
    const act = (data: unknown) => caseStep(rt, "worker", task, data, w.runner);
    expect((await act({ id, phase: "prepare", live: live(3), evidence })).state).toBe("pending");
    expect((await act({ id, phase: "write", live: live(4), plan })).state).toBe("pending");
    expect(w.calls).toEqual([]);
    expect((await act({ id: validator, phase: "run", evidence: "attachment" })).state).toBe(
      "confirmed",
    );
    expect((await act({ id, phase: "write", live: live(5), plan })).state).toBe("reconcile");
    expect((await act({ id, phase: "prepare", live: live(6), evidence })).state).toBe(
      "prepare-here",
    );
    expect((await act({ id, phase: "write", live: live(7), plan })).state).toBe("write");
    expect((await act({ id, phase: "readback", live: live(8, plan.expected) })).state).toBe(
      "confirmed",
    );
    expect((await act({ id, phase: "write", live: live(9), plan })).state).toBe("confirmed");
    expect(w.calls).toHaveLength(1);
    rt.dispose();
    w.rt.dispose();
  }
});

// AGT-552: the routine must never stand still over a case it cannot finish.
const reply = (rt: Runtime, status: string, seq = 1, text = "All other cases are done.") => {
  const scope = { kind: "turn", turnId: `turn${seq}` };
  const rows = [
    { scope, type: "turn/started", seq },
    {
      scope,
      type: "item/completed",
      seq: seq + 1,
      data: {
        item: { type: "agentMessage", text: `STATUS: ${status}\n${text}` },
      },
    },
    { scope, type: "turn/completed", seq: seq + 2, data: { status: "completed" } },
  ];
  Object.assign(rt.sdk.threads.events, {
    list: async ({ afterSeq }: { afterSeq?: string }) =>
      rows.filter((r) => r.seq > Number(afterSeq ?? 0)),
  });
};
const routed = { ...approved, local: false, thread: "thr_target" };
const need = (step: string, withEvidence = false) => ({
  step,
  input: sha256(evidence),
  ...(withEvidence ? { evidence } : {}),
});
const caseKeyOf = async () =>
  (await import("./caseJournal.ts")).keyFor(approved.project, approved.caseKey);

test("an update with no permanent thread neither fails the run nor keeps it waiting", async () => {
  const w = await setup();
  const steps = [need("extract"), need("validate")];
  // The old form with no thread saves nothing: the event is the run's own (AGT-572).
  const none = await saveCaseFact(w.rt, "s", w.t, { ...approved, local: false, steps });
  expect(none).toMatchObject({ state: "none", action: "none" });
  expect(transaction(w.rt.store.root, (j) => [j.cases, j.paths ?? {}, j.steps ?? {}])).toEqual([
    {},
    {},
    {},
  ]);
  await saveCaseFact(w.rt, "s", w.t, { ...routed, steps });
  // A record of an earlier version: saved with no thread.
  transaction(w.rt.store.root, (j) => {
    const c = Object.values(j.cases)[0]!;
    c.root = "";
    c.hold = NO_BINDING;
  });
  expect(caseProblem(w.rt, "s", w.t)).toBeNull();
  reply(w.rt, "done");
  await w.rt.processThread("s", "worker");
  expect(w.t.state).toBe("done");
  expect(w.t.recovery ?? null).toBeNull();
  // The update itself stays saved for review.
  const key = await caseKeyOf();
  expect(transaction(w.rt.store.root, (j) => j.cases[key]!.pending)).toHaveLength(1);
});

test("a delivery in doubt still blocks the run, before and after the wait", async () => {
  const w = await setup();
  await saveCaseFact(w.rt, "s", w.t, { ...routed, steps: [] });
  const key = await caseKeyOf();
  transaction(w.rt.store.root, (j) => {
    j.cases[key]!.hold = "Unconfirmed outcome. Check the case before retrying.";
  });
  expect(caseProblem(w.rt, "s", w.t)).toContain("not confirmed");
  expect(caseProblem(w.rt, "s", w.t, true)).toContain("not confirmed");
  reply(w.rt, "done");
  await w.rt.processThread("s", "worker");
  expect(w.t.state).toBe("failed");
});

test("a thread check without saved evidence leaves the queue, unlocks no draft and is never sent again", async () => {
  const { driveCase } = await import("./caseDelivery.ts");
  const { RESUME_TEXT } = await import("./caseJournal.ts");
  const w = await setup();
  const key = await caseKeyOf();
  const sent: string[] = [];
  Object.assign(w.rt.sdk.threads, {
    send: async ({ input }: { input: { text: string }[] }) => {
      sent.push(input[0]!.text);
      return { delivery: "queued", queuedMessage: { id: "q" } };
    },
  });
  const first = await saveCaseFact(w.rt, "s", w.t, { ...routed, steps: [need("validate")] });
  expect(first.state).toBe("saved");
  const drafted = await saveCaseFact(w.rt, "s", w.t, {
    ...routed,
    event: "10|2",
    steps: [need("draft", true)],
  });
  expect(drafted.state).toBe("saved");
  const root = w.rt.store.root;
  // The first update was already delivered: only its checks were being asked for again.
  transaction(root, (j) => {
    j.cases[key]!.pending[0]!.text = RESUME_TEXT;
  });
  await driveCase(w.rt, key);
  const j = transaction(root, (x) => structuredClone(x));
  expect(Object.values(j.steps!).map((s) => [s.step, !!s.dropped, !!s.receipt])).toEqual([
    ["validate", true, false],
    ["draft", true, false],
  ]);
  expect(j.cases[key]!.done).toHaveLength(1);
  expect(j.cases[key]!.pending).toHaveLength(1);
  expect(sent.join()).not.toContain(RESUME_TEXT);
  expect(sent.join()).not.toContain("Mandatory steps");
  expect(
    w.rt.store.view("s").filter((e) => JSON.stringify(e).includes("left the queue")),
  ).toHaveLength(1);

  // The same check registered again, now with its evidence, is owed again.
  await saveCaseFact(w.rt, "s", w.t, { ...routed, steps: [need("validate", true)] });
  const again = transaction(root, (x) => structuredClone(x));
  const id = first.steps ?? Object.keys(again.steps!).slice(0, 1);
  expect(again.steps![id[0]!]!.dropped).toBeUndefined();
  expect(again.cases[key]!.pending.some((f) => f.steps?.includes(id[0]!))).toBe(true);
});

test("a write in doubt is never dropped", async () => {
  const { dropImpossible } = await import("./caseJournal.ts");
  const w = await setup();
  const key = await caseKeyOf();
  await saveCaseFact(w.rt, "s", w.t, { ...routed, steps: [need("draft")] });
  const root = w.rt.store.root;
  transaction(root, (j) => {
    Object.values(j.steps!)[0]!.expected = sha256("text");
  });
  expect(dropImpossible(root, key, Date.now())).toEqual([]);
});

test("the wait for case steps ends: the held result is told once with what is unconfirmed", async () => {
  for (const status of ["done", "nothing"]) {
    const start = new Date("2026-12-16T09:07:00Z");
    setSystemTime(start);
    const w = await setup();
    await w.register("validate");
    reply(w.rt, status);
    await w.rt.processThread("s", "worker");
    expect(w.t.state).toBe("running");
    expect(w.t.recovery?.cause).toBe("case-step");
    await w.rt.decideLimits("s", start.getTime() + 60_000);
    expect(w.t.recovery?.cause).toBe("case-step");
    setSystemTime(new Date(start.getTime() + 31 * 60_000));
    await w.rt.decideLimits("s", Date.now());
    expect(w.t.state).toBe("done");
    expect(w.t.result?.text).toContain("All other cases are done.");
    expect(w.t.result?.text).toContain("30 min");
    expect(w.t.result?.text).toContain("1 check(s) of this run.");
  }
});

test("after a resumed turn the run still reports its own result; a write in doubt still fails it", async () => {
  for (const doubt of [false, true]) {
    const start = new Date("2026-12-16T09:07:00Z");
    setSystemTime(start);
    const w = await setup();
    const id = await w.register("draft");
    reply(w.rt, "done");
    await w.rt.processThread("s", "worker");
    expect(w.t.recovery?.cause).toBe("case-step");
    // The resumed turn answers only about the step, which stays unconfirmed.
    w.t.recovery = null;
    reply(w.rt, "done", 10, "The check is still pending.");
    await w.rt.processThread("s", "worker");
    expect(w.t.state).toBe("running");
    if (doubt)
      transaction(w.rt.store.root, (j) => {
        j.steps![id]!.expected = sha256("text");
      });
    setSystemTime(new Date(start.getTime() + 31 * 60_000));
    await w.rt.decideLimits("s", Date.now());
    expect(w.t.state).toBe(doubt ? "failed" : "done");
    if (doubt) continue;
    expect(w.t.result?.text).toContain("All other cases are done.");
    expect(w.t.result?.text).toContain("The check is still pending.");
    expect(w.t.result?.text).toContain("1 check(s) of this run");
  }
});

test("a message in an ended run's thread does not start the wait again", async () => {
  const w = await setup();
  await w.register("validate");
  w.t.caseWait = { since: new Date(Date.now() - 3600000).toISOString(), told: true };
  reply(w.rt, "done");
  await w.rt.processThread("s", "worker");
  expect(w.t.state).toBe("done");
  expect(w.t.result?.text).not.toContain("Not confirmed");
});

// AGT-563 (D-129): a probe run that answers «nothing new» has given its outcome.
async function probeRun(events: string[]) {
  const w = await setup();
  const { cachedProbes, loadProbes } = await import("./probes.ts");
  const { settleRun } = await import("./routines.ts");
  Object.assign(w.rt.sdk.threads, { archive: async () => ({}) });
  await loadProbes(w.rt, "s");
  const probe = {
    id: "p",
    routineId: "routine",
    told: [] as { k: string; by: string; at: string }[],
    pending: {
      run: "run",
      keys: events.map((e) => `k${e}`),
      approval: { events: events.map((e) => `tg:${account}:10#${e}@0`) },
    },
  };
  cachedProbes(w.rt, "s")!.probes.push(probe as never);
  const routines = w.rt.store.require("s").routines;
  const r = routines.routines[0]!;
  r.failures = 2;
  const run: { id: string; routineId: string; status: string; note?: string | null } = {
    id: "run",
    routineId: r.id,
    status: "running",
  };
  routines.runs.push(run as never);
  w.rt.onRoutineSettled = (slug, task) => settleRun(w.rt, slug, task);
  const end = async (status: string, text = "") => {
    w.t.routine!.probe = true;
    reply(w.rt, status, 1, text);
    await w.rt.processThread("s", "worker");
  };
  const tellAll = () => {
    probe.told = probe.pending.keys.map((k) => ({ k, by: "t_other", at: "" }));
  };
  return { ...w, r, run, end, tellAll };
}

test("AGT-563: a quiet probe run with no record ends quiet, says nothing and clears the failures", async () => {
  const w = await probeRun(["10|1"]);
  const before = w.rt.store.view("s").length;
  await w.end("nothing");
  // A quiet run is closed at once.
  expect(w.t.state).toBe("closed");
  expect(w.t.routine?.quiet).toBe(true);
  expect(w.run.status).toBe("quiet");
  expect(w.r.failures).toBe(0);
  expect(w.r.paused).toBeNull();
  expect(w.rt.store.view("s")).toHaveLength(before);
});

test("AGT-563: one event recorded and confirmed, two with no record: still quiet", async () => {
  const w = await probeRun(["10|1", "10|2", "10|3"]);
  const id = await w.register();
  await w.act({ id, phase: "prepare", live: { ...live(1), answered: true }, evidence });
  await w.end("nothing");
  expect(w.run.status).toBe("quiet");
  expect(w.r.failures).toBe(0);
});

test("AGT-563: an unfinished step or a delivery in doubt is never quiet, and a doubt outlives the wait", async () => {
  for (const kind of ["step", "delivery", "draft"]) {
    const start = new Date("2026-12-16T15:00:00Z");
    setSystemTime(start);
    const w = await probeRun(["10|1", "10|2"]);
    if (kind === "delivery") {
      await saveCaseFact(w.rt, "s", w.t, { ...routed, steps: [] });
      const key = await caseKeyOf();
      transaction(w.rt.store.root, (j) => {
        j.cases[key]!.hold = "Unconfirmed outcome. Check the case before retrying.";
      });
    } else {
      const id = await w.register();
      if (kind === "draft")
        transaction(w.rt.store.root, (j) => {
          j.steps![id]!.expected = sha256("text");
        });
    }
    // Coverage by other work does not turn the failure into a quiet run either.
    w.tellAll();
    await w.end("nothing");
    expect(w.t.routine?.quiet).not.toBe(true);
    expect(w.run.status).not.toBe("quiet");
    if (kind !== "step") {
      expect(caseProblem(w.rt, "s", w.t, true, true)).toBeTruthy();
      setSystemTime(new Date(start.getTime() + 31 * 60_000));
      await w.rt.decideLimits("s", Date.now());
      expect(w.t.state).toBe("failed");
      expect(w.t.routine?.covered).toBeUndefined();
    }
  }
});

test("AGT-593: probe `done` with no record finishes done, keeps report, clears failures and notes unrecorded events", async () => {
  const w = await probeRun(["10|1"]);
  const warns: string[] = [];
  w.rt.bb.log.warn = (msg: string) => warns.push(msg);
  await w.end("done", "Проверил сообщения.");
  expect(w.t.state).toBe("done");
  expect(w.t.result?.text).toBe("Проверил сообщения.");
  expect(w.t.result?.text).not.toContain("Incomplete:");
  expect(w.t.result?.text).not.toContain("The run did not record");
  expect(w.run.status).toBe("reported");
  expect(w.run.note).toBe("unrecorded probe events: 1");
  expect(w.r.failures).toBe(0);
  expect(w.r.paused).toBeNull();
  expect(warns.some((m) => m.includes("without case-step record for 1 event(s)"))).toBe(true);

  const told = await probeRun(["10|1"]);
  told.tellAll();
  await told.end("done", "Checked the messages.");
  expect(told.run.status).toBe("quiet");
  expect(told.run.note).toBeUndefined();
  expect(told.r.failures).toBe(0);
});

test("AGT-593: partial record in probe `done` keeps report, clears failures and counts only unrecorded events", async () => {
  const w = await probeRun(["10|1", "10|2"]);
  const id = await w.register("draft", evidence, "10|1");
  await w.act({ id, phase: "prepare", live: { ...live(1), answered: true }, evidence });
  await w.end("done", "Первое закрыто, второе оставил плановому ingest.");
  expect(w.t.state).toBe("done");
  expect(w.t.result?.text).toBe("Первое закрыто, второе оставил плановому ingest.");
  expect(w.run.status).toBe("reported");
  expect(w.run.note).toBe("unrecorded probe events: 1");
  expect(w.r.failures).toBe(0);
});

test("AGT-593: real blocking preserves worker report, files, details and sources", async () => {
  const start = new Date("2026-12-21T15:00:00Z");
  setSystemTime(start);
  const w = await probeRun(["10|1"]);
  const id = await w.register("draft", evidence, "10|1");
  transaction(w.rt.store.root, (j) => {
    j.steps![id]!.expected = sha256("draft text");
  });
  await w.end(
    "done",
    [
      "Проверил сообщение и подготовил черновик.",
      "DETAILS:",
      "- сверил слот в чате 10",
      "FILES:",
      "/tmp/draft-report.pdf | Отчёт по черновику",
      "SOURCES:",
      "k10|1",
    ].join("\n"),
  );
  // Parked while waiting for confirmation; after wait expires, doubt still blocks.
  expect(w.t.recovery?.cause).toBe("case-step");
  setSystemTime(new Date(start.getTime() + 31 * 60_000));
  await w.rt.decideLimits("s", Date.now());
  expect(w.t.state).toBe("failed");
  expect(w.r.failures).toBe(3);
  expect(w.t.result?.text).toContain("Проверил сообщение и подготовил черновик.");
  expect(w.t.result?.text).toContain("Incomplete:");
  expect(w.t.result?.text).toContain("сверил слот в чате 10");
  const card = w.rt.store
    .view("s")
    .find((e) => e.kind === "task" && e.event === "failed" && e.task === w.t.ref);
  expect(card?.kind).toBe("task");
  if (card?.kind === "task") {
    expect(card.text).toContain("Проверил сообщение и подготовил черновик.");
    expect(card.text).toContain("Incomplete:");
    expect(card.details).toContain("сверил слот в чате 10");
    expect(card.files).toEqual([
      expect.objectContaining({
        label: "Отчёт по черновику",
        target: expect.objectContaining({ path: "/tmp/draft-report.pdf" }),
      }),
    ]);
  }
});

test("AGT-563: a scheduled run that answers nothing must still record its scan", async () => {
  const w = await setup();
  reply(w.rt, "nothing", 1, "");
  await w.rt.processThread("s", "worker");
  expect(w.t.state).toBe("failed");
});

// AGT-561 (D-132): a check always ends, and it sees the pages.
type Runner = typeof runPrompt;
const says = (value: object | string, opened?: number): Runner => {
  return async (_rt, prompt, _title, pick) => ({
    text:
      typeof value === "string"
        ? value
        : JSON.stringify({ input: prompt.match(/"input":"([a-f0-9]+)"/)?.[1], ...value }),
    executor: "reviewer",
    model: pick!.model,
    ms: 1,
    ...(opened === undefined ? {} : { opened }),
  });
};
const counted = (run: Runner) => {
  const calls: Parameters<Runner>[] = [];
  const wrapped: Runner = (...args) => {
    calls.push(args);
    return run(...args);
  };
  return { calls, wrapped };
};
const lacking = { status: "insufficient", result: "Page 2 is not legible.", missing: ["page 2"] };

test("AGT-561: `insufficient` is the last word on its material: findings kept, no new run, no draft", async () => {
  const w = await setup();
  const id = await w.register("validate", "scan text", "10|1");
  const did = await w.register("draft", evidence, "10|2");
  const { calls, wrapped } = counted(says(lacking));
  const cmd = { id, phase: "run", evidence: "scan text" };
  const first = await w.act(cmd, wrapped);
  expect(first).toMatchObject({
    state: "insufficient",
    result: lacking.result,
    missing: lacking.missing,
  });
  // Again, after a reload, registered again, and in the next run.
  const restarted = new Runtime(w.rt.bb, w.rt.store, w.rt.roles, w.rt.settings);
  expect(await w.act(cmd, wrapped, restarted)).toEqual(first);
  expect(await w.register("validate", "scan text", "10|1")).toBe(id);
  w.t.routine!.run = "next";
  await w.register("validate", "scan text", "10|1");
  await w.register("draft", evidence, "10|2");
  expect(await w.act(cmd, wrapped)).toEqual(first);
  expect(calls).toHaveLength(1);
  expect(await w.act({ id: did, phase: "prepare", live: live(1), evidence })).toMatchObject({
    state: "unavailable",
  });
  expect((await w.act({ id: did, phase: "write", live: live(2), plan })).state).toBe("unavailable");
  expect(caseProblem(w.rt, "s", w.t)).toBeNull();
  // New material opens the check and its draft again.
  const next = await w.register("validate", "better scan text", "10|1");
  expect((await w.act({ id: did, phase: "prepare", live: live(3), evidence })).state).toBe(
    "pending",
  );
  await w.act({ id: next, phase: "run", evidence: "better scan text" });
  expect((await w.act({ id: did, phase: "prepare", live: live(4), evidence })).state).toBe(
    "prepare-here",
  );
  restarted.dispose();
});

test("AGT-561: discrepancies are a complete result; a fenced answer is read", async () => {
  const w = await setup();
  const id = await w.register("validate");
  const body = { status: "complete", result: "One digit differs.", input: sha256(evidence) };
  const out = await w.act(
    { id, phase: "run", evidence },
    says(`\`\`\`json\n${JSON.stringify(body)}\n\`\`\``),
  );
  expect(out).toMatchObject({ state: "confirmed", result: "One digit differs." });
});

test("AGT-561: no usable answer means exactly two runs, and each cause has its own reason", async () => {
  const reasons = new Set<string>();
  const bad: [string, Runner][] = [
    ["answer", says("It looks fine to me.")],
    ["tool", async () => ({ tool: "commandExecution", model: "m", ms: 1 })],
    ["timeout", async () => ({ outage: "no answer", ended: "timeout", model: "m", ms: 1 })],
    [
      "failed",
      async () => ({
        outage: "failed",
        ended: "failed",
        limit: { kind: "other", scope: "account", resetsAtMs: null },
        model: "m",
        ms: 1,
      }),
    ],
  ];
  for (const [cause, run] of bad) {
    const w = await setup();
    const id = await w.register("validate");
    const { calls, wrapped } = counted(run);
    const out = await w.act({ id, phase: "run", evidence }, wrapped);
    expect(out.state).toBe("insufficient");
    expect(calls).toHaveLength(2);
    expect(transaction(w.rt.store.root, (j) => j.steps![id]!.insufficient!.cause as string)).toBe(
      cause,
    );
    reasons.add(out.reason!);
    await w.act({ id, phase: "run", evidence }, wrapped);
    expect(calls).toHaveLength(2);
  }
  expect(reasons.size).toBe(4);
});

test("AGT-561: after a reload a late answer counts; an unfinished run is stopped and counted", async () => {
  for (const finished of [true, false]) {
    const w = await setup();
    const id = await w.register("validate");
    const stopped: string[] = [];
    Object.assign(w.rt, { findOwnThreadByTicket: async () => "thr_check" });
    Object.assign(w.rt.sdk.threads, {
      stop: async ({ threadId }: { threadId: string }) => {
        stopped.push(threadId);
      },
      archive: async () => ({}),
    });
    const scope = { kind: "turn", turnId: "turn" };
    const text = JSON.stringify({ input: sha256(evidence), ...lacking });
    const rows = [
      { scope, type: "turn/started", seq: 1 },
      { scope, type: "item/completed", seq: 2, data: { item: { type: "agentMessage", text } } },
      { scope, type: "turn/completed", seq: 3, data: { status: "completed" } },
    ];
    Object.assign(w.rt.sdk.threads.events, {
      list: async () => (finished ? rows : rows.slice(0, 1)),
    });
    transaction(w.rt.store.root, (j) => {
      Object.assign(j.steps![id]!, { ticket: "old", model: "codex/m", started: Date.now() });
    });
    const { calls, wrapped } = counted(w.runner);
    const out = await w.act({ id, phase: "run", evidence }, wrapped);
    expect(out.state).toBe(finished ? "insufficient" : "confirmed");
    expect(calls).toHaveLength(finished ? 0 : 1);
    expect(stopped).toEqual(finished ? [] : ["thr_check"]);
    expect(transaction(w.rt.store.root, (j) => j.steps![id]!.attempts)).toBe(
      finished ? undefined : 1,
    );
  }
});

test("AGT-561: a write in doubt outlives its ended check and is still read back", async () => {
  const w = await setup();
  const id = await w.register("draft", evidence, "10|2");
  await w.act({ id, phase: "prepare", live: live(1), evidence });
  expect((await w.act({ id, phase: "write", plan, live: live(2) })).state).toBe("write");
  const v = await w.register("validate", "new scan", "10|3");
  await w.act({ id: v, phase: "run", evidence: "new scan" }, says(lacking));
  // Still in doubt: it blocks the run, before and after the wait.
  expect(caseProblem(w.rt, "s", w.t, true)).toBeTruthy();
  // Read back as not written: nothing is in doubt any more, and it is not written unchecked.
  expect((await w.act({ id, phase: "readback", live: live(3) })).state).toBe("unavailable");
  expect(caseProblem(w.rt, "s", w.t)).toBeNull();
});

async function pages(w: Awaited<ReturnType<typeof setup>>, n = 2) {
  const { mkdirSync, realpathSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { stepInput } = await import("./checkPages.ts");
  const dir = join(realpathSync(w.rt.store.root), "..", `work-${Math.random()}`);
  mkdirSync(dir, { recursive: true });
  Object.assign(w.rt.sdk.environments, {
    get: async () => ({ hostId: "host_1", status: "ready", path: dir }),
  });
  const files = Array.from({ length: n }, (_, i) => {
    const bytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from(`page ${i}`),
    ]);
    const path = join(dir, `p${i}.png`);
    writeFileSync(path, bytes);
    return { path, sha256: sha256(bytes) };
  });
  const input = stepInput(evidence, files);
  const register = async () =>
    (
      await saveCaseFact(w.rt, "s", w.t, {
        ...approved,
        steps: [{ step: "validate", input, evidence, files }],
      })
    ).steps![0]!;
  return { files, register, dir };
}

test("AGT-561: the pages go to the worker's own provider first, and the journal holds no bytes", async () => {
  const w = await setup(0);
  const p = await pages(w);
  const id = await p.register();
  const { calls, wrapped } = counted(says({ status: "complete", result: "Digit differs." }));
  // The preferred and first models of the chain are on other providers.
  const out = await w.act({ id, phase: "run" }, wrapped);
  expect(out.state).toBe("confirmed");
  expect(calls.map((c) => c[3]!.provider)).toEqual(["codex"]);
  expect(calls[0]![3]!.pages!.map((x) => x.ext)).toEqual(["png", "png"]);
  expect(calls[0]![3]!.timeoutSec).toBe(240);
  expect(JSON.stringify(transaction(w.rt.store.root, (j) => j))).not.toContain("page 0");
});

test("AGT-561: the pages go to another provider only when the worker's own is at its limit", async () => {
  const run = async (blocked: number, claude: Awaited<ReturnType<Runner>> | null) => {
    const w = await setup(blocked);
    w.t.provider = ids[0]!;
    w.t.model = models[0]!;
    const id = await (await pages(w)).register();
    const ok = says({ status: "complete", result: "All read." });
    const { calls, wrapped } = counted((...a) =>
      claude && a[3]!.provider === ids[0] ? Promise.resolve(claude) : ok(...a),
    );
    const { state } = await w.act({ id, phase: "run" }, wrapped);
    return [state, ...calls.map((c) => c[3]!.provider)];
  };
  const down = { outage: "stopped", model: models[0]!, ms: 1 };
  // In setup(), thread.providerId is codex, so codex is first in chain before antigravity-plus.
  expect(await run(1, null)).toEqual(["confirmed", "codex"]);
  expect(
    await run(0, {
      ...down,
      ended: "failed",
      limit: { kind: "limit", scope: "account", resetsAtMs: Date.now() + 3600000 },
    } as never),
  ).toEqual(["confirmed", "claude-code", "codex"]);
  // Any other trouble is no reason to show the scans to someone else.
  const failed = await run(0, { ...down, ended: "failed" } as never);
  expect(failed).not.toContain("codex");
  expect(failed).not.toContain("antigravity-plus");
  expect(failed).toContain("claude-code");
  expect(await run(3, null)).toEqual(["pending"]);
});

test("AGT-561: a worker with no eligible page provider: an end with its reason, not a loop", async () => {
  const w = await setup(0);
  w.t.provider = "unverified-provider";
  w.t.strictModel = true;
  const id = await (await pages(w)).register();
  const { calls, wrapped } = counted(w.runner);
  expect(await w.act({ id, phase: "run" }, wrapped)).toMatchObject({ state: "unavailable" });
  expect(calls).toHaveLength(0);
  expect(caseProblem(w.rt, "s", w.t)).toBeNull();
});

test("AGT-561: where pages are opened one by one, `complete` needs every page", async () => {
  for (const opened of [0, 1, 2]) {
    const w = await setup(0);
    w.t.provider = ids[0]!;
    w.t.model = models[0]!;
    const id = await (await pages(w)).register();
    const out = await w.act(
      { id, phase: "run" },
      says({ status: "complete", result: "All read." }, opened),
    );
    expect(out.state).toBe(["unavailable", "insufficient", "confirmed"][opened]!);
    if (opened) expect(out.result).toBe("All read.");
  }
});

test("AGT-561: a page changed after registration is not sent; registered again it runs", async () => {
  const { writeFileSync, readFileSync } = await import("node:fs");
  const w = await setup(0);
  const p = await pages(w);
  const id = await p.register();
  const good = readFileSync(p.files[1]!.path);
  writeFileSync(p.files[1]!.path, "changed");
  const { calls, wrapped } = counted(w.runner);
  expect(await w.act({ id, phase: "run" }, wrapped)).toMatchObject({ state: "unavailable" });
  expect(calls).toHaveLength(0);
  writeFileSync(p.files[1]!.path, good);
  expect(await p.register()).toBe(id);
  expect((await w.act({ id, phase: "run" }, wrapped)).state).toBe("confirmed");
});

test("AGT-561: three runs where only the check fell short: each done at once with a line, no failures", async () => {
  const w = await probeRun([]);
  w.r.failures = 0;
  for (const [i, status] of ["done", "nothing", "done"].entries()) {
    Object.assign(w.t, { state: "running", result: null });
    delete w.t.caseWait;
    w.t.eventCursor = 0;
    w.t.routine = { ...w.t.routine!, run: `r${i}`, quiet: undefined } as never;
    const id = await w.register("validate");
    await w.act({ id, phase: "run", evidence }, says(lacking));
    reply(w.rt, status, 1, status === "done" ? "Файлы разложены." : "");
    await w.rt.processThread("s", "worker");
    expect(w.t.state).toBe("done");
    expect(w.t.result?.text).toContain("Not checked: 1 check(s) (not enough material: 1).");
    // The findings may name a client: they are not pasted by the plugin.
    expect(w.t.result?.text).not.toContain("legible");
    expect(w.r.failures).toBe(0);
  }
});

test("AGT-561: the wait ends as soon as the last open step ends without a receipt", async () => {
  const start = new Date("2026-12-16T09:07:00Z");
  setSystemTime(start);
  const w = await setup();
  const id = await w.register("validate");
  reply(w.rt, "done");
  await w.rt.processThread("s", "worker");
  expect(w.t.recovery?.cause).toBe("case-step");
  await w.act({ id, phase: "run", evidence }, says(lacking));
  await w.rt.decideLimits("s", start.getTime() + 1000);
  expect(w.t.state).toBe("done");
  expect(w.t.result?.text).toContain("All other cases are done.");
  expect(w.t.result?.text).toContain("Not checked: 1 check(s) (not enough material: 1).");
});

test("AGT-561: a failure the worker reports itself stays a failure", async () => {
  const w = await setup();
  const id = await w.register("validate");
  await w.act({ id, phase: "run", evidence }, says(lacking));
  reply(w.rt, "failed", 1, "A source could not be read.");
  await w.rt.processThread("s", "worker");
  expect(w.t.state).toBe("failed");
});

test("AGT-561: a case thread's update with an insufficient check is closed, not asked for again", async () => {
  const { driveCase } = await import("./caseDelivery.ts");
  const w = await setup();
  const key = await caseKeyOf();
  const rows: unknown[] = [];
  const sent: unknown[] = [];
  Object.assign(w.rt.sdk.threads.events, { list: async () => rows });
  Object.assign(w.rt.sdk.threads, {
    send: async ({ input }: { input: unknown[] }) => {
      sent.push(input);
      const scope = { kind: "turn", turnId: "routed" };
      const item = { type: "agentMessage", text: "Done" };
      rows.push(
        {
          seq: 1,
          type: "client/turn/requested",
          data: { originPluginId: "agents", input, requestId: "req" },
        },
        { seq: 2, type: "turn/started", scope },
        { seq: 3, type: "item/completed", scope, data: { item } },
        { seq: 4, type: "turn/completed", scope, data: { status: "completed" } },
      );
      return { delivery: "queued", queuedMessage: { id: "q" } };
    },
  });
  await saveCaseFact(w.rt, "s", w.t, { ...routed, steps: [need("validate", true)] });
  const state = () => transaction(w.rt.store.root, (j) => j.cases[key]!);
  const id = state().pending[0]!.steps![0]!;
  await driveCase(w.rt, key);
  const out = await caseStep(w.rt, "thr_target", undefined, { id, phase: "run" }, says(lacking));
  expect(out.state).toBe("insufficient");
  await driveCase(w.rt, key);
  await driveCase(w.rt, key);
  expect(state().pending).toHaveLength(0);
  expect(state().done).toHaveLength(1);
  expect(sent).toHaveLength(1);
  expect(caseProblem(w.rt, "s", w.t)).toBeNull();
});

test("AGT-561: a draft is not a check: an unusable nested draft stays owed", async () => {
  for (const run of [
    says(lacking),
    (async () => ({ outage: "no answer", ended: "timeout", model: "m", ms: 1 })) as Runner,
  ]) {
    const w = await setup(0);
    const id = await w.register("draft");
    for (const n of [1, 2, 3]) {
      setSystemTime(new Date(Date.now() + 600_000));
      const out = await w.act({ id, phase: "prepare", live: live(n), evidence }, run);
      expect(out).toMatchObject({ state: "pending", due: expect.any(Number) });
    }
    expect(caseProblem(w.rt, "s", w.t)).toBeTruthy();
    setSystemTime(new Date(Date.now() + 600_000));
    const out = await w.act({ id, phase: "prepare", live: live(4), evidence });
    expect(out.state).toBe("prepared");
  }
});

test("AGT-592: parked case-step worker unparks immediately when outstanding becomes empty without unverifiedLine", async () => {
  const start = new Date("2026-12-21T12:00:00Z");
  setSystemTime(start);
  const w = await setup();
  const id = await w.register("validate");
  const sent: unknown[] = [];
  Object.assign(w.rt.sdk.threads, {
    send: async ({ input }: { input: unknown[] }) => {
      sent.push(input);
      return { delivery: "started" };
    },
  });
  reply(w.rt, "done");
  await w.rt.processThread("s", "worker");
  expect(w.t.state).toBe("running");
  expect(w.t.recovery?.cause).toBe("case-step");
  // Confirming the last step triggers wakeCaseParked -> decideLimits without waiting for r.until or reconcile.
  const out = await w.act({ id, phase: "run", evidence });
  expect(out.state).toBe("confirmed");
  await new Promise((r) => setTimeout(r, 20));
  await w.rt.store.run("s", async () => {});
  expect(w.t.state).toBe("done");
  expect(w.t.recovery).toBeNull();
  expect(w.t.result?.text).toContain("All other cases are done.");
  expect(w.t.result?.text).not.toContain("Not checked");
  expect(sent).toHaveLength(0);
  w.rt.dispose();
});

test("AGT-596: the first send happens after the run is over, once, and is confirmed", async () => {
  const start = new Date("2026-12-21T12:00:00Z");
  setSystemTime(start);
  const { driveCase } = await import("./caseDelivery.ts");
  const w = await setup();
  const key = await caseKeyOf();
  const targetRows: unknown[] = [];
  const workerRows = () => [
    { seq: 1, type: "turn/started", scope: { kind: "turn", turnId: "t1" } },
    {
      seq: 2,
      type: "item/completed",
      scope: { kind: "turn", turnId: "t1" },
      data: { item: { type: "agentMessage", text: "STATUS: done\nAll other cases are done." } },
    },
    {
      seq: 3,
      type: "turn/completed",
      scope: { kind: "turn", turnId: "t1" },
      data: { status: "completed" },
    },
  ];
  Object.assign(w.rt.sdk.threads.events, {
    list: async ({ threadId }: { threadId: string }) =>
      threadId === "worker" ? workerRows() : targetRows,
  });
  Object.assign(w.rt.sdk.threads, {
    send: async ({ threadId, input }: { threadId: string; input: unknown[] }) => {
      if (threadId === "thr_target") {
        const scope = { kind: "turn", turnId: "routed" };
        targetRows.push(
          {
            seq: 1,
            type: "client/turn/requested",
            data: { originPluginId: "agents", input, requestId: "req" },
          },
          { seq: 2, type: "turn/started", scope },
          {
            seq: 3,
            type: "item/completed",
            scope,
            data: { item: { type: "agentMessage", text: "Done" } },
          },
          { seq: 4, type: "turn/completed", scope, data: { status: "completed" } },
        );
      }
      sends++;
      return { delivery: "queued", queuedMessage: { id: "q" } };
    },
  });
  let sends = 0;
  await saveCaseFact(w.rt, "s", w.t, { ...routed, steps: [] });
  await w.rt.processThread("s", "worker");
  expect(w.t.state).toBe("done");
  expect(sends).toBe(0);
  w.rt.store.require("s").tasks.tasks = [];
  await driveCase(w.rt, key);
  await driveCase(w.rt, key);
  expect(transaction(w.rt.store.root, (j) => j.cases[key]!.pending)).toHaveLength(0);
  await driveCase(w.rt, key);
  expect(sends).toBe(1);
  expect(transaction(w.rt.store.root, (j) => j.cases[key]!.done)).toHaveLength(1);
  await new Promise((r) => setTimeout(r, 20));
  await w.rt.store.run("s", async () => {});
  expect(w.t.state).toBe("done");
  expect(w.t.recovery).toBeNull();
  expect(w.t.result?.text).toContain("All other cases are done.");
  w.rt.dispose();
});

test("AGT-596: a probe run: the first send happens after the run is over, once, and is confirmed", async () => {
  const start = new Date("2026-12-21T12:00:00Z");
  setSystemTime(start);
  const { driveCase } = await import("./caseDelivery.ts");
  const w = await probeRun(["10|1"]);
  const key = await caseKeyOf();
  const targetRows: unknown[] = [];
  const workerRows = () => [
    { seq: 1, type: "turn/started", scope: { kind: "turn", turnId: "t1" } },
    {
      seq: 2,
      type: "item/completed",
      scope: { kind: "turn", turnId: "t1" },
      data: { item: { type: "agentMessage", text: "STATUS: done\nAll other cases are done." } },
    },
    {
      seq: 3,
      type: "turn/completed",
      scope: { kind: "turn", turnId: "t1" },
      data: { status: "completed" },
    },
  ];
  Object.assign(w.rt.sdk.threads.events, {
    list: async ({ threadId }: { threadId: string }) =>
      threadId === "worker" ? workerRows() : targetRows,
  });
  Object.assign(w.rt.sdk.threads, {
    send: async ({ threadId, input }: { threadId: string; input: unknown[] }) => {
      if (threadId === "thr_target") {
        const scope = { kind: "turn", turnId: "routed" };
        targetRows.push(
          {
            seq: 1,
            type: "client/turn/requested",
            data: { originPluginId: "agents", input, requestId: "req" },
          },
          { seq: 2, type: "turn/started", scope },
          {
            seq: 3,
            type: "item/completed",
            scope,
            data: { item: { type: "agentMessage", text: "Done" } },
          },
          { seq: 4, type: "turn/completed", scope, data: { status: "completed" } },
        );
      }
      sends++;
      return { delivery: "queued", queuedMessage: { id: "q" } };
    },
  });
  let sends = 0;
  await saveCaseFact(w.rt, "s", w.t, { ...routed, steps: [] });
  const { cachedProbes, probeScopeHash } = await import("./probes.ts");
  const probe = cachedProbes(w.rt, "s")!.probes[0]!;
  Object.assign(probe, {
    paused: null,
    sources: [],
    trigger: { rev: 1, classifier: { mode: "on" } },
  });
  w.t.routine!.probe = true;
  transaction(w.rt.store.root, (j) => {
    Object.assign(j.cases[key]!.pending[0]!, {
      probe: true,
      probeScope: probeScopeHash(probe),
      triggerRev: 1,
    });
  });
  await w.rt.processThread("s", "worker");
  // The batch is over: its approval is gone.
  delete (probe as { pending?: unknown }).pending;
  expect(["done", "closed"]).toContain(w.t.state);
  expect(sends).toBe(0);
  w.rt.store.require("s").tasks.tasks = [];
  await driveCase(w.rt, key);
  await driveCase(w.rt, key);
  expect(transaction(w.rt.store.root, (j) => j.cases[key]!.pending)).toHaveLength(0);
  await driveCase(w.rt, key);
  expect(sends).toBe(1);
  expect(transaction(w.rt.store.root, (j) => j.cases[key]!.done)).toHaveLength(1);
  await new Promise((r) => setTimeout(r, 20));
  await w.rt.store.run("s", async () => {});
  expect(w.t.state).toBe("done");
  expect(w.t.recovery).toBeNull();
  expect(w.t.result?.text).toContain("All other cases are done.");
  w.rt.dispose();
});

test("AGT-592: case-step unpark resumes antigravity-plus worker with anonymous quota (accountKey: null)", async () => {
  const start = new Date("2026-12-21T12:00:00Z");
  setSystemTime(start);
  const w = await setup();
  w.t.hostId = "host_1";
  w.t.provider = "antigravity-plus";
  w.t.model = "gemini-4-neon";
  let geminiUsed = 100;
  const sent: string[] = [];
  Object.assign(w.rt.sdk.threads, {
    send: async ({ input }: { input: { text?: string }[] }) => {
      sent.push(input.map((x) => x.text ?? "").join("\n"));
      return { delivery: "started" };
    },
  });
  Object.assign(w.rt.sdk.plugins, {
    experimental_discoverRpc: async () => [{ pluginId: "antigravity-plus" }],
    callRpc: async ({ method }: { method: string }) =>
      method.endsWith("listResources")
        ? {
            resources: [
              {
                id: "host",
                providerId: "antigravity-plus",
                accountKey: null,
                scope: { kind: "host", hostId: "host_1" },
              },
            ],
          }
        : {
            accountKey: null,
            observedAt: Date.now(),
            usage: {
              status: "ok",
              windows: [
                {
                  id: "0:Gemini 5h",
                  usedPercent: geminiUsed,
                  resetsAt: new Date(Date.now() + 3600000).toISOString(),
                },
                {
                  id: "1:Claude/GPT 5h",
                  usedPercent: 100,
                  resetsAt: null,
                },
              ],
            },
          },
  });
  await w.register("draft");
  reply(w.rt, "done");
  await w.rt.processThread("s", "worker");
  expect(w.t.state).toBe("running");
  expect(w.t.recovery?.cause).toBe("case-step");
  // When Gemini window is at 100%, worker stays parked.
  const afterDue = Date.parse(w.t.recovery!.until!) + 1000;
  setSystemTime(new Date(afterDue));
  await w.rt.decideLimits("s", afterDue);
  expect(w.t.recovery?.cause).toBe("case-step");
  expect(sent).toHaveLength(0);
  // When Gemini window is free (even with Claude/GPT at 100%), worker resumes.
  geminiUsed = 15;
  await w.rt.decideLimits("s", afterDue + 1000);
  expect(w.t.recovery).toBeNull();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("Resume only these incomplete steps");
  w.rt.dispose();
});

test("AGT-594: case-step with pages works on antigravity-plus anonymous quota and falls back to gemini-helium and codex", async () => {
  const w = await setup(0);
  w.t.provider = "antigravity-plus";
  w.t.model = "gemini-4-neon";
  Object.assign(w.rt.sdk.threads, {
    get: async ({ threadId }: { threadId: string }) => ({
      id: threadId,
      providerId: "antigravity-plus",
      environmentId: "env",
      projectId: "test",
      sectionId: "sec",
      visibility: "visible",
      status: "idle",
    }),
    defaultExecutionOptions: async () => ({
      model: "gemini-4-neon",
      permissionMode: "auto",
      reasoningLevel: "medium",
    }),
  });
  w.rt.settings.fallbackChain =
    "claude-code/claude-opus-5-5, antigravity-plus/gemini-4-neon, claude-code/claude-opus-5-5, codex/gpt-6.3-astra, antigravity-plus/gemini-helium";
  let geminiUsed = 25;
  let claudeUsed = 100;
  Object.assign(w.rt.sdk.providers, {
    models: async ({ providerId }: { providerId: string }) => ({
      models:
        providerId === "antigravity-plus"
          ? [
              { model: "gemini-4-neon", id: "gemini-4-neon" },
              { model: "gemini-helium", id: "gemini-helium" },
            ]
          : providerId === "claude-code"
            ? [{ model: "claude-opus-5-5", id: "claude-opus-5-5" }]
            : [{ model: "gpt-6.3-astra", id: "gpt-6.3-astra" }],
    }),
  });
  Object.assign(w.rt.sdk.plugins, {
    callRpc: async ({ pluginId, method }: { pluginId: string; method: string }) => {
      if (method.endsWith("listResources")) {
        return {
          resources: [
            {
              id: `res-${pluginId}`,
              providerId: pluginId,
              scope: { kind: "host", hostId: "host_1" },
              accountKey: pluginId === "antigravity-plus" ? null : `acct-${pluginId}`,
            },
          ],
        };
      }
      if (pluginId === "antigravity-plus") {
        return {
          accountKey: null,
          observedAt: Date.now(),
          usage: {
            status: "ok",
            windows: [
              {
                id: "0:Gemini 5h",
                usedPercent: geminiUsed,
                resetsAt: new Date(Date.now() + 3600000).toISOString(),
              },
              {
                id: "1:Gemini 7d",
                usedPercent: 40,
                resetsAt: new Date(Date.now() + 86400000).toISOString(),
              },
              { id: "2:Claude/GPT 5h", usedPercent: 0, resetsAt: null },
              {
                id: "3:Claude/GPT 7d",
                usedPercent: 100,
                resetsAt: new Date(Date.now() + 86400000).toISOString(),
              },
            ],
          },
        };
      }
      return {
        accountKey: `acct-${pluginId}`,
        observedAt: Date.now(),
        usage: {
          status: "ok",
          windows: [
            {
              id: "week",
              usedPercent: pluginId === "claude-code" ? claudeUsed : 15,
              resetsAt: new Date(Date.now() + 3600000).toISOString(),
            },
          ],
        },
      };
    },
  });

  // 1) Worker's own antigravity-plus/gemini-4-neon succeeds with anonymous quota and pages (opens: false).
  const p1 = await pages(w);
  const id1 = await p1.register();
  const ok = says({ status: "complete", result: "Pages verified." });
  const c1 = counted(ok);
  const out1 = await w.act({ id: id1, phase: "run" }, c1.wrapped);
  expect(out1.state).toBe("confirmed");
  expect(c1.calls.map((c) => `${c[3]!.provider}/${c[3]!.model}`)).toEqual([
    "antigravity-plus/gemini-4-neon",
  ]);

  // 2) Model-scoped limit on gemini-4-neon falls back to antigravity-plus/gemini-helium (also anonymous quota).
  const { stepInput } = await import("./checkPages.ts");
  const ev2 = `${evidence} (doc 2)`;
  const id2 = (
    await saveCaseFact(w.rt, "s", w.t, {
      ...approved,
      event: "10|2",
      steps: [
        { step: "validate", input: stepInput(ev2, p1.files), evidence: ev2, files: p1.files },
      ],
    })
  ).steps![0]!;
  const c2 = counted((...a) =>
    a[3]!.model === "gemini-4-neon"
      ? Promise.resolve({
          outage: "model limit",
          model: "antigravity-plus/gemini-4-neon",
          ms: 1,
          ended: "failed",
          limit: { kind: "limit", scope: "model", resetsAtMs: Date.now() + 3600000 },
        } as never)
      : ok(...a),
  );
  const out2 = await w.act({ id: id2, phase: "run", evidence: ev2 }, c2.wrapped);
  expect(out2.state).toBe("confirmed");
  expect(c2.calls.map((c) => `${c[3]!.provider}/${c[3]!.model}`)).toEqual([
    "antigravity-plus/gemini-4-neon",
    "antigravity-plus/gemini-helium",
  ]);

  // 3) When antigravity-plus Gemini quota and claude-code are both at 100%, falls back to codex.
  geminiUsed = 100;
  claudeUsed = 100;
  setSystemTime(new Date(Date.now() + 65000));
  const ev3 = `${evidence} (doc 3)`;
  const id3 = (
    await saveCaseFact(w.rt, "s", w.t, {
      ...approved,
      event: "10|3",
      steps: [
        { step: "validate", input: stepInput(ev3, p1.files), evidence: ev3, files: p1.files },
      ],
    })
  ).steps![0]!;
  const c3 = counted(ok);
  const out3 = await w.act({ id: id3, phase: "run", evidence: ev3 }, c3.wrapped);
  expect(out3.state).toBe("confirmed");
  expect(c3.calls.map((c) => `${c[3]!.provider}/${c[3]!.model}`)).toEqual(["codex/gpt-6.3-astra"]);
  w.rt.dispose();
});

test("AGT-594: worker on non-PAGE_PROVIDERS provider falls back to eligible PAGE_PROVIDERS instead of deadlocking", async () => {
  const w = await setup(0);
  w.t.provider = "unverified-provider";
  w.t.model = "custom-1";
  Object.assign(w.rt.sdk.threads, {
    get: async ({ threadId }: { threadId: string }) => ({
      id: threadId,
      providerId: "unverified-provider",
      environmentId: "env",
      projectId: "test",
      sectionId: "sec",
      visibility: "visible",
      status: "idle",
    }),
    defaultExecutionOptions: async () => ({
      model: "custom-1",
      permissionMode: "auto",
      reasoningLevel: "medium",
    }),
  });
  w.rt.settings.fallbackChain =
    "antigravity-plus/gemini-helium, claude-code/claude-fable-5-2, codex/gpt-6.3-astra";
  Object.assign(w.rt.sdk.providers, {
    models: async ({ providerId }: { providerId: string }) => ({
      models:
        providerId === "antigravity-plus"
          ? [{ model: "gemini-helium", id: "gemini-helium" }]
          : providerId === "claude-code"
            ? [{ model: "claude-fable-5-2", id: "claude-fable-5-2" }]
            : [{ model: "gpt-6.3-astra", id: "gpt-6.3-astra" }],
    }),
  });
  Object.assign(w.rt.sdk.plugins, {
    callRpc: async ({ pluginId, method }: { pluginId: string; method: string }) =>
      method.endsWith("listResources")
        ? {
            resources: [
              {
                id: `res-${pluginId}`,
                providerId: pluginId,
                scope: { kind: "host", hostId: "host_1" },
                accountKey: pluginId === "antigravity-plus" ? null : `acct-${pluginId}`,
              },
            ],
          }
        : pluginId === "antigravity-plus"
          ? {
              accountKey: null,
              observedAt: Date.now(),
              usage: {
                status: "ok",
                windows: [
                  {
                    id: "0:Gemini 5h",
                    usedPercent: 20,
                    resetsAt: new Date(Date.now() + 3600000).toISOString(),
                  },
                  { id: "2:Claude/GPT 5h", usedPercent: 0, resetsAt: null },
                ],
              },
            }
          : {
              accountKey: `acct-${pluginId}`,
              observedAt: Date.now(),
              usage: {
                status: "ok",
                windows: [
                  {
                    id: "week",
                    usedPercent: 10,
                    resetsAt: new Date(Date.now() + 3600000).toISOString(),
                  },
                ],
              },
            },
  });
  const id = await (await pages(w)).register();
  const c = counted(says({ status: "complete", result: "Verified via fallback." }));
  const out = await w.act({ id, phase: "run" }, c.wrapped);
  expect(out.state).toBe("confirmed");
  expect(c.calls.map((x) => `${x[3]!.provider}/${x[3]!.model}`)).toEqual([
    "antigravity-plus/gemini-helium",
  ]);
  w.rt.dispose();
});

/** An update without evidence from one routine; a second routine then hands over the same event. */
async function twoRoutines(local: boolean) {
  const w = await setup();
  const r2 = {
    id: "ingest",
    rev: 1,
    action: { brief: "[Case update] «Cases» with the files" },
    trigger: {},
    paused: null,
    authorised: [],
  } as unknown as Routine;
  r2.scopeHash = scopeHashOf(r2);
  const rec = w.rt.store.require("s");
  rec.routines.routines.push(r2);
  const t2 = {
    ...w.t,
    ref: "t_ingest",
    threadId: "worker2",
    routine: { ...w.t.routine!, id: r2.id, run: "run2" },
  } as Task;
  rec.tasks.tasks.push(t2);
  w.rt.roles.set("worker2", { slug: "s", role: "worker", ref: t2.ref });
  const handover = (t: Task, withEvidence: boolean) =>
    saveCaseFact(w.rt, "s", t, {
      ...approved,
      local,
      thread: local ? null : "thr_target",
      steps: [{ step: "validate", input: sha256(evidence), ...(withEvidence ? { evidence } : {}) }],
    });
  return { ...w, r2, t2, rec, handover };
}

test("a case thread runs a step whose evidence another routine supplied, also after the sender's task is pruned", async () => {
  const w = await twoRoutines(false);
  const { keyFor } = await import("./caseJournal.ts");
  const key = keyFor("test", "sample-01");
  // The update in the queue is the first routine's; the second one adds the step to it.
  await saveCaseFact(w.rt, "s", w.t, {
    ...approved,
    local: false,
    thread: "thr_target",
    steps: [],
  });
  await w.handover(w.t2, true);
  const fact = transaction(w.rt.store.root, (j) => {
    const c = j.cases[key]!;
    c.flight = {
      key: "flight",
      generation: 1,
      dest: { provider: "codex", model: "m", account: "a", thread: "thr_target", reasoning: "" },
      fact: c.pending[0]!.id,
      cursor: 0,
      at: Date.now(),
      phase: "processing",
    };
    return c.pending[0]!;
  });
  expect(fact.routine).toBe("routine");
  const id = fact.steps![0]!;
  const run = () => caseStep(w.rt, "thr_target", undefined, { id, phase: "run" }, w.runner);
  // Only the ten newest routine runs are kept: the sender's may be gone by now.
  w.rec.tasks.tasks = [];
  // The update's own routine still decides.
  const r = w.rec.routines.routines[0]!;
  r.paused = "user" as never;
  await expect(run()).rejects.toThrow("Inactive case scope");
  r.paused = null;
  r.action.brief += " changed";
  await expect(run()).rejects.toThrow("Inactive case scope");
  r.scopeHash = scopeHashOf(r);
  await expect(run()).rejects.toThrow("Inactive case scope");
  r.action.brief = r.action.brief.replace(" changed", "");
  r.scopeHash = scopeHashOf(r);
  expect((await run()).state).toBe("confirmed");
});

test("a run does its own step on an event another routine registered first", async () => {
  const w = await twoRoutines(true);
  const [id] = (await w.handover(w.t, true)).steps!;
  await w.handover(w.t2, true);
  const run = () => caseStep(w.rt, "worker2", w.t2, { id, phase: "run", evidence }, w.runner);
  // Its routine was changed after this run started.
  w.r2.rev = 2;
  await expect(run()).rejects.toThrow("Inactive case scope");
  w.r2.rev = 1;
  expect((await run()).state).toBe("confirmed");
});

test("AGT-596: only the case thread is left: the run ends at once, its slot is free", async () => {
  for (const status of ["done", "nothing"]) {
    const w = await setup();
    await saveCaseFact(w.rt, "s", w.t, { ...routed, steps: [need("validate", true)] });
    reply(w.rt, status);
    await w.rt.processThread("s", "worker");
    expect(w.t.state).toBe("done");
    expect(w.t.recovery ?? null).toBeNull();
    expect(w.t.caseWait).toBeUndefined();
    expect(w.t.result?.text).not.toContain("Not confirmed");
    if (status === "done") expect(w.t.result?.text).toBe("All other cases are done.");
    const key = await caseKeyOf();
    expect(transaction(w.rt.store.root, (j) => j.cases[key]!.pending)).toHaveLength(1);
  }
});

test("AGT-596: a write the case thread has begun does not fail the run", async () => {
  const w = await setup();
  await saveCaseFact(w.rt, "s", w.t, { ...routed, steps: [need("draft", true)] });
  transaction(w.rt.store.root, (j) => {
    Object.values(j.steps!)[0]!.expected = sha256("x");
  });
  reply(w.rt, "done");
  await w.rt.processThread("s", "worker");
  expect(w.t.state).toBe("done");
});

test("AGT-596: own step and a delivery: waits for its own step only, then tells the first report", async () => {
  const w = await setup();
  const id = await w.register("validate");
  await saveCaseFact(w.rt, "s", w.t, { ...routed, event: "11|1", steps: [need("validate", true)] });
  reply(w.rt, "done");
  await w.rt.processThread("s", "worker");
  expect(w.t.state).toBe("running");
  w.t.recovery = null;
  transaction(w.rt.store.root, (j) => {
    const s = j.steps![id]!;
    s.receipt = { kind: "checked", executor: "e", input: s.input, hash: "h" };
  });
  reply(w.rt, "done", 10, "The check is confirmed.");
  await w.rt.processThread("s", "worker");
  expect(w.t.state).toBe("done");
  expect(w.t.result?.text).toContain("All other cases are done.");
  expect(w.t.result?.text).toContain("The check is confirmed.");
});

test("AGT-596: the case thread's step runs after the run is pruned", async () => {
  const { driveCase } = await import("./caseDelivery.ts");
  const w = await setup();
  const key = await caseKeyOf();
  Object.assign(w.rt.sdk.threads, {
    send: async () => ({ delivery: "queued", queuedMessage: { id: "q" } }),
  });
  await saveCaseFact(w.rt, "s", w.t, { ...routed, steps: [need("validate", true)] });
  await driveCase(w.rt, key);
  const c = transaction(w.rt.store.root, (j) => j.cases[key]!);
  expect(c.flight).toBeDefined();
  w.rt.store.require("s").tasks.tasks = [];
  const out = await caseStep(
    w.rt,
    c.flight!.dest.thread,
    undefined,
    { id: c.pending[0]!.steps![0]!, phase: "run", evidence },
    w.runner,
  );
  expect(out.state).toBe("confirmed");
});

test("AGT-596: each delivery in doubt is told, also the second one of a case", async () => {
  const { driveCase } = await import("./caseDelivery.ts");
  const w = await setup();
  const key = await caseKeyOf();
  Object.assign(w.rt.sdk.threads, {
    send: async () => ({ delivery: "queued", queuedMessage: { id: "q" } }),
    queuedMessages: { list: async () => [] },
  });
  for (const event of ["10|1", "10|2"]) {
    await saveCaseFact(w.rt, "s", w.t, { ...routed, event, steps: [] });
    await driveCase(w.rt, key);
    transaction(w.rt.store.root, (j) => {
      j.cases[key]!.flight!.at -= 200000;
      j.cases[key]!.due = 0;
    });
    await driveCase(w.rt, key);
    expect(transaction(w.rt.store.root, (j) => j.cases[key]!.hold)).toContain("Unconfirmed");
    transaction(w.rt.store.root, (j) => {
      delete j.cases[key]!.hold;
      j.cases[key]!.pending = [];
    });
  }
  const told = w.rt.store
    .view("s")
    .filter((e) => JSON.stringify(e).includes("Unconfirmed outcome"));
  expect(told).toHaveLength(2);
  const { chatTier } = await import("./chatTier.ts");
  const { countsForUnread } = await import("./unread.ts");
  for (const e of told as PublicEntry[]) {
    expect(e).toMatchObject({ kind: "notice", level: "error" });
    // In sight, not folded into «Activity»; the unread count does not move.
    expect(chatTier(e)).toBe("talk");
    expect(countsForUnread(e)).toBe(false);
  }
});

test("AGT-596: a run parked by the earlier version for a case thread ends at the next look", async () => {
  const w = await setup();
  await saveCaseFact(w.rt, "s", w.t, { ...routed, steps: [need("validate", true)] });
  reply(w.rt, "done");
  const now = Date.now();
  w.t.caseWait = {
    since: new Date(now).toISOString(),
    cursor: 0,
    report: { text: "All other cases are done.", files: [] },
  };
  w.t.eventCursor = 100;
  w.t.recovery = {
    phase: "waiting",
    step: "park",
    cause: "case-step",
    since: new Date(now).toISOString(),
    until: new Date(now + 300000).toISOString(),
  };
  await w.rt.decideLimits("s", now);
  expect(w.t.state).toBe("done");
  expect(w.t.result?.text).toBe("All other cases are done.");
});

test("AGT-596: the limit of the wait for an own step fires on its timer", async () => {
  const start = new Date("2026-12-22T12:00:00Z");
  setSystemTime(start);
  const w = await setup();
  await w.register("validate");
  const armed: { key: string; ms: number; run: () => void }[] = [];
  const set = w.rt.timers.set.bind(w.rt.timers);
  w.rt.timers.set = (group, key, ms, run) =>
    group === "case-wait" ? void armed.push({ key, ms, run }) : set(group, key, ms, run);
  // Held again 10 s before the limit: the 20 s floor of the next look must not outlast it.
  for (const at of [0, 30 * 60_000 - 10_000]) {
    setSystemTime(new Date(start.getTime() + at));
    w.t.recovery = null;
    w.t.eventCursor = 0;
    reply(w.rt, "done");
    await w.rt.processThread("s", "worker");
    expect(w.t.state).toBe("running");
  }
  expect(armed.map(({ key, ms }) => [key, ms])).toEqual([
    [`s/${w.t.ref}`, 30 * 60_000 + 1000],
    [`s/${w.t.ref}`, 11_000],
  ]);
  setSystemTime(new Date(start.getTime() + 30 * 60_000 + 1000));
  armed[1]!.run();
  await w.rt.store.run("s", async () => {});
  expect(w.t.state).toBe("done");
  expect(w.t.result?.text).toContain("1 check(s) of this run.");
});

test("AGT-596: the next run starts while a delivery is alive, not while an own step is", async () => {
  const { fireRoutine } = await import("./routines.ts");
  for (const own of [true, false]) {
    const w = await setup();
    if (own) await w.register("validate");
    else await saveCaseFact(w.rt, "s", w.t, { ...routed, steps: [need("validate", true)] });
    reply(w.rt, "done");
    await w.rt.processThread("s", "worker");
    let spawned = 0;
    Object.assign(w.rt.sdk.threads, {
      spawn: async () => ({ id: `next${++spawned}`, environmentId: "env" }),
    });
    const r = w.rt.store.require("s").routines.routines[0]!;
    Object.assign(r, { title: "Cases", trigger: { type: "interval", minutes: 60 } });
    Object.assign(r.action, {
      where: { mode: "scratch" },
      title: "Cases",
      provider: "codex",
      model: models[2],
    });
    r.scopeHash = scopeHashOf(r);
    const out = await fireRoutine(w.rt, "s", "routine", {
      cause: "panel",
      now: Date.now(),
      scheduledFor: null,
    });
    expect(out.code === "busy").toBe(own);
    if (!own) {
      const key = await caseKeyOf();
      expect(transaction(w.rt.store.root, (j) => j.cases[key]!.pending)).toHaveLength(1);
      expect(out).toMatchObject({ status: "started" });
    }
  }
});

test("AGT-596, AGT-622: a delivery in doubt fails the run that made it, not the runs that only meet it again", async () => {
  const { settleRun } = await import("./routines.ts");
  const w = await setup();
  const key = await caseKeyOf();
  const routines = w.rt.store.require("s").routines;
  const r = routines.routines[0]!;
  r.failures = 0;
  w.rt.onRoutineSettled = (slug, task) => settleRun(w.rt, slug, task);
  let seq = 1;
  const run = async (events: string[], steps: unknown[] = [], over = {}) => {
    const id = `run${seq}`;
    routines.runs.push({ id, routineId: r.id, status: "running" } as never);
    Object.assign(w.t, { state: "running", result: null, caseWait: undefined });
    w.t.routine = { ...w.t.routine!, run: id };
    for (const event of events)
      await saveCaseFact(w.rt, "s", w.t, { ...routed, event, steps, ...over });
    transaction(w.rt.store.root, (j) => {
      j.cases[key]!.hold ??= "Unconfirmed outcome. Check the case before retrying.";
    });
    reply(w.rt, "done", seq);
    seq += 10;
    await w.rt.processThread("s", "worker");
    expect(w.t.result?.text).toStartWith("All other cases are done.");
  };
  const fails = () => {
    expect(w.t.state).toBe("failed");
    expect(w.t.result?.text).toContain("Case thread has not confirmed processing.");
  };
  const passes = () => {
    expect(w.t.state).toBe("done");
    expect(w.t.result?.text).toBe(
      `All other cases are done.\n\nCase ${key.slice(0, 12)} is held: Unconfirmed outcome. Check the case before retrying.`,
    );
  };
  await run(["10|1"]);
  fails();
  expect(r.failures).toBe(1);
  // Told twice in one run, it is still one update and one line.
  for (const events of [["10|1"], ["10|1", "10|1"], ["10|1"]]) {
    await run(events);
    passes();
  }
  expect(r).toMatchObject({ failures: 0, paused: null });
  // A run that never met the case says nothing of it.
  await run(["11|1"], [], { caseKey: "sample-02" });
  expect(w.t.result?.text).toBe("All other cases are done.");
  // An update of its own behind the hold: the run answers for it, also when it tells it twice.
  await run(["10|1", "10|2", "10|2"], [need("extract")]);
  fails();
  // The same steps again are nothing new; evidence, a check or other material is.
  const other = { step: "validate", input: sha256("other"), evidence: "other" };
  for (const steps of [
    [need("extract", true)],
    [need("extract", true), need("validate", true)],
    [need("extract", true), other],
  ]) {
    await run(["10|2"], steps);
    fails();
    await run(["10|2"], steps);
    passes();
  }
  // So is a check for the very update in doubt, which cannot take it any more: the run that
  // brought it fails, the same words again do not stop the routine.
  await run(["10|1"], [need("validate", true)]);
  fails();
  for (let i = 0; i < 3; i++) {
    await run(["10|1"], [need("validate", true)]);
    passes();
  }
  expect(r).toMatchObject({ failures: 0, paused: null });
  // Another hold is not a delivery in doubt: it fails every run, as before.
  transaction(w.rt.store.root, (j) => {
    j.cases[key]!.hold = "Multiple bound reserves";
  });
  await run(["10|1"]);
  fails();
});

test("AGT-598: runs that only meet an update held without progress do not fail or pause the routine", async () => {
  const { settleRun } = await import("./routines.ts");
  const { STALLED } = await import("./caseJournal.ts");
  const w = await setup();
  const key = await caseKeyOf();
  const routines = w.rt.store.require("s").routines;
  const r = routines.routines[0]!;
  r.failures = 0;
  w.rt.onRoutineSettled = (slug, task) => settleRun(w.rt, slug, task);
  for (let n = 0; n < 4; n++) {
    const id = `run${n}`;
    // Each run has a thread of its own; only the first one handed the update over.
    transaction(w.rt.store.root, (j) => {
      if (n) Object.assign(j.cases[key]!.pending[0]!, { sender: "earlier" });
    });
    routines.runs.push({ id, routineId: r.id, status: "running" } as never);
    Object.assign(w.t, { state: "running", result: null, caseWait: undefined });
    w.t.routine = { ...w.t.routine!, run: id };
    await saveCaseFact(w.rt, "s", w.t, { ...routed, steps: [] });
    transaction(w.rt.store.root, (j) => {
      j.cases[key]!.hold ??= STALLED;
    });
    reply(w.rt, "done", 1 + n * 10);
    await w.rt.processThread("s", "worker");
    expect(w.t.state).toBe("done");
  }
  expect(r).toMatchObject({ failures: 0, paused: null });
});

test("AGT-596: the held report is told once; a later message in the thread does not repeat it", async () => {
  const w = await setup();
  const id = await w.register("validate");
  reply(w.rt, "done");
  await w.rt.processThread("s", "worker");
  expect(w.t.state).toBe("running");
  Object.assign(w.t, { recovery: null, recoveryNote: null });
  transaction(w.rt.store.root, (j) => {
    const s = j.steps![id]!;
    s.receipt = { kind: "checked", executor: "e", input: s.input, hash: "h" };
  });
  reply(w.rt, "done", 10, "The check is confirmed.");
  await w.rt.processThread("s", "worker");
  expect(w.t.result?.text).toBe("All other cases are done.\n\nThe check is confirmed.");
  Object.assign(w.t, { state: "running", result: null });
  reply(w.rt, "done", 20, "An answer to the user.");
  await w.rt.processThread("s", "worker");
  expect(w.t.result?.text).toBe("An answer to the user.");
});

test("AGT-596: a run held with nothing new stays quiet once its own step is confirmed", async () => {
  for (const resumed of [false, true]) {
    const w = await setup();
    Object.assign(w.rt.sdk.threads, { archive: async () => ({}) });
    const id = await w.register("validate");
    reply(w.rt, "nothing");
    await w.rt.processThread("s", "worker");
    expect(w.t.state).toBe("running");
    transaction(w.rt.store.root, (j) => {
      const s = j.steps![id]!;
      s.receipt = { kind: "checked", executor: "e", input: s.input, hash: "h" };
    });
    if (resumed) {
      w.t.recovery = null;
      reply(w.rt, "nothing", 10, "Still nothing new.");
      await w.rt.processThread("s", "worker");
    } else await w.rt.decideLimits("s", Date.now());
    expect(w.t.routine?.quiet).toBe(true);
    expect(w.t.result?.text ?? "").toBe("");
  }
});

/** A run whose case is held by a delivery in doubt that an earlier run made. */
async function inDoubt() {
  const w = await setup();
  const sent: string[] = [];
  Object.assign(w.rt.sdk.threads, {
    archive: async () => ({}),
    send: async ({ input }: { input: unknown }) => {
      sent.push(JSON.stringify(input));
      return {};
    },
  });
  const key = await caseKeyOf();
  const hold = "Unconfirmed outcome. Check the case before retrying.";
  let seq = 1;
  const meet = async (steps: unknown[] = []) => {
    Object.assign(w.t, { state: "running", result: null, caseWait: undefined });
    w.t.routine = { ...w.t.routine!, run: `run${seq}` };
    await saveCaseFact(w.rt, "s", w.t, { ...routed, steps });
    transaction(w.rt.store.root, (j) => {
      j.cases[key]!.hold ??= hold;
    });
  };
  const say = async (status: string, text?: string) => {
    reply(w.rt, status, seq, text);
    seq += 10;
    await w.rt.processThread("s", "worker");
  };
  await meet();
  await say("done");
  expect(w.t.state).toBe("failed");
  return { ...w, sent, meet, say, line: `Case ${key.slice(0, 12)} is held: ${hold}` };
}

test("AGT-622: evidence that does not match its input is not remembered as told", async () => {
  const w = await inDoubt();
  const good = need("validate", true);
  const ends = async (steps: unknown[], state: string) => {
    await w.meet(steps);
    await w.say("done");
    expect(w.t.state).toBe(state as never);
  };
  // Refused every time: it brings nothing the case could ever take.
  for (let i = 0; i < 2; i++) await ends([{ ...good, evidence: "other material" }], "failed");
  // The first valid evidence is this run's own; only the same again is nothing new.
  await ends([good], "failed");
  await ends([good], "done");
  expect(w.t.result?.text).toContain(w.line);
  // Nor does it pass once the valid one is known, in one run or in two calls of it.
  await ends([{ ...good, evidence: "other material" }], "failed");
  await w.meet([good]);
  await saveCaseFact(w.rt, "s", w.t, { ...routed, steps: [{ ...good, evidence: "other" }] });
  await w.say("done");
  expect(w.t.state).toBe("failed");
});

const REPORT = "Остальные дела готовы.";

test("AGT-622: a report carries the line of the held case, once", async () => {
  const w = await inDoubt();
  await w.meet();
  await w.say("done", REPORT);
  expect(w.sent).toEqual([]);
  expect(w.t.state).toBe("done");
  expect(w.t.routine?.quiet).not.toBe(true);
  expect(w.t.result?.text).toBe(`${REPORT}\n\n${w.line}`);
  // A later message in the thread is not a report.
  Object.assign(w.t, { state: "running", result: null });
  await w.say("done", "Ответ на вопрос.");
  expect(w.t.result?.text).toBe("Ответ на вопрос.");
});

test("AGT-622: a wait that ran out and a held case are both told", async () => {
  const start = new Date("2026-12-16T09:07:00Z");
  setSystemTime(start);
  const w = await inDoubt();
  await w.meet();
  await w.register("validate", "own check", "12|1");
  await w.say("done", REPORT);
  expect(w.t.recovery?.cause).toBe("case-step");
  setSystemTime(new Date(start.getTime() + 31 * 60_000));
  await w.rt.decideLimits("s", Date.now());
  expect(w.t.state).toBe("done");
  expect(w.t.result?.text).toStartWith(`${REPORT}\n\nNot confirmed within`);
  expect(w.t.result?.text).toEndWith(w.line);
});

test("AGT-622: a run with nothing new stays quiet when it only met the held case", async () => {
  const w = await inDoubt();
  await w.meet();
  await w.say("nothing", "");
  expect(w.t.state).toBe("done");
  expect(w.t.routine?.quiet).toBe(true);
  expect(w.t.result?.text ?? "").toBe("");
});

test("AGT-645: an empty answer to a retry that an older build sent takes back a report: the held case is told", async () => {
  const { settleRun } = await import("./routines.ts");
  for (const retried of [true, false]) {
    const w = await inDoubt();
    await w.meet();
    const routines = w.rt.store.require("s").routines;
    const run = { id: w.t.routine!.run, routineId: routines.routines[0]!.id, status: "running" };
    routines.runs.push(run as never);
    w.rt.onRoutineSettled = (slug, task) => settleRun(w.rt, slug, task);
    // As stored by that build; an earlier revision's retry says nothing about this answer.
    Object.assign(w.t, { languageRetried: retried ? w.t.revision : w.t.revision - 1 });
    const before = w.rt.store.view("s").length;
    await w.say("nothing", "");
    const cards = w.rt.store.view("s").slice(before);
    expect(w.sent).toEqual([]);
    expect(run.status).toBe(retried ? "reported" : "quiet");
    expect(!!w.t.routine?.quiet).toBe(!retried);
    expect(cards).toHaveLength(retried ? 1 : 0);
    if (retried) expect(cards[0]).toMatchObject({ kind: "task", event: "result", text: w.line });
  }
});

test("AGT-645: a held report that was published is not published again by a later end", async () => {
  for (const first of ["done", "failed"]) {
    const start = new Date("2026-12-16T09:07:00Z");
    setSystemTime(start);
    const w = await setup();
    const id = await w.register("draft");
    // A write with no receipt fails the run; without one the wait only runs out.
    const written = () =>
      transaction(w.rt.store.root, (j) => {
        j.steps![id]!.expected = sha256("text");
      });
    const cards = (event: string) =>
      w.rt.store.view("s").filter((e) => e.kind === "task" && e.event === event);
    reply(w.rt, "done", 1, REPORT);
    await w.rt.processThread("s", "worker");
    expect(w.t.recovery?.cause).toBe("case-step");
    if (first === "failed") written();
    setSystemTime(new Date(start.getTime() + 31 * 60_000));
    await w.rt.decideLimits("s", Date.now());
    expect(w.t.state).toBe(first as never);
    expect(JSON.stringify(cards(first === "done" ? "result" : "failed"))).toContain(REPORT);
    // A follow-up revives the work; its step has a write and no receipt.
    Object.assign(w.t, { state: "running", result: null, revision: w.t.revision + 1 });
    if (first === "done") written();
    reply(w.rt, "done", 10, "An answer to the user.");
    await w.rt.processThread("s", "worker");
    expect(w.t.state).toBe("failed");
    const last = JSON.stringify(cards("failed").at(-1));
    expect(last).toContain("An answer to the user.");
    expect(last).toContain("Incomplete: ");
    expect(w.rt.store.view("s").filter((e) => JSON.stringify(e).includes(REPORT))).toHaveLength(1);
  }
});
