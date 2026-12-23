// AGT-606 (WP6): one independent reading of given material by another model.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CheckInput, independentCheck } from "./check.ts";
import { loadPages } from "./checkPages.ts";
import { storedChecks } from "./checkStore.ts";
import { fakeRuntime, tick } from "./fakes.ts";
import { sha256 } from "./ids.ts";
import type { Task } from "./types.ts";
import type { PromptOutcome, runPrompt } from "./verify.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "check-")));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const work = join(home, "work");
mkdirSync(work);

const ids = ["claude-code", "codex", "other"];
const HOUR = 3_600_000;
const input: CheckInput = { instruction: "Compare the two lines.", material: "one\none" };
const say = (result: string, over: object = {}) =>
  JSON.stringify({ status: "complete", result, missing: [], ...over });
type Answer = Partial<Extract<PromptOutcome, { text: string }>> | PromptOutcome | "hang";

/** Caller `thr_w` runs on codex/m; the chain is claude-code/m, codex/m, other/m. */
async function setup() {
  const usage: Record<string, number | null> = {};
  const resets: Record<string, number> = {};
  const { rt, store } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        providerId: "codex",
        environmentId: "env",
      }),
      defaultExecutionOptions: async () => ({ model: "m", reasoningLevel: "medium" }),
    },
    {
      environments: { get: async () => ({ hostId: "host_1", status: "ready", path: work }) },
      providers: {
        list: async () => ids.map((id) => ({ id, available: true, capabilities: {} })),
        models: async () => ({ models: [{ model: "m", id: "m", displayName: "M" }] }),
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
                      usedPercent: pluginId in usage ? usage[pluginId] : 10,
                      resetsAt: new Date(resets[pluginId] ?? Date.now() + HOUR).toISOString(),
                    },
                  ],
                },
              },
      },
    },
  );
  rt.settings.fallbackChain = "claude-code/m, codex/m; codex/m, other/m";
  const task = { ref: "t_w", threadId: "thr_w", provider: "codex", model: "m", state: "running" };
  store.require("s").tasks.tasks.push(task as unknown as Task);
  const answers: Record<string, Answer> = {};
  const asked: { executor: string; prompt: string; timeoutSec: number; pages: Buffer[] }[] = [];
  const invoke = (async (_rt, prompt, _title, pick) => {
    const executor = `${pick!.provider}/${pick!.model}`;
    asked.push({
      executor,
      prompt,
      timeoutSec: pick!.timeoutSec!,
      pages: (pick!.pages ?? []).map((p) => p.bytes),
    });
    const a = answers[pick!.provider] ?? { text: say("equal") };
    if (a === "hang") return new Promise<never>(() => {});
    return { model: executor, ms: 1, executor: "thr_v", ...a } as PromptOutcome;
  }) as typeof runPrompt;
  const check = (over: Partial<CheckInput> = {}, threadId: string | undefined = "thr_w") =>
    independentCheck(rt, threadId, { ...input, ...over }, { invoke });
  return { rt, store, usage, resets, answers, asked, check, invoke };
}
let n = 0;
function page() {
  const bytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(`page ${++n}`),
  ]);
  const path = join(work, `p${n}.png`);
  writeFileSync(path, bytes);
  return { path, sha256: sha256(bytes) };
}

test("AGT-606: the first model that is not the caller's answers; the receipt names it, not a thread", async () => {
  const x = await setup();
  expect(await x.check()).toEqual({
    state: "complete",
    result: "equal",
    missing: [],
    provider: "claude-code",
    model: "m",
    inputHash: sha256(JSON.stringify([input.instruction, input.material, []])),
  });
  expect(x.asked[0]!.timeoutSec).toBeGreaterThan(110);
  expect(x.asked[0]!.timeoutSec).toBeLessThanOrEqual(120);
  // A terminal, the agent's own chat and a malformed input start nothing.
  await expect(
    independentCheck(x.rt, undefined, input, { invoke: x.invoke }),
  ).rejects.toMatchObject({ code: "forbidden" });
  await expect(x.check({}, "thr_fd")).rejects.toMatchObject({ code: "forbidden" });
  for (const bad of [{ avoid: ["codex"] }, { instruction: " " }, { extra: 1 }, { timeoutSec: 0 }])
    await expect(x.check(bad as object)).rejects.toMatchObject({ code: "usage" });
  expect(x.asked).toHaveLength(1);
});

