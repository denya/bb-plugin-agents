import { lstat, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { sha256 } from "./ids.ts";
import { renderNotes } from "./notes.ts";
import type { Runtime } from "./runtime.ts";
import { fence, mapUnfencedLines, renderBindings } from "./seed.ts";

export const WORK_BRIEF_LIMIT = 30_000;

export async function agentSnapshot(rt: Runtime, slug: string) {
  const { agent, notes } = rt.store.require(slug);
  const [identity, state] = await Promise.all([
    rt.store.readFileText(slug, "identity"),
    rt.store.readFileText(slug, "state"),
  ]);
  return { identity, state, notes: notes.notes, bindings: agent.bindings };
}

const BACKGROUND_LABELS = ["Agent identity", "Standing notes", "Bindings", "Working state"];

/**
 * AGT-511 (D-108): the agent's reference background, most stable first. A new
 * worker's brief starts with it, so briefs of one agent share a cacheable prefix.
 */
export async function workerBackground(rt: Runtime, slug: string): Promise<string> {
  const { identity, state, notes, bindings } = await agentSnapshot(rt, slug);
  const texts = [
    identity,
    renderNotes(notes),
    bindings.length ? renderBindings(bindings, (id) => rt.projectName(id)) : "",
    state,
  ];
  return BACKGROUND_LABELS.map((label, i) => [label, texts[i]])
    .filter(([, text]) => !!text)
    .map(([label, text]) => `${label} (reference):\n${fence(text ?? "")}`)
    .join("\n\n");
}

/**
 * AGT-511: a brief without the agent background that leads it, for readers that
 * show or check the work itself (result check, task rows, follow-up matching).
 */
export function withoutBackground(brief: string): string {
  let rest = brief;
  for (const label of BACKGROUND_LABELS) {
    const head = `${label} (reference):\n`;
    if (!rest.startsWith(head)) continue;
    const f = /^`{3,}/.exec(rest.slice(head.length))?.[0];
    if (!f) break;
    const close = rest.indexOf(`\n${f}`, head.length + f.length);
    if (close < 0) break;
    rest = rest.slice(close + f.length + 1).replace(/^\n\n/, "");
  }
  return rest;
}

/** Follow explicit reply links only. Adjacency alone cannot establish that two messages concern the same work. */
export function recentWorkerDialogue(
  rt: Runtime,
  slug: string,
  currentId: string | undefined,
  shownId: string | undefined,
): string {
  const entries = rt.store.view(slug);
  const at = entries.findIndex((e) => e.id === currentId);
  const current = entries[at];
  if (current?.kind !== "user" || current.sender.kind !== "user") return "";
  const previous = new Map(entries.slice(0, at).map((e) => [e.id, e]));
  const lines: string[] = [];
  let length = 0;
  let id = current.replyEntry ?? undefined;
  while (id && lines.length < 6) {
    const entry = previous.get(id);
    previous.delete(id);
    if (entry?.kind !== "user" || entry.sender.kind !== "user") break;
    if (entry.replyTo !== current.replyTo || entry.delivery !== "sent") break;
    if (entry.id !== shownId) {
      if (length + entry.text.length > 4_000) break;
      lines.unshift(entry.text);
      length += entry.text.length;
    }
    id = entry.replyEntry ?? undefined;
  }
  return lines.length
    ? `Recent dialogue (reference):\n${lines.map((text) => fence(text, true)).join("\n\n")}`
    : "";
}

export const joinWorkBlocks = (...blocks: string[]) => blocks.filter(Boolean).join("\n\n");

/**
 * Keep the primary text inline until it alone exceeds the budget with the technical envelope.
 * AGT-511: `staticBackground` leads the brief while it fits; on overflow it goes to the
 * private file with the rest of the reference context, never ahead of the primary text.
 * AGT-577: `lead` (another agent's assignment) and `found` (a result it passed on) give
 * way last, and only whole, to a file of their own: never a cut.
 */
export async function boundWorkerBrief(
  rt: Runtime,
  slug: string,
  ref: string,
  parts: {
    lead?: string;
    primary: string;
    heading: string;
    original: string;
    found?: string;
    /** The asker's routing note and the previous reply: on the card too, when there is one. */
    aside?: string;
    onCard?: boolean;
    context: string;
    technical: string;
    staticBackground?: string;
  },
  hostId: string | null,
) {
  const { heading, original, technical } = parts;
  const aside = parts.aside ?? "";
  let { primary, lead = "", found = "" } = parts;
  let context = joinWorkBlocks(aside, parts.context);
  const staticBackground = parts.staticBackground ?? "";
  const over = (...blocks: string[]) => joinWorkBlocks(...blocks).length > WORK_BRIEF_LIMIT;
  if (!over(staticBackground, lead, primary, found, context, technical))
    return { staticBackground, lead, primary, found, context };
  context = joinWorkBlocks(staticBackground, context);
  // The browser VM is separate from the worker. A worker on a different host
  // cannot read our private files, so do not give it a dead pointer.
  if (!hostId || hostId !== rt.primaryHostId) {
    // What the REQUEST comment holds whole can be read there.
    if (parts.onCard && (aside || found)) {
      context = joinWorkBlocks(
        "The rest of this request (a result already found, the routing note, the previous reply) stands whole in the REQUEST comments of the card named here. Read them before working.",
        parts.context,
      );
      if (!over(staticBackground, lead, primary, context, technical))
        return { staticBackground, lead, primary, found: "", context };
    }
    throw new Error(
      "Cannot deliver this work in full: its worker cannot read the private handoff file on the primary host.",
    );
  }
  if (context)
    context = `Read the full reference context from this private file if needed. ${await rt.store.handoffText(slug, context, 0, ref)}`;
  if (over(lead, primary, found, context, technical) && found)
    found = `Already found by the agent that asked:\nRead the result already found in this private file before working. ${await rt.store.handoffText(slug, found, 0, ref)}`;
  if (over(lead, primary, found, context, technical) && primary)
    primary = `${heading}\nRead the complete instruction in this private file before working. ${await rt.store.handoffText(slug, original, 0, ref)}`;
  if (over(lead, primary, found, context, technical) && lead)
    lead = `Assignment from the agent that asked (your part of the work):\nRead the complete instruction in this private file before working. ${await rt.store.handoffText(slug, lead, 0, ref)}`;
  if (over(lead, primary, found, context, technical))
    throw new Error(
      "Cannot deliver this work: the technical envelope exceeds the worker input limit.",
    );
  return { staticBackground: "", lead, primary, found, context };
}

/**
 * A new worker may need earlier work as well as today's instruction. AGT-511: the
 * agent's `staticBackground` leads while everything fits; otherwise it joins the
 * earlier work in the private file and today's instruction leads.
 */
export async function appendEarlierWork(
  rt: Runtime,
  slug: string,
  ref: string,
  text: string,
  earlier: string,
  hostId: string | null,
  staticBackground = "",
) {
  const full = joinWorkBlocks(staticBackground, text, earlier);
  if (full.length <= WORK_BRIEF_LIMIT) return full;
  earlier = joinWorkBlocks(earlier, staticBackground);
  if (!hostId || hostId !== rt.primaryHostId)
    throw new Error(
      "Cannot deliver earlier work: its worker cannot read the private handoff file on the primary host.",
    );
  const pointer = `Read the earlier work in this private file before working. ${await rt.store.handoffText(slug, earlier, 0, ref)}`;
  const bounded = joinWorkBlocks(text, pointer);
  if (bounded.length > WORK_BRIEF_LIMIT)
    throw new Error("Cannot deliver earlier work within the worker input limit.");
  return bounded;
}

export async function workerPlanHost(
  rt: Runtime,
  environment: import("./runtime.ts").WorkerPlan["environment"],
): Promise<string | null> {
  if (environment?.type === "host") return environment.hostId ?? null;
  if (environment?.type !== "reuse") return null;
  const env = await rt.sdk.environments
    .get({ environmentId: environment.environmentId })
    .catch(() => null);
  return env?.hostId ?? null;
}

const WORK_FILE_LINES =
  /^Read (?:the complete instruction in this private file before working|the full reference context from this private file if needed|the earlier work in this private file before working|the result already found in this private file before working)\. Full text \((\d+) characters\): (.+)$/;

/** Recheck delayed delivery, including a queued work item that changed host or outlived its file. */
export async function verifyWorkHandoffs(
  rt: Runtime,
  slug: string,
  text: string,
  host: () => Promise<string | null>,
) {
  const dir = join(`${resolve(rt.store.root)}-handoffs`, slug);
  const files: Array<{ path: string; digest: string; length: number }> = [];
  mapUnfencedLines(text, (line) => {
    const match = WORK_FILE_LINES.exec(line);
    const path = match?.[2];
    if (path && dirname(path) === dir) {
      const digest = /^t_[a-z0-9_]+\.([a-f0-9]{64})\.txt$/i.exec(basename(path))?.[1];
      if (digest) files.push({ path, digest, length: Number(match?.[1]) });
    }
    return line;
  });
  if (!files.length) return;
  if (!rt.primaryHostId || (await host()) !== rt.primaryHostId)
    throw new Error(
      "Cannot deliver this work in full: the worker cannot read its private handoff on this host.",
    );
  for (const { path, digest, length } of files) {
    const stat = await lstat(path).catch(() => null);
    const content =
      stat?.isFile() && (stat.mode & 0o777) === 0o600
        ? await readFile(path, "utf8").catch(() => null)
        : null;
    if (content === null || content.length !== length || sha256(content) !== digest)
      throw new Error(
        "Cannot deliver this work in full: its private handoff is missing or changed.",
      );
  }
}
