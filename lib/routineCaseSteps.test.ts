import { afterEach, expect, setSystemTime, test } from "bun:test";
import { saveCaseFact } from "./caseDelivery.ts";
import { transaction } from "./caseJournal.ts";
import { caseProblem, caseStep } from "./caseSteps.ts";
import { fakeRuntime } from "./fakes.ts";
import { sha256 } from "./ids.ts";
import { scopeHashOf } from "./routines.ts";
import { Runtime } from "./runtime.ts";
import type { Routine, Task } from "./types.ts";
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
  expect(caseProblem(self.rt, "s", self.t)).toBeTruthy();
  expect(transaction(self.rt.store.root, (j) => j.steps?.[sid]?.receipt)).toBeUndefined();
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
  expect(caseProblem(w.rt, "s", w.t)).toBeTruthy();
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
  const out = await saveCaseFact(w.rt, "s", w.t, {
    ...approved,
    local: false,
    steps: [need("extract"), need("validate")],
  });
  expect(out.state).toBe("review");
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
    await saveCaseFact(w.rt, "s", w.t, { ...routed, steps: [need("validate", true)] });
    reply(w.rt, status);
    await w.rt.processThread("s", "worker");
    expect(w.t.state).toBe("running");
    expect(w.t.recovery?.cause).toBe("case-step");
    await w.rt.decideLimits("s", start.getTime() + 29 * 60_000);
    expect(w.t.state).toBe("running");
    setSystemTime(new Date(start.getTime() + 31 * 60_000));
    await w.rt.decideLimits("s", Date.now());
    expect(w.t.state).toBe("done");
    expect(w.t.result?.text).toContain("All other cases are done.");
    expect(w.t.result?.text).toContain("30 min");
    expect(w.t.result?.text).toContain("0 check(s) of this run, 1 update(s)");
    // The update goes on in its own queue after the run.
    const key = await caseKeyOf();
    expect(transaction(w.rt.store.root, (j) => j.cases[key]!.pending)).toHaveLength(1);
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
    expect(w.t.result?.text).toContain("1 check(s) of this run, 0 update(s)");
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
  const run = { id: "run", routineId: r.id, status: "running" };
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

test("AGT-563: `done` with no record fails in plain words, unless other work told every message", async () => {
  const w = await probeRun(["10|1"]);
  w.t.language = "Russian";
  await w.end("done", "Проверил сообщения.");
  expect(w.t.state).toBe("failed");
  expect(w.t.result?.text).toContain("Запуск не записал, чем закончилась проверка сообщений.");
  expect(w.r.failures).toBe(3);

  const told = await probeRun(["10|1"]);
  told.tellAll();
  await told.end("done", "Checked the messages.");
  expect(told.run.status).toBe("quiet");
  expect(told.r.failures).toBe(0);
});

test("AGT-563: a scheduled run that answers nothing must still record its scan", async () => {
  const w = await setup();
  reply(w.rt, "nothing", 1, "");
  await w.rt.processThread("s", "worker");
  expect(w.t.state).toBe("failed");
});