test("AGT-606: a limit and an unknown quota pass to the next model; the caller's own never answers", async () => {
  const x = await setup();
  x.usage["claude-code"] = 100;
  expect(await x.check()).toMatchObject({ state: "complete", provider: "other" });
  const soon = Date.now() + 600_000;
  const y = await setup();
  y.usage.other = null;
  y.answers["claude-code"] = {
    outage: "limit",
    model: "m",
    ms: 1,
    limit: { kind: "limit", scope: "account", resetsAtMs: soon },
  } as PromptOutcome;
  const out = await y.check();
  expect(out).toMatchObject({ state: "unavailable", provider: null, model: null, missing: [] });
  expect(out.result).toContain(new Date(soon).toISOString());
  expect(y.asked.map((a) => a.executor)).toEqual(["claude-code/m"]);
  expect(storedChecks(y.store, "s", out.inputHash)).toEqual([]);
});

test("AGT-606: a tool used, a failed run and a malformed answer are no answer", async () => {
  for (const bad of [
    { tool: "commandExecution" },
    { outage: "the check's turn failed", ended: "failed" },
    { text: "equal" },
    { text: `Here it is: ${say("equal")}` },
    { text: say("equal", { missing: "none" }) },
    { text: say("equal", { status: "done" }) },
    { text: say(" ") },
    { text: say("equal", { missing: ["line 3"] }) },
    { text: say("equal", { note: "extra" }) },
  ]) {
    const x = await setup();
    // As runPrompt answers: only a finished turn has a text.
    x.answers["claude-code"] = bad as Answer;
    x.answers.other = { text: `\`\`\`json\n${say("second")}\n\`\`\`` };
    const out = await x.check();
    expect(out, JSON.stringify(bad)).toMatchObject({ provider: "other", result: "second" });
    expect(storedChecks(x.store, "s", out.inputHash).map((r) => r.executor)).toEqual(["other/m"]);
  }
});

test("AGT-606: one deadline covers the whole walk, also when a model or a quota read hangs", async () => {
  const x = await setup();
  x.answers["claude-code"] = "hang";
  const started = Date.now();
  expect(await x.check({ timeoutSec: 0.1 })).toMatchObject({ state: "unavailable" });
  expect(Date.now() - started).toBeLessThan(600);
  expect(x.asked).toHaveLength(1);
  const y = await setup();
  y.rt.executorQuota = () => new Promise<never>(() => {});
  expect(await y.check({ timeoutSec: 0.05 })).toMatchObject({ state: "unavailable" });
  expect(y.asked).toHaveLength(0);
});

test("AGT-606: a stored answer is only for this agent, and never from a model the caller excludes", async () => {
  const x = await setup();
  x.answers["claude-code"] = { text: say("kept-1") };
  const first = await x.check();
  expect(await x.check()).toEqual(first);
  expect(x.asked).toHaveLength(1);
  expect(statSync(join(x.store.root, "delivery.sqlite")).mode & 0o777).toBe(0o600);
  // In `avoid`, with no other model free: nothing of the stored answer is told.
  x.usage.other = 100;
  const avoided = await x.check({ avoid: ["claude-code/m"] });
  expect(avoided.state).toBe("unavailable");
  expect(JSON.stringify(avoided)).not.toContain("kept-1");
  // The caller now runs on the model that answered.
  const own = await setup();
  own.answers["claude-code"] = { text: say("kept-2") };
  await own.check();
  own.usage.codex = 100;
  own.usage.other = 100;
  own.rt.sdk.threads.defaultExecutionOptions = (async () => ({ model: "m" })) as never;
  own.rt.sdk.threads.get = (async () => ({
    providerId: "claude-code",
    environmentId: "env",
  })) as never;
  const mine = await own.check();
  expect(mine.state).toBe("unavailable");
  expect(JSON.stringify(mine)).not.toContain("kept-2");
  // Another agent does not see the row.
  expect(storedChecks(x.store, "another", first.inputHash)).toEqual([]);
});

