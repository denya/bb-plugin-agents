// Permission mode of a spawned thread, fitted to what its provider can run.
// BB lists each provider's modes (providers.list → capabilities.permissionModes);
// an ACP provider such as acp-antigravity has no "auto", and a spawn with an
// unsupported mode fails with HTTP 400.
//
// BB's mode alone does not stop an ACP agent from asking: in accept-edits the
// agent's own session mode stays "default", and Antigravity then asks before
// every shell command and file read (B-050: ~25 approvals on 2026-11-30). Such
// a model lists its own mode as a session option (category "mode", values
// default / accept-edits / auto / plan). The spawn sets that option to the
// wanted mode when the model offers it: Antigravity's "auto" approves edits and
// safe commands and still asks before irreversible actions. Never "full".

import type { Runtime } from "./runtime.ts";

/**
 * P0 v2: every agent off the plugin team gets this
 * line in its workers' briefs. It is a rule in the brief for every provider; the
 * provider's own mode and sandbox enforce what they can (AGT-324, D-023).
 */
export function pluginTeamLine(
  settings: { pluginTeam: string; agentsRoot: string },
  slug: string,
  accessFolder?: string,
): string | null {
  const team = settings.pluginTeam
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (team.includes(slug)) return null;
  const skillHome = accessFolder
    ? `\`${accessFolder}/skills/<name>/SKILL.md\``
    : "your working folder";
  return `Do not change, commit, release or reload the Agents plugin, the agents folder (${settings.agentsRoot}), any \`.claude/\`, \`CLAUDE.md\`, \`AGENTS.md\` or \`.mcp.json\`, or a repository outside your work folder. If something there should change, put it in your result as a note for the user or the agent that asked. You manage your own agent's skills: write them under ${skillHome} and run \`bb agents skills ${slug} add <folder>\` yourself (\`rm <name>\` detaches the reference). If you cannot write there, use your working folder. The three bans in your brief still apply.`;
}

export type PermissionMode = "accept-edits" | "auto" | "full";

/** Modes the plugin may fall back to, least privileged first. "full" never. */
const FALLBACK: readonly PermissionMode[] = ["accept-edits", "auto"];

/** "full" is never used, even if a setting asks for it: it falls to accept-edits. */
function safeMode(wanted: PermissionMode): Exclude<PermissionMode, "full"> {
  return wanted === "full" ? "accept-edits" : wanted;
}

/**
 * The setting's mode when the provider supports it (or its modes are unknown);
 * otherwise the least privileged supported mode short of "full".
 */
export function fitPermissionMode(
  providerId: string,
  wanted: PermissionMode,
  supported: readonly string[] | null,
): { mode: PermissionMode } | { error: string } {
  const safe = safeMode(wanted);
  if (!supported?.length || supported.includes(safe)) return { mode: safe };
  const mode = FALLBACK.find((m) => supported.includes(m));
  if (mode) return { mode };
  return {
    error: `Provider "${providerId}" runs only in ${supported.join(", ")} permission mode; the plugin does not start threads in it.`,
  };
}

/** The provider's permission modes as BB reports them; null when unknown. */
export async function providerPermissionModes(
  rt: Pick<Runtime, "sdk">,
  providerId: string,
): Promise<readonly string[] | null> {
  try {
    const p = (await rt.sdk.providers.list()).find((x) => x.id === providerId);
    return p?.capabilities?.permissionModes ?? null;
  } catch {
    return null;
  }
}

/** Mode for a new thread of providerId; an error sentence when none fits. */
export async function permissionModeFor(
  rt: Pick<Runtime, "sdk">,
  providerId: string,
  wanted: PermissionMode,
): Promise<{ mode: PermissionMode } | { error: string }> {
  return fitPermissionMode(providerId, wanted, await providerPermissionModes(rt, providerId));
}

/** A session option as the model catalog lists it. */
export interface SessionOptionLike {
  id: string;
  type: string;
  category?: string | null;
  values?: ReadonlyArray<{ id: string }>;
}

/**
 * The model's own mode option set to the wanted mode, when the model offers
 * that value; null otherwise (claude-code and codex list none; acp-cursor's
 * modes are agent / plan / ask).
 */
