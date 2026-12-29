import { lstat, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { cardOfTask, postRequest } from "./exchange.ts";
import { sha256 } from "./ids.ts";
import { renderNotes } from "./notes.ts";
import type { Runtime } from "./runtime.ts";
import { fence, mapUnfencedLines, renderBindings } from "./seed.ts";
import type { PendingTell, Task, TaskDialogue } from "./types.ts";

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
export function snapshotWorkerDialogue(
  rt: Runtime,
  slug: string,
  currentId: string | undefined,
  shownId: string | undefined,
  card?: string,
): TaskDialogue | undefined {
  const entries = rt.store.view(slug);
  const at = entries.findIndex((e) => e.id === currentId);
  const current = entries[at];
  if (current?.kind !== "user" || current.sender.kind !== "user") return undefined;
  const previous = new Map(entries.slice(0, at).map((e) => [e.id, e]));
  const chain: TaskDialogue["entries"] = [];
  let id = current.replyEntry ?? undefined;
  while (id) {
    const entry = previous.get(id);
    previous.delete(id);
    if (entry?.kind !== "user" || entry.sender.kind !== "user") break;
    if (entry.replyTo !== current.replyTo || entry.delivery !== "sent") break;
    if (entry.id !== shownId) chain.push({ entryId: entry.id, text: entry.text });
    id = entry.replyEntry ?? undefined;
  }
  if (!chain.length) return undefined;
  chain.reverse();
  return {
    agent: slug,
    turn: current.id,
    entries: chain,
    detached: true,
    ...(card ? { card } : {}),
  };
}

const DIALOGUE_HEADING = "Recent dialogue (reference):";

export function renderRecentDialogue(dialogue: TaskDialogue | undefined): string {
  if (!dialogue?.entries.length) return "";
  const lines: string[] = [];
  let length = 0;
  for (let i = dialogue.entries.length - 1; i >= 0 && lines.length < 6; i--) {
    const text = dialogue.entries[i]?.text ?? "";
    if (length + text.length > 4_000) break;
    lines.push(text);
    length += text.length;
  }
  if (!lines.length) return "";
  lines.reverse();
  return `${DIALOGUE_HEADING}\n${lines.map((text) => fence(text, true)).join("\n\n")}`;
}

/** Place a detached dialogue snapshot back before the technical footer for the second check. */
export function briefForCheck(task: Pick<Task, "brief" | "dialogue">): string {
  const base = withoutBackground(task.brief);
  const block = task.dialogue?.detached ? renderRecentDialogue(task.dialogue) : "";
  if (!block) return base;
  let placed = false;
  const out = mapUnfencedLines(base, (line) => {
    if (!placed && line === "---") {
      placed = true;
      return `${block}\n\n${line}`;
    }
    return line;
  });
  return placed ? out : joinWorkBlocks(base, block);
}

/** Compose a task's detached linked dialogue onto its final worker base without mutating saved briefs. */
export async function withTaskDialogue(
  rt: Runtime,
  slug: string,
  task: Task,
  base: string,
  hostId: string | null,
): Promise<string> {
  const d = task.dialogue;
  if (!d?.detached || d.agent !== slug || !d.entries.length) return base;
  const block = `${DIALOGUE_HEADING}\n${d.entries.map((e) => fence(e.text, true)).join("\n\n")}`;
  const inline = joinWorkBlocks(base, block);
  if (inline.length <= WORK_BRIEF_LIMIT) return inline;
  const local = !!hostId && hostId === rt.primaryHostId;
  if (local) {
    if (base.length < WORK_BRIEF_LIMIT) {
      try {
        const file = await rt.store.handoffText(slug, block, 0, task.ref);
        const line = `Read the full reference context from this private file if needed. ${file}`;
        const candidate = joinWorkBlocks(base, line);
        if (candidate.length <= WORK_BRIEF_LIMIT) {
          await verifyWorkHandoffs(rt, slug, line, async () => hostId);
          return candidate;
        }
      } catch (err) {
        rt.bb.log.warn(
          `dialogue file ${task.ref} (${d.agent}/${d.turn}, ${d.entries.length}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } else if (d.card && cardOfTask(rt, slug, task) === d.card) {
    const by = rt.store.require(slug).agent.name;
    let pointer = d.pointer;
    if (!pointer) {
      const min = joinWorkBlocks(
        base,
        `${DIALOGUE_HEADING}\nCard ${d.card}, comment 1 (REQUEST) by «${by}»: bb tasks show ${d.card}`,
      );
      if (min.length <= WORK_BRIEF_LIMIT) {
        try {
          const posted = await postRequest(d.card, `REQUEST\n${block}`, by);
          d.pointer = posted.pointer;
          await rt.store.saveTasks(slug);
          pointer = posted.pointer;
        } catch (err) {
          rt.bb.log.warn(
            `dialogue card ${task.ref} (${d.agent}/${d.turn}, ${d.card}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
    if (pointer) {
      const candidate = joinWorkBlocks(base, `${DIALOGUE_HEADING}\n${pointer}`);
      if (candidate.length <= WORK_BRIEF_LIMIT) return candidate;
    }
  }
  const location = joinWorkBlocks(
    base,
    `Earlier user messages are linked from ${d.agent}/${d.turn} in the original chat.`,
  );
  if (location.length <= WORK_BRIEF_LIMIT) return location;
  rt.bb.log.warn(
    `dialogue ${task.ref} (${d.agent}/${d.turn}, ${d.entries.length} entries) omitted: base ${base.length}/${WORK_BRIEF_LIMIT}`,
  );
  return base;
}

export const joinWorkBlocks = (...blocks: string[]) => blocks.filter(Boolean).join("\n\n");

/**
 * Keep the primary text inline until it alone exceeds the budget with the technical envelope.
 * AGT-511: `staticBackground` leads the brief while it fits; on overflow it goes to the
 * private file with the rest of the reference context, never ahead of the primary text.
 * AGT-577: `lead` (another agent's assignment) and `found` (a result it passed on) give
 * way last, and only whole, to a file of their own: never a cut.
 * AGT-642: `part` (the desk's text for this work) stays inline like them; of the
 * two, the longer one goes to a file first.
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
    part?: { heading: string; text: string } | undefined;
    found?: string;
    /** The previous reply between agents: on the card too, when there is one. */
    aside?: string;
    shownLabel?: string | undefined;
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
  let part = parts.part ? `${parts.part.heading}\n${fence(parts.part.text, true)}` : "";
  let context = joinWorkBlocks(aside, parts.context);
  const staticBackground = parts.staticBackground ?? "";
  const over = (...blocks: string[]) => joinWorkBlocks(...blocks).length > WORK_BRIEF_LIMIT;
  if (!over(staticBackground, lead, primary, part, found, context, technical))
    return { staticBackground, lead, primary, part, found, context };
  context = joinWorkBlocks(staticBackground, context);
  // The browser VM is separate from the worker. A worker on a different host
  // cannot read our private files, so do not give it a dead pointer.
  if (!hostId || hostId !== rt.primaryHostId) {
    // What the REQUEST comment holds whole can be read there; the two instructions go last.
    if (parts.onCard) {
      const rest = joinWorkBlocks(
        "The rest of this request (a result already found, the previous reply) stands whole in the REQUEST comments of the card named here. Read them before working.",
        parts.context,
      );
      const onCard = (head: string) =>
        `${head}\nIt stands whole in the REQUEST comment of the card named here. Read it before working.`;
      const far = parts.part ? onCard(parts.part.heading) : "";
      for (const texts of [
        { part, primary },
        { part: far, primary },
        { part: far, primary: primary && onCard(heading) },
      ]) {
        const whole = { ...texts, found, context: joinWorkBlocks(aside, parts.context) };
        const less = { ...texts, found: "", context: rest };
        for (const p of aside || found ? [whole, less] : [whole])
          if (!over(staticBackground, lead, p.primary, p.part, p.found, p.context, technical))
            return { staticBackground, lead, ...p };
      }
    }
    throw new Error(
      "Cannot deliver this work in full: its worker cannot read the private handoff file on the primary host.",
    );
  }
  if (context) {
    const line = `Read the full reference context from this private file if needed. ${await rt.store.handoffText(slug, context, 0, ref)}`;
    context =
      aside && parts.shownLabel
        ? `Previous reply shown to the user (reference), word for word — ${parts.shownLabel}:\n${line}`
        : line;
  }
  if (over(lead, primary, part, found, context, technical) && found)
    found = `Already found by the agent that asked:\nRead the result already found in this private file before working. ${await rt.store.handoffText(slug, found, 0, ref)}`;
  const wholeInFile = async (head: string, text: string) =>
    `${head}\nRead the complete instruction in this private file before working. ${await rt.store.handoffText(slug, text, 0, ref)}`;
  const partToFile = async () => {
    if (parts.part && over(lead, primary, part, found, context, technical))
      part = await wholeInFile(parts.part.heading, parts.part.text);
  };
  const partFirst = part.length > primary.length;
  if (partFirst) await partToFile();
  if (over(lead, primary, part, found, context, technical) && primary)
    primary = await wholeInFile(heading, original);
  if (!partFirst) await partToFile();
  if (over(lead, primary, part, found, context, technical) && lead)
    lead = `Assignment from the agent that asked (your part of the work):\nRead the complete instruction in this private file before working. ${await rt.store.handoffText(slug, lead, 0, ref)}`;
  if (over(lead, primary, part, found, context, technical))
    throw new Error(
      "Cannot deliver this work: the technical envelope exceeds the worker input limit.",
    );
  return { staticBackground: "", lead, primary, part, found, context };
}

/** Kept free in a text that earlier work may join: the line naming its file, and the matter's. */
export const EARLIER_ROOM = 1_024;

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

/**
 * AGT-642: work that has not started takes a change in every text its start may send: the
 * brief, a replacement worker's own, and a routine run's, which then goes whole and not split
 * into its file. The texts are made first; the returned function puts them in place.
 */
export async function changeUnstarted(
  task: Task,
  change: (brief: string) => string | Promise<string>,
): Promise<(files?: PendingTell["files"]) => void> {
  const h = task.handover;
  const brief = await change(task.brief);
  const own = h ? (h.brief === task.brief ? brief : await change(h.brief)) : "";
  return (files = []) => {
    task.brief = brief;
    delete task.runBrief;
    if (!h) return;
    h.brief = own;
    // A list of its own is all the start attaches; a file already in it is not attached twice.
    for (const f of h.files ? files : [])
      if (!h.files?.some((x) => x.path === f.path && x.sourceProjectId === f.sourceProjectId))
        h.files?.push(f);
  };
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