test("AGT-606: a model is excluded under each of its catalog names, for a new run and a stored answer", async () => {
  const caller = (x: Awaited<ReturnType<typeof setup>>, model: string) => {
    x.rt.sdk.threads.get = (async () => ({
      providerId: "claude-code",
      environmentId: "env",
    })) as never;
    x.rt.sdk.threads.defaultExecutionOptions = (async () => ({ model })) as never;
  };
  const catalog = async () => ({
    models: [
      { model: "m", id: "m-id", displayName: "First" },
      { model: "n", id: "n-id", displayName: "Second" },
    ],
  });
  for (const warm of [false, true])
    for (const by of ["caller", "avoid"]) {
      const x = await setup();
      x.rt.settings.fallbackChain = "codex/m, claude-code/m";
      x.rt.sdk.providers.models = catalog as never;
      x.answers["claude-code"] = { text: say("kept-4") };
      if (warm) expect((await x.check()).result).toBe("kept-4");
      if (by === "caller") {
        caller(x, "m-id");
        x.usage.codex = 100;
      }
      const out = await x.check(by === "avoid" ? { avoid: ["claude-code/m-id"] } : {});
      expect(out.state, `${by}, stored: ${warm}`).toBe("unavailable");
      expect(JSON.stringify(out)).not.toContain("kept-4");
      expect(x.asked).toHaveLength(warm ? 1 : 0);
    }
  // Another model of the provider stays allowed, also when the catalog lacks the excluded name.
  for (const avoid of ["claude-code/n-id", "claude-code/retired"]) {
    const x = await setup();
    x.rt.sdk.providers.models = catalog as never;
    expect(await x.check({ avoid: [avoid] })).toMatchObject({ provider: "claude-code" });
  }
  // The catalog cannot be read: the names cannot be compared, so the stored answer is not told.
  const x = await setup();
  x.rt.sdk.providers.models = catalog as never;
  x.answers["claude-code"] = { text: say("kept-5") };
  await x.check();
  x.rt.sdk.providers.models = (async () => {
    throw new Error("down");
  }) as never;
  const out = await x.check({ avoid: ["claude-code/m-id"] });
  expect(out.state).toBe("unavailable");
  expect(JSON.stringify(out)).not.toContain("kept-5");
  // With nothing of that provider excluded, the stored answer needs no catalog.
  expect((await x.check()).result).toBe("kept-5");
});

test("AGT-606: an insufficient answer is final for this material and keeps what is missing", async () => {
  const x = await setup();
  x.answers["claude-code"] = {
    text: say("half", { status: "insufficient", missing: ["line 3"] }),
  };
  const out = await x.check();
  expect(out).toMatchObject({ state: "insufficient", result: "half", missing: ["line 3"] });
  expect(await x.check()).toEqual(out);
  expect(x.asked).toHaveLength(1);
});

test("AGT-606: pages go only to a model that can see them, and each must be opened", async () => {
  const x = await setup();
  const files = [page(), page()];
  x.answers["claude-code"] = { text: say("blind"), opened: 0 };
  // The caller's own model is excluded, «other» may not see pages.
  expect(await x.check({ files })).toMatchObject({ state: "unavailable" });
  expect(x.asked.map((a) => a.executor)).toEqual(["claude-code/m"]);
  expect(x.asked[0]!.pages.map((b) => sha256(b))).toEqual(files.map((f) => f.sha256));
  expect(x.asked[0]!.timeoutSec).toBeGreaterThan(230);
  x.answers["claude-code"] = { text: say("one read"), opened: 1 };
  const part = await x.check({ files });
  expect(part.state).toBe("insufficient");
  expect(part.missing[0]).toBe("not every page was opened");
  const all = [page()];
  x.answers["claude-code"] = { text: say("read"), opened: 1 };
  expect(await x.check({ files: all })).toMatchObject({ state: "complete", result: "read" });
});

test("AGT-606: a page changed after hashing gets neither a new check nor the stored answer", async () => {
  const x = await setup();
  const file = page();
  x.answers["claude-code"] = { text: say("kept-3"), opened: 1 };
  await x.check({ files: [file] });
  writeFileSync(file.path, "changed");
  await expect(x.check({ files: [file] })).rejects.toThrow("Not a PNG");
  // Changed between the two readings: the bytes that leave are the hashed ones or none.
  const late = page();
  const load = async (files: Parameters<typeof loadPages>[0]) => {
    writeFileSync(late.path, "changed");
    await tick();
    return loadPages(files);
  };
  await expect(
    independentCheck(x.rt, "thr_w", { ...input, files: [late] }, { invoke: x.invoke, load }),
  ).rejects.toThrow("changed");
  expect(x.asked).toHaveLength(1);
});