export function sessionModeOption(
  wanted: PermissionMode,
  options: readonly SessionOptionLike[] | null | undefined,
): Record<string, string> | null {
  const want = safeMode(wanted);
  for (const o of options ?? []) {
    if (o.type !== "select" || (o.category !== "mode" && o.id !== "mode")) continue;
    if (o.values?.some((v) => v.id === want)) return { [o.id]: want };
  }
  return null;
}

/** Session options the model lists; null when the catalog is unavailable. */
export async function modelSessionOptions(
  rt: Pick<Runtime, "sdk" | "primaryHostId">,
  providerId: string,
  model: string | null | undefined,
  preferCached = true,
): Promise<readonly SessionOptionLike[] | null> {
  try {
    const catalog = await rt.sdk.providers.models(
      rt.primaryHostId
        ? { hostId: rt.primaryHostId, providerId, preferCached }
        : { providerId, preferCached },
    );
    const models = catalog.models as ReadonlyArray<{
      id: string;
      model: string;
      isDefault?: boolean;
      sessionOptions?: readonly SessionOptionLike[] | null;
    }>;
    const m =
      (model ? models.find((x) => x.model === model || x.id === model) : undefined) ??
      models.find((x) => x.isDefault) ??
      models[0];
    return m?.sessionOptions ?? null;
  } catch {
    return null;
  }
}

export interface SpawnMode {
  permissionMode: PermissionMode;
  /** The provider's own mode option, e.g. { mode: "auto" } on acp-antigravity. */
  sessionOptions?: Record<string, string>;
}

/**
 * BB permission mode and the provider's own session mode for a new thread;
 * an error sentence when the provider has no mode short of "full".
 */
export async function spawnModeFor(
  rt: Pick<Runtime, "sdk" | "primaryHostId">,
  providerId: string,
  model: string | null | undefined,
  wanted: PermissionMode,
): Promise<SpawnMode | { error: string }> {
  const fit = await permissionModeFor(rt, providerId, wanted);
  if ("error" in fit) return fit;
  let session = sessionModeOption(wanted, await modelSessionOptions(rt, providerId, model));
  // The provider fell short of the wanted mode and the cached catalog showed no
  // own mode: read the catalog once more, uncached, before starting in "default".
  if (!session && fit.mode !== safeMode(wanted))
    session = sessionModeOption(wanted, await modelSessionOptions(rt, providerId, model, false));
  return session
    ? { permissionMode: fit.mode, sessionOptions: session }
    : { permissionMode: fit.mode };
}

/**
 * Before a follow-up to an existing worker thread: puts the provider's own
 * mode back to the wanted one (a thread started before B-050 sits in
 * "default"). BB applies it on the thread's next turn. Best effort.
 */
export async function syncSessionMode(
  rt: Pick<Runtime, "sdk" | "primaryHostId">,
  threadId: string,
  providerId: string,
  model: string | null | undefined,
  wanted: PermissionMode,
): Promise<void> {
  const session = sessionModeOption(wanted, await modelSessionOptions(rt, providerId, model));
  if (!session) return;
  await rt.sdk.threads.update({ threadId, sessionOptions: session }).catch(() => undefined);
}

/**
 * The provider's own mode the session reports now (its last bb/session-options
 * state), or null when unknown. After a host restart an ACP session comes back
 * in "default" mid-work, and a choice made before the restart is not applied
 * again until the next turn.
 */
export async function reportedSessionMode(
  rt: Pick<Runtime, "sdk">,
  threadId: string,
): Promise<string | null> {
  try {
    const rows = (await rt.sdk.threads.events.list({
      threadId,
      types: ["thread/extensionState/updated"] as never,
      order: "desc",
      limit: "20",
    } as never)) as unknown as Array<{ data?: unknown }>;
    for (const r of rows) {
      const d = r.data as
        | {
            kind?: string;
            payload?: { options?: Array<{ id?: string; category?: string; value?: unknown }> };
          }
        | undefined;
      if (d?.kind !== "bb/session-options") continue;
      const o = d.payload?.options?.find((x) => x.category === "mode" || x.id === "mode");
      return typeof o?.value === "string" ? o.value : null;
    }
    return null;
  } catch (err) {
    (rt as { bb?: { log?: { warn(t: string): void } } }).bb?.log?.warn(
      `session mode of ${threadId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** The session runs below the wanted mode (e.g. "default" where "auto" was asked). */
export function modeDrifted(reported: string | null, wanted: PermissionMode): boolean {
  if (!reported) return false;
  return reported !== safeMode(wanted) && reported !== "auto";
}
