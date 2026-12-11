import { describe, expect, test } from "bun:test";
import { testSettings } from "./fakes.ts";
import type { Runtime } from "./runtime.ts";
import { resolveModel } from "./tasks.ts";
import type { Settings } from "./types.ts";
import {
  defaultReasoning,
  LEGACY_WORKER_DEFAULT,
  migrateWorkerDefault,
  preferredProvider,
  SHIPPED_WORKER_DEFAULT,
  WORKER_DEFAULT_MIGRATION_KEY,
  workerDefaultMigration,
} from "./workerModel.ts";

type Row = { provider?: string; model?: string };
const CATALOGS: Record<string, { model: string; isDefault?: boolean }[]> = {
  "claude-code": [
    { model: "claude-sonnet-5-5", isDefault: true },
    { model: "claude-opus-5-5" },
    { model: "claude-fable-5-2" },
  ],
  codex: [{ model: "gpt-x", isDefault: true }],
  "acp-antigravity": [{ model: "gemini-4-neon", isDefault: true }],
  "antigravity-plus": [{ model: "gemini-4-neon", isDefault: true }],
};

function rt(opts: {
  settings?: Partial<Settings>;
  routing?: Record<string, Row> | null;
  available?: string[];
}): Runtime {
  const available = opts.available ?? ["claude-code", "codex", "acp-antigravity"];
  return {
    primaryHostId: "host_1",
    settings: { ...testSettings, ...opts.settings },
    store: { readRoutingDefaults: async () => opts.routing ?? null },
    sdk: {
      providers: {
        list: async () =>
          Object.keys(CATALOGS).map((id) => ({ id, available: available.includes(id) })),
        models: async ({ providerId }: { providerId: string }) => {
          const models = CATALOGS[providerId];
          if (!models) throw new Error("no such provider");
          return { models: models.map((m) => ({ ...m, id: m.model, displayName: m.model })) };
        },
      },
    },
  } as unknown as Runtime;
}

const opus = {
  defaultWorkerProvider: "claude-code",
  defaultWorkerModel: "claude-opus-5-5",
  defaultWorkerReasoning: "medium",
};
const scratch = { mode: "scratch" } as const;

