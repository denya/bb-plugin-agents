// Optional link to the Agent VM plugin (plugin id "vm"): each agent gets its own browser place,
// its own Chrome profile and a screen the user can watch and take over. The user's browser
// and its saved logins stay separate; the agent starts with an empty profile.
// No import in either direction: everything goes through bb.sdk.plugins.callRpc, and a missing or
// unconfigured VM plugin only means `computer` work is refused with a plain reason.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const VM_PLUGIN_ID = "vm";

/** The slice of bb.sdk the link needs; tests pass a fake. */
export type RpcCaller = { plugins: Pick<BbPluginApi["sdk"]["plugins"], "callRpc"> };

const info = z.object({ api: z.number(), configured: z.boolean(), reachable: z.boolean() });
const machine = z.object({ configured: z.boolean(), reachable: z.boolean() });
const ensured = z.object({
  place: z.string(),
  created: z.boolean(),
  screenPath: z.string(),
  /** Absolute screen link (newer VM plugins); older ones send only the path. */
  screenUrl: z.string().optional(),
  /** Newer VM plugins: whether 1Password logins are set up. Absent: an older plugin (setting list). */
  secrets: z.boolean().optional(),
});
const bound = z.object({ place: z.string() });
const owned = z.object({
  place: z.string().nullable(),
  screenPath: z.string().nullable(),
  screenUrl: z.string().nullable().optional(),
  view: z
    .object({ running: z.boolean(), mode: z.string(), needsHuman: z.string().nullable() })
    .passthrough()
    .nullable(),
});

export interface PlaceForTask {
  place: string;
  screenPath: string;
  screenUrl?: string | undefined;
  /** false: 1Password is not connected, so the brief has no login line. */
  secrets?: boolean | undefined;
}

/** The link the user opens: absolute when the VM plugin knows BB's address, else the path. */
export function screenLink(p: {
  screenPath: string | null;
  screenUrl?: string | null | undefined;
}) {
  return p.screenUrl || p.screenPath || null;
}

/** The screen link as a Markdown line, added to a browser task's question when it is missing. */
export function withScreenLink(text: string, place: string, link: string | null): string {
  if (!link || text.includes(link)) return text;
  return `${text.trimEnd()}\n\nBrowser screen «${place}»: [open the live view](${link})`;
}

function call<T>(
  sdk: RpcCaller,
  method: string,
  input: Record<string, string> | null,
  schema: z.ZodType<T>,
) {
  return sdk.plugins.callRpc({ pluginId: VM_PLUGIN_ID, method, input, outputSchema: schema });
}

export interface BrowserCheck {
  why: string | null;
  retry: boolean;
}

function machineProblem(m: z.infer<typeof machine>): string | null {
  if (!m.configured) return "the Agent VM plugin is installed but not set up (bb vm status)";
  if (!m.reachable) return "the agentbox VM is not reachable (bb vm status; bb vm machine start)";
  return null;
}

/** Why the VM plugin cannot serve a `computer` task now, or null when it can. */
export async function whyNoComputer(sdk: RpcCaller): Promise<string | null> {
  try {
    const i = await call(sdk, "integration_info", null, info);
    if (i.api !== 1) return "the Agent VM plugin speaks an unknown integration version";
    return machineProblem(i);
  } catch {
    return "the Agent VM plugin is not installed or not enabled";
  }
}

/**
 * AGT-514: as whyNoComputer, but the VM plugin first starts a stopped VM and waits for its
 * browsers (up to a minute). A VM plugin that cannot do that is only asked whether it is up.
 * `retry`: the VM is set up and did not come up now, so a scheduled run may wait for it.
 */
export async function checkBrowser(sdk: RpcCaller): Promise<BrowserCheck> {
  try {
    const m = machine.parse(await call(sdk, "owner_ensure_machine", null, machine));
    return { why: machineProblem(m), retry: m.configured && !m.reachable };
  } catch {
    return { why: await whyNoComputer(sdk), retry: false };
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

/**
 * AGT-337 (D-029): pause the agent's place at the end of its work (stopped, profile kept).
 * The VM plugin leaves it alone while the user is on it. Null when the VM plugin cannot
 * (not installed, or an older build without owner_pause): nothing is told to anyone.
 */
export async function pausePlace(sdk: RpcCaller, slug: string) {
  try {
    return await call(
      sdk,
      "owner_pause",
      { key: slug },
      z.object({ paused: z.boolean(), reason: z.string().nullable() }),
    );
  } catch {
    return null;
  }
}

/**
 * AGT-518 (D-107): the work of this thread ended (closed, stopped, replaced by a newer run):
 * its wait for the user on the agent's place and any wake not delivered yet are dropped, so a
 * later give-back never wakes it. Null when the VM plugin cannot (not installed, or an older
 * build without owner_cancel_wait); the plugin's own guards still keep the run asleep.
 */
export async function cancelBrowserWait(sdk: RpcCaller, slug: string, threadId: string) {
  try {
    return await call(
      sdk,
      "owner_cancel_wait",
      { key: slug, threadId },
      z.object({ cancelled: z.boolean() }),
    );
  } catch {
    return null;
  }
}

export async function agentPlace(sdk: RpcCaller, slug: string) {
  try {
    return await call(sdk, "owner_place", { key: slug }, owned);
  } catch {
    return null;
  }
}

export function computerBriefLines(p: PlaceForTask): string[] {
  const link = screenLink(p) ?? p.screenPath;
  return [
    `Browser: you have this agent's own place "${p.place}", a real Chrome with a persistent profile, through the browser_* tools. The user can watch it at ${link}.`,
    "Your task runs alone in this browser: no other task of this agent uses it until yours ends. Keep your work in one tab and close tabs you opened when you finish.",
    "At the end the plugin pauses your browser. If the user has the browser, leave it; never ask the user to stop, pause or give back the browser, and never tell them a `bb vm` command.",
    // secrets: undefined is an older VM plugin without browser_request_login.
    p.secrets === undefined
      ? "A login: fill a password from 1Password only with browser_fill_secret (browser_secret_items lists the allowed items); never read a secret into your own context and never run the 1Password CLI (op) yourself. Type a password with browser_act only when the task itself gives it."
      : p.secrets
        ? "A login: fill it only with browser_fill_secret (browser_secret_items lists the logins you may use). If the one you need is not listed, call browser_request_login {site, item} once: it asks the user to save it, then fill. Never read a secret into your own context, never ask for a password in chat and never run the 1Password CLI (op)."
        : "A login: 1Password is not connected yet. Call browser_request_login {site, item} once: it asks the user to connect and save the login, then fill it with browser_fill_secret. Never ask for a password in chat and never run the 1Password CLI (op).",
    `For a captcha, 2FA code, payment or anything only the user can do on screen: first switch to the tab that shows it (browser_tabs), then call browser_need_human with one short reason, and end your turn with STATUS: question. Put the screen link as a Markdown link, [open the live view](${link}), and say in 1-3 lines what to do on that page. Continue when you are told the browser is back.`,
    "To upload files from the Mac use browser_upload_file {ref, path}; ask with browser_request_files only if you have doubts about the file or the site, and always for files in ~/Library or hidden folders.",
  ];
}
