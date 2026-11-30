// Permission mode of a spawned thread, fitted to what its provider can run.
// BB lists each provider's modes (providers.list → capabilities.permissionModes);
// an ACP provider such as acp-antigravity has no "auto", and a spawn with an
// unsupported mode fails with HTTP 400.

import type { Runtime } from "./runtime.ts";

export type PermissionMode = "accept-edits" | "auto" | "full";

/** Modes the plugin may fall back to, least privileged first. "full" never. */
const FALLBACK: readonly PermissionMode[] = ["accept-edits", "auto"];

/**
 * The setting's mode when the provider supports it (or its modes are unknown);
 * otherwise the least privileged supported mode short of "full".
 */
export function fitPermissionMode(
  providerId: string,
  wanted: PermissionMode,
  supported: readonly string[] | null,
): { mode: PermissionMode } | { error: string } {
  // "full" is never used, even if a setting asks for it: it falls to accept-edits.
  const safe: PermissionMode = wanted === "full" ? "accept-edits" : wanted;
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