describe("worker model precedence: explicit > routing > default setting", () => {
  test("explicit provider and model win over routing and the setting", async () => {
    const r = rt({ settings: opus, routing: { text: { provider: "codex", model: "gpt-x" } } });
    const c = await resolveModel(r, {
      kind: "text",
      provider: "claude-code",
      model: "claude-fable-5-2",
      where: scratch,
    });
    expect(c).toMatchObject({
      provider: "claude-code",
      model: "claude-fable-5-2",
      source: "explicit",
    });
  });

  test("explicit model alone wins and finds its provider", async () => {
    const r = rt({ settings: opus, routing: { text: { provider: "codex" } } });
    const c = await resolveModel(r, { kind: "text", model: "gemini-4-neon", where: scratch });
    expect(c).toMatchObject({
      provider: "acp-antigravity",
      model: "gemini-4-neon",
      source: "explicit",
    });
  });

  test("a routing row for the kind wins over the setting", async () => {
    const r = rt({ settings: opus, routing: { image: { provider: "codex" } } });
    const c = await resolveModel(r, { kind: "image", where: scratch });
    expect(c).toMatchObject({ provider: "codex", model: "gpt-x", source: "routing" });
  });

  test("a model-only routing row finds the provider that lists it", async () => {
    const r = rt({ settings: opus, routing: { text: { model: "gemini-4-neon" } } });
    const c = await resolveModel(r, { kind: "text", where: scratch });
    expect(c).toMatchObject({
      provider: "acp-antigravity",
      model: "gemini-4-neon",
      source: "routing",
    });
  });

  test("no pick and no row for the kind: the default setting", async () => {
    const r = rt({ settings: opus, routing: { image: { provider: "codex" } } });
    const c = await resolveModel(r, { kind: "text", where: scratch });
    expect(c).toMatchObject({
      provider: "claude-code",
      model: "claude-opus-5-5",
      source: "default",
    });
  });

  test("empty setting: first available coding provider and its catalog default", async () => {
    const r = rt({ settings: { defaultWorkerProvider: "", defaultWorkerModel: "" } });
    expect(await resolveModel(r, { kind: "text", where: scratch })).toMatchObject({
      provider: "claude-code",
      model: "claude-sonnet-5-5",
      source: "default",
    });
    const codexOnly = rt({
      settings: { defaultWorkerProvider: "", defaultWorkerModel: "" },
      available: ["codex", "acp-antigravity"],
    });
    expect(await resolveModel(codexOnly, { kind: "code", where: scratch })).toMatchObject({
      provider: "codex",
      source: "default",
    });
  });

  test("provider-only setting uses that provider's default model", async () => {
    const r = rt({ settings: { defaultWorkerProvider: "codex", defaultWorkerModel: "" } });
    expect(await resolveModel(r, { kind: "text", where: scratch })).toMatchObject({
      provider: "codex",
      model: "gpt-x",
    });
  });

  test("skipRouting resolves the setting alone (settings page preview)", async () => {
    const r = rt({ settings: opus, routing: { text: { provider: "codex" } } });
    const c = await resolveModel(r, { kind: "text", where: scratch }, { skipRouting: true });
    expect(c).toMatchObject({
      provider: "claude-code",
      model: "claude-opus-5-5",
      source: "default",
    });
  });

  test("whitespace-only routing fields do not count as a row", async () => {
    const r = rt({ settings: opus, routing: { text: { provider: " ", model: " " } } });
    expect(await resolveModel(r, { kind: "text", where: scratch })).toMatchObject({
      provider: "claude-code",
      model: "claude-opus-5-5",
      source: "default",
    });
    const m = rt({ settings: opus, routing: { text: { provider: " ", model: "gpt-x" } } });
    expect(await resolveModel(m, { kind: "text", where: scratch })).toMatchObject({
      provider: "codex",
      source: "routing",
    });
  });

  test("no available provider: a clear error, not a guess", async () => {
    const r = rt({
      settings: { defaultWorkerProvider: "", defaultWorkerModel: "" },
      available: [],
    });
    expect(await resolveModel(r, { kind: "text", where: scratch })).toEqual({
      error: "No provider is available.",
    });
    const code = rt({
      settings: { defaultWorkerProvider: "", defaultWorkerModel: "" },
      available: ["acp-antigravity"],
    });
    expect(await resolveModel(code, { kind: "code", where: scratch })).toMatchObject({
      error: expect.stringContaining("No coding provider"),
    });
  });

  test("AGT-527: antigravity-plus default worker model works for code and edit work", async () => {
    const neonDefault = {
      defaultWorkerProvider: "antigravity-plus",
      defaultWorkerModel: "gemini-4-neon",
      defaultWorkerReasoning: "medium",
    };
    const r = rt({
      settings: neonDefault,
      available: ["claude-code", "codex", "antigravity-plus"],
    });
    expect(await resolveModel(r, { kind: "code", where: scratch })).toMatchObject({
      provider: "antigravity-plus",
      model: "gemini-4-neon",
      source: "default",
    });
    expect(
      await resolveModel(r, { kind: "other", where: { mode: "edit", projectId: "proj_x" } }),
    ).toMatchObject({
      provider: "antigravity-plus",
      model: "gemini-4-neon",
      source: "default",
    });
    const plusOnly = rt({
      settings: { defaultWorkerProvider: "", defaultWorkerModel: "" },
      available: ["antigravity-plus"],
    });
    expect(await resolveModel(plusOnly, { kind: "code", where: scratch })).toMatchObject({
      provider: "antigravity-plus",
      model: "gemini-4-neon",
      source: "default",
    });
  });

  test("setting override resolves a given default (settings page preview)", async () => {
    const r = rt({ settings: opus });
    const c = await resolveModel(
      r,
      { kind: "text", where: scratch },
      { skipRouting: true, setting: { provider: "codex", model: "" } },
    );
    expect(c).toMatchObject({ provider: "codex", model: "gpt-x", source: "default" });
  });

  test("the default reasoning applies only to the default source", () => {
    expect(defaultReasoning("default", { reasoning: "medium" })).toBe("medium");
    expect(defaultReasoning("default", { reasoning: " " })).toBeNull();
    expect(defaultReasoning("routing", { reasoning: "medium" })).toBeNull();
    expect(defaultReasoning("explicit", { reasoning: "medium" })).toBeNull();
  });

  test("preferredProvider: Claude Code, then Codex, then any", () => {
    expect(preferredProvider(["codex", "claude-code"])).toBe("claude-code");
    expect(preferredProvider(["acp-antigravity", "codex"])).toBe("codex");
    expect(preferredProvider(["acp-antigravity"])).toBe("acp-antigravity");
    expect(preferredProvider([])).toBeUndefined();
  });
});

