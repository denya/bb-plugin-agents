// The default worker model: a plugin setting (provider, model, reasoning).
// Order for a worker task (PRINCIPLES 15): an explicit model > a row of
// routing-defaults.json for the task kind > the agent's own worker model
// (AGT-310; the chat's picker sets it, AGT-437) > this setting. Empty fields mean "let BB choose": the
// first available coding provider and its catalog default model.

export interface WorkerDefault {
  provider: string;
  model: string;
  reasoning: string;
}

/** Shipped default for new installs: nothing chosen, BB picks. */
export const SHIPPED_WORKER_DEFAULT: WorkerDefault = { provider: "", model: "", reasoning: "" };

/** What plugin versions up to 0.1.0 shipped as the default; kept on upgrade. */
export const LEGACY_WORKER_DEFAULT: WorkerDefault = {
  provider: "claude-code",
  model: "claude-opus-5-5",
  reasoning: "medium",
};

/** kv key: set once the upgrade below has run on this install. */
export const WORKER_DEFAULT_MIGRATION_KEY = "migration.workerDefault.v1";

export type ModelSource = "explicit" | "routing" | "agent" | "default";

const PREFERRED = ["claude-code", "codex"];

/** Provider when the setting names none: a coding provider first, else any available. */
export function preferredProvider(available: readonly string[]): string | undefined {
  return PREFERRED.find((p) => available.includes(p)) ?? available[0];
}

/** Reasoning of a new worker task when the caller names no level. */
export function defaultReasoning(
  source: ModelSource,
  setting: Pick<WorkerDefault, "reasoning">,
  /** AGT-310: the agent's worker model, used when it chose the model. */
  agent?: Pick<WorkerDefault, "reasoning"> | null,
): string | null {
  if (source === "agent") return agent?.reasoning.trim() || null;
  return source === "default" ? setting.reasoning.trim() || null : null;
}

/**
 * Upgrade from the version whose descriptor default was LEGACY_WORKER_DEFAULT.
 * An install that already has agents and never stored its own value relied on
 * that default; keep it by storing it. Returns the fields to store, or null.
 * A field that differs from the shipped default was stored by the user: kept.
 */
export function workerDefaultMigration(
  current: WorkerDefault,
  opts: { done: boolean; existingInstall: boolean },
): Partial<WorkerDefault> | null {
  if (opts.done || !opts.existingInstall) return null;
  const patch: Partial<WorkerDefault> = {};
  // A provider of the user's own other than the old one: its model and level
  // were never the old Opus defaults' to fill (they would not resolve there).
  const ownProvider =
    current.provider !== SHIPPED_WORKER_DEFAULT.provider &&
    current.provider !== LEGACY_WORKER_DEFAULT.provider;
  for (const key of ["provider", "model", "reasoning"] as const) {
    if (key !== "provider" && ownProvider) continue;
    if (current[key] === SHIPPED_WORKER_DEFAULT[key]) patch[key] = LEGACY_WORKER_DEFAULT[key];
  }
  return Object.keys(patch).length ? patch : null;
}

/** One line for people: "provider · model · reasoning", empty parts named. */
export function describeWorkerDefault(d: WorkerDefault): string {
  return [
    d.provider || "provider: BB picks",
    d.model || "model: provider default",
    d.reasoning || "reasoning: model default",
  ].join(" · ");
}

type SettingKey = "defaultWorkerProvider" | "defaultWorkerModel" | "defaultWorkerReasoning";
const KEYS: Record<keyof WorkerDefault, SettingKey> = {
  provider: "defaultWorkerProvider",
  model: "defaultWorkerModel",
  reasoning: "defaultWorkerReasoning",
};

export function workerDefaultOf(v: Record<SettingKey, string | undefined>): WorkerDefault {
  return {
    provider: String(v.defaultWorkerProvider ?? ""),
    model: String(v.defaultWorkerModel ?? ""),
    reasoning: String(v.defaultWorkerReasoning ?? ""),
  };
}

/** Setting fields for a write; an empty value unsets the field (null). */
export function toSettingFields(
  d: Partial<WorkerDefault>,
): Partial<Record<SettingKey, string | null>> {
  const out: Partial<Record<SettingKey, string | null>> = {};
  for (const [k, key] of Object.entries(KEYS) as [keyof WorkerDefault, SettingKey][])
    if (d[k] !== undefined) out[key] = (d[k] as string).trim() || null;
  return out;
}

/**
 * Runs the upgrade once per install: stores LEGACY_WORKER_DEFAULT for fields an
 * existing install never set, then marks it done. A failed write leaves the
 * mark unset, so the next start tries again. Returns a log line or null.
 */
export async function migrateWorkerDefault(deps: {
  get: () => Promise<Record<SettingKey, string | undefined>>;
  set: (fields: Partial<Record<SettingKey, string | null>>) => Promise<unknown>;
  kv: { get<T>(key: string): Promise<T | undefined>; set(key: string, v: unknown): Promise<void> };
  existingInstall: boolean;
}): Promise<string | null> {
  const done = (await deps.kv.get<boolean>(WORKER_DEFAULT_MIGRATION_KEY)) === true;
  if (done) return null;
  const patch = workerDefaultMigration(workerDefaultOf(await deps.get()), {
    done,
    existingInstall: deps.existingInstall,
  });
  if (patch) await deps.set(toSettingFields(patch));
  await deps.kv.set(WORKER_DEFAULT_MIGRATION_KEY, true);
  return patch
    ? `default worker model kept from the previous version: ${Object.keys(patch).join(", ")}`
    : null;
}

/** B-169: the front desk's and the check model's model when the settings leave them empty. */
export interface DeskModels {
  frontDeskProvider: string;
  frontDeskModel: string;
  frontDeskReasoning: string;
  verifierProvider: string;
  verifierModel: string;
  verifierReasoning: string;
}

export interface CatalogIO {
  /** Available providers, ids. */
  providers(): Promise<string[]>;
  /** A provider's catalog default model, or null. */
  defaultModel(provider: string): Promise<string | null>;
}

/**
 * Empty front desk → BB's pick: a coding provider first, its catalog default
 * model. Empty check model → the front desk's resolved pair with reasoning
 * low; a provider named without a model takes that provider's default.
 * Fields the user set are kept as they are.
 */
export async function resolveDeskModel(
  io: CatalogIO,
  s: DeskModels,
): Promise<DeskModels | { error: string }> {
  let provider = s.frontDeskProvider.trim();
  if (!provider) {
    const ids = await io.providers();
    provider = preferredProvider(ids) ?? "";
    if (!provider) return { error: "No model provider is connected. Connect one in BB Settings." };
  }
  const model = s.frontDeskModel.trim() || (await io.defaultModel(provider)) || "";
  if (!model)
    return {
      error: `Provider "${provider}" lists no default model; name one in the Agents settings.`,
    };
  const vProvider = s.verifierProvider.trim() || provider;
  const vModel =
    s.verifierModel.trim() ||
    (vProvider === provider ? model : ((await io.defaultModel(vProvider)) ?? ""));
  return {
    frontDeskProvider: provider,
    frontDeskModel: model,
    frontDeskReasoning: s.frontDeskReasoning.trim(),
    verifierProvider: vProvider,
    verifierModel: vModel,
    verifierReasoning: s.verifierReasoning.trim() || "low",
  };
}
