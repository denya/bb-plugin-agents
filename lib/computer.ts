// Optional link to the Agent VM plugin (plugin id "vm"): each agent gets its own browser place,
// a real Chrome with a persistent profile and a screen the owner can watch and take over.
// No import in either direction: everything goes through bb.sdk.plugins.callRpc, and a missing or
// unconfigured VM plugin only means `computer` work is refused with a plain reason.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const VM_PLUGIN_ID = "vm";

/** The slice of bb.sdk the link needs; tests pass a fake. */
export type RpcCaller = { plugins: Pick<BbPluginApi["sdk"]["plugins"], "callRpc"> };

const info = z.object({ api: z.number(), configured: z.boolean(), reachable: z.boolean() });
const ensured = z.object({ place: z.string(), created: z.boolean(), screenPath: z.string() });
const bound = z.object({ place: z.string() });
const owned = z.object({
  place: z.string().nullable(),
  screenPath: z.string().nullable(),
  view: z
    .object({ running: z.boolean(), mode: z.string(), needsHuman: z.string().nullable() })
    .passthrough()
    .nullable(),
});

export interface PlaceForTask {
  place: string;
  screenPath: string;
}

function call<T>(
  sdk: RpcCaller,
  method: string,
  input: Record<string, string> | null,
  schema: z.ZodType<T>,
) {
  return sdk.plugins.callRpc({ pluginId: VM_PLUGIN_ID, method, input, outputSchema: schema });
}

/** Why the VM plugin cannot serve a `computer` task now, or null when it can. */
export async function whyNoComputer(sdk: RpcCaller): Promise<string | null> {
  try {
    const i = await call(sdk, "integration_info", null, info);
    if (i.api !== 1) return "the Agent VM plugin speaks an unknown integration version";
    if (!i.configured) return "the Agent VM plugin is installed but not set up (bb vm status)";
    if (!i.reachable) return "the agentbox VM is not reachable (bb vm status; bb vm machine start)";
    return null;
  } catch {
    return "the Agent VM plugin is not installed or not enabled";
  }
}

/** The agent's own place, created on first use. The place name is derived from the slug. */
export function ensurePlace(sdk: RpcCaller, slug: string): Promise<PlaceForTask> {
  return call(sdk, "owner_ensure_place", { key: slug }, ensured);
}

/** Before spawning: the worker's first session already gets the browser tools. */
export async function prebindPlace(sdk: RpcCaller, slug: string, parentThreadId: string) {
  return call(sdk, "owner_prebind", { key: slug, parentThreadId }, bound);
}

/** After spawning: the worker thread may drive the agent's place; the prebind is used up. */
export async function bindPlace(
  sdk: RpcCaller,
  slug: string,
  threadId: string,
  parentThreadId: string | null,
) {
  const input: Record<string, string> = { key: slug, threadId };
  if (parentThreadId) input.parentThreadId = parentThreadId;
  return call(sdk, "owner_bind_thread", input, bound);
}

/** The spawn failed: no later child of this parent may inherit the place. */
export async function unprebindPlace(sdk: RpcCaller, slug: string, parentThreadId: string) {
  return call(
    sdk,
    "owner_unprebind",
    { key: slug, parentThreadId },
    z.object({ dropped: z.boolean() }),
  );
}

export async function agentPlace(sdk: RpcCaller, slug: string) {
  try {
    return await call(sdk, "owner_place", { key: slug }, owned);
  } catch {
    return null;
  }
}

export function computerBriefLines(p: PlaceForTask): string[] {
  return [
    `Browser: you have this agent's own place "${p.place}", a real Chrome with a persistent profile, through the browser_* tools. the owner can watch it at ${p.screenPath}.`,
    "For a login, captcha, 2FA code or payment: call browser_need_human with one short reason, end your turn with STATUS: question, and continue when you are told the browser is back.",
  ];
}