describe("worker default migration", () => {
  test("shipped default is generic", () => {
    expect(SHIPPED_WORKER_DEFAULT).toEqual({ provider: "", model: "", reasoning: "" });
  });

  test("existing install with nothing stored keeps the old Opus default", () => {
    expect(
      workerDefaultMigration(SHIPPED_WORKER_DEFAULT, { done: false, existingInstall: true }),
    ).toEqual(LEGACY_WORKER_DEFAULT);
  });

  test("fresh install or already migrated: nothing stored", () => {
    expect(
      workerDefaultMigration(SHIPPED_WORKER_DEFAULT, { done: false, existingInstall: false }),
    ).toBeNull();
    expect(
      workerDefaultMigration(SHIPPED_WORKER_DEFAULT, { done: true, existingInstall: true }),
    ).toBeNull();
  });

  test("values the user stored are kept; only unset fields get the old default", () => {
    expect(
      workerDefaultMigration(
        { provider: "codex", model: "gpt-x", reasoning: "high" },
        { done: false, existingInstall: true },
      ),
    ).toBeNull();
    expect(
      workerDefaultMigration(
        { provider: "", model: "claude-fable-5-2", reasoning: "" },
        { done: false, existingInstall: true },
      ),
    ).toEqual({ provider: "claude-code", reasoning: "medium" });
  });

  test("a provider of the user's own keeps its own model and level (no Opus on Codex)", () => {
    expect(
      workerDefaultMigration(
        { provider: "codex", model: "", reasoning: "" },
        { done: false, existingInstall: true },
      ),
    ).toBeNull();
    expect(
      workerDefaultMigration(
        { provider: "claude-code", model: "", reasoning: "" },
        { done: false, existingInstall: true },
      ),
    ).toEqual({ model: "claude-opus-5-5", reasoning: "medium" });
  });

  function deps(stored: Record<string, string>, existingInstall: boolean) {
    const kv = new Map<string, unknown>();
    const values = {
      defaultWorkerProvider: "",
      defaultWorkerModel: "",
      defaultWorkerReasoning: "",
      ...stored,
    };
    const writes: unknown[] = [];
    return {
      kv,
      values,
      writes,
      d: {
        get: async () => ({ ...values }),
        set: async (f: Record<string, string | null>) => {
          writes.push(f);
          for (const [k, v] of Object.entries(f)) Object.assign(values, { [k]: v ?? "" });
        },
        kv: {
          get: async <T>(k: string) => kv.get(k) as T | undefined,
          set: async (k: string, v: unknown) => void kv.set(k, v),
        },
        existingInstall,
      },
    };
  }

  test("runs once: stores the legacy values, marks done, second run changes nothing", async () => {
    const t = deps({}, true);
    expect(await migrateWorkerDefault(t.d)).toContain("kept from the previous version");
    expect(t.values).toEqual({
      defaultWorkerProvider: "claude-code",
      defaultWorkerModel: "claude-opus-5-5",
      defaultWorkerReasoning: "medium",
    });
    expect(t.kv.get(WORKER_DEFAULT_MIGRATION_KEY)).toBe(true);
    // The user later resets to "BB picks": the migration must not bring Opus back.
    Object.assign(t.values, {
      defaultWorkerProvider: "",
      defaultWorkerModel: "",
      defaultWorkerReasoning: "",
    });
    expect(await migrateWorkerDefault(t.d)).toBeNull();
    expect(t.writes).toHaveLength(1);
    expect(t.values.defaultWorkerModel).toBe("");
  });

  test("fresh install: marks done, writes nothing", async () => {
    const t = deps({}, false);
    expect(await migrateWorkerDefault(t.d)).toBeNull();
    expect(t.writes).toHaveLength(0);
    expect(t.kv.get(WORKER_DEFAULT_MIGRATION_KEY)).toBe(true);
  });

  test("a failed write leaves the mark unset so the next start retries", async () => {
    const t = deps({}, true);
    t.d.set = async () => {
      throw new Error("db busy");
    };
    await expect(migrateWorkerDefault(t.d)).rejects.toThrow("db busy");
    expect(t.kv.has(WORKER_DEFAULT_MIGRATION_KEY)).toBe(false);
  });
});

describe("R17: reasoning is checked against the model's levels", () => {
  const withLevels = {
    primaryHostId: "host_1",
    settings: { ...testSettings },
    store: { readRoutingDefaults: async () => null },
    sdk: {
      providers: {
        list: async () => [{ id: "codex", available: true }],
        models: async () => ({
          models: [
            {
              id: "gpt-x",
              model: "gpt-x",
              displayName: "GPT X",
              isDefault: true,
              supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
            },
          ],
        }),
      },
    },
  } as unknown as Runtime;
  const args = (reasoning?: string) => ({
    kind: "text" as const,
    provider: "codex",
    model: "gpt-x",
    where: { mode: "scratch" as const },
    ...(reasoning ? { reasoning } : {}),
  });
  test("a listed level passes, an unknown one is refused with the levels, none is fine", async () => {
    expect(await resolveModel(withLevels, args("high"))).toMatchObject({ model: "gpt-x" });
    expect(await resolveModel(withLevels, args("medium"))).toEqual({
      error: 'GPT X has no reasoning level "medium". Levels: low, high.',
    });
    expect(await resolveModel(withLevels, args())).toMatchObject({ model: "gpt-x" });
  });
});
