import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { cardOfTask, postRequest } from "./exchange.ts";
import { sha256 } from "./ids.ts";
import { renderNotes } from "./notes.ts";
import type { Runtime, WorkerFileItem } from "./runtime.ts";
import { fence, mapUnfencedLines, renderBindings } from "./seed.ts";
import { workerText } from "./threadMessage.ts";
import type {
  BriefDelivery,
  BriefFileRef,
  BriefPart,
  BriefPartKind,
  PendingTell,
  Task,
  TaskDialogue,
} from "./types.ts";

export const WORK_BRIEF_LIMIT = 30_000;

/**
 * 96 KiB UTF-8 operating ceiling for all text items of a worker message combined.
 * Measured 2026-12-29 on BB 0.52.0: Antigravity Plus retained 191,585 UTF-8 bytes
 * (both alphabets), Claude Code and Codex accepted 300,285 characters, BB text
 * schema has no cap. Reasons:
 * 1. An old 30,000-UTF-16-unit brief occupies at most 90,000 UTF-8 bytes, fitting on its own.
 * 2. Roughly half the smallest observed provider cap, leaving 93,281 bytes for provider
 *    additions such as ACP liftInstructions; all three providers read the verified overflow
 *    attachment in the measured case, so spilling early prevents silent tail truncation.
 */
export const WORK_INPUT_BYTES = 98_304;
export const MAX_ATTACHMENT_BYTES = 35 * 1024 * 1024;

export type DeliveryFailureReason =
  | "the required instructions do not fit in one message"
  | "the remaining text exceeds BB’s file limit"
  | "BB could not save the instruction file"
  | "BB could not verify the instruction file"
  | "BB could not deliver the instruction file"
  | "part of the original request is unavailable";

export const DELIVERY_FAILURE_REASONS: ReadonlySet<string> = new Set<DeliveryFailureReason>([
  "the required instructions do not fit in one message",
  "the remaining text exceeds BB’s file limit",
  "BB could not save the instruction file",
  "BB could not verify the instruction file",
  "BB could not deliver the instruction file",
  "part of the original request is unavailable",
]);

export class DeliveryError extends Error {
  readonly reason: DeliveryFailureReason;
  constructor(reason: DeliveryFailureReason) {
    super(reason);
    this.reason = reason;
  }
}

export const overflowPointerLine = (prefix: string) =>
  `Read the rest of this brief in the attached file whose name starts with ${prefix} before working.`;

export function textItemsBytes(items: readonly { type: string; text?: string }[]): number {
  const joined = items
    .filter(
      (i): i is { type: "text"; text: string } => i.type === "text" && typeof i.text === "string",
    )
    .map((i) => i.text)
    .join("\n\n");
  return Buffer.byteLength(joined, "utf8");
}

/** One compatibility adapter for records saved without briefParts. Never mutates the record. */
export function adaptLegacyBrief(brief: string): BriefPart[] {
  return brief ? [{ kind: "legacy", text: brief }] : [];
}

/** Pair structured parts with the SHA-256 of the flat text they describe. */
export function briefPartsRecord(flat: string, parts: BriefPart[]) {
  return { briefParts: parts, briefPartsDigest: sha256(flat) };
}

/** Return structured parts only when present and matching the current flat text. */
export function validBriefParts(source: {
  brief?: string;
  text?: string;
  briefParts?: BriefPart[];
  briefPartsDigest?: string;
}): BriefPart[] | undefined {
  if (!Array.isArray(source.briefParts)) return undefined;
  const flat = source.brief ?? source.text ?? "";
  if (typeof source.briefPartsDigest === "string")
    return sha256(flat) === source.briefPartsDigest ? source.briefParts : undefined;
  return renderBriefParts(source.briefParts) === flat ? source.briefParts : undefined;
}

/** Structured parts when recorded and current, else one opaque legacy block. */
export function briefPartsOf(source: {
  brief?: string;
  text?: string;
  briefParts?: BriefPart[];
  briefPartsDigest?: string;
}): BriefPart[] {
  return validBriefParts(source) ?? adaptLegacyBrief(source.brief ?? source.text ?? "");
}

/** Render non-empty parts in send order using each part's recorded join (default two LF). */
export function renderBriefParts(parts: readonly BriefPart[]): string {
  let out = "";
  for (const part of parts) {
    const text = part.text ?? "";
    if (!text) continue;
    out = out ? `${out}${part.join ?? "\n\n"}${text}` : text;
  }
  return out;
}

/** Strip only leading background parts, matching withoutBackground() on flat text. */
export function withoutBackgroundParts(parts: readonly BriefPart[]): BriefPart[] {
  let i = 0;
  while (i < parts.length && parts[i]?.kind === "background") i++;
  return parts.slice(i);
}

export function withoutBackgroundOf(
  task: Pick<Task, "brief" | "briefParts" | "briefPartsDigest">,
): string {
  const parts = validBriefParts(task);
  return parts ? renderBriefParts(withoutBackgroundParts(parts)) : withoutBackground(task.brief);
}

/** Append parts before any trailing dialogue reference marker so dialogue stays last. */
export function appendBeforeDialogue(
  parts: readonly BriefPart[],
  ...added: BriefPart[]
): BriefPart[] {
  const out = [...parts];
  const dlg = out.findIndex((p) => p.kind === "dialogue");
  if (dlg >= 0) out.splice(dlg, 0, ...added);
  else out.push(...added);
  return out;
}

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
  return `${DIALOGUE_HEADING}\n${dialogue.entries.map((e) => fence(e.text, true)).join("\n\n")}`;
}

type FollowupRecord = Pick<
  Task,
  "effectiveFollowups" | "effectiveBase" | "instructions" | "lastInstruction"
>;

/** No list at all: the thread was started by an earlier build, which kept only the follow-up texts. */
function followupsOf(task: FollowupRecord): NonNullable<Task["effectiveFollowups"]> {
  if (task.effectiveFollowups || task.effectiveBase) return task.effectiveFollowups ?? [];
  return [
    ...(task.instructions ?? []),
    ...(task.lastInstruction ? [task.lastInstruction] : []),
  ].map((text, i) => ({ id: `earlier:${i}`, parts: adaptLegacyBrief(text) }));
}

/** Take over an earlier build's follow-ups before the first one of this build joins them. */
export function seedEffectiveFollowups(task: Task): void {
  task.effectiveFollowups = followupsOf(task);
}

/** AGT-666 S4: record an accepted follow-up for the current thread, deduped by delivery id. */
export function recordEffectiveFollowup(task: Task, id: string, parts: BriefPart[]): void {
  if (!parts.length) return;
  const list = followupsOf(task);
  if (list.some((e) => e.id === id)) return;
  task.effectiveFollowups = [...list, { id, parts }];
}

/** AGT-666 S4: start a fresh effective instruction list for a replacement thread. */
export function resetEffectiveFollowups(task: Task, base?: BriefPart[]): void {
  if (base) task.effectiveBase = base;
  else delete task.effectiveBase;
  task.effectiveFollowups = [];
  delete task.reviewUnavailable;
}

/** Expand the effective worker instruction (base, detached dialogue, accepted follow-ups) for the second check. Returns null when required source records are unavailable. */
export function briefForCheck(
  task: Pick<
    Task,
    | "brief"
    | "briefParts"
    | "briefPartsDigest"
    | "dialogue"
    | "effectiveBase"
    | "effectiveFollowups"
    | "reviewUnavailable"
    | "instructions"
    | "lastInstruction"
  >,
): string | null {
  if (task.reviewUnavailable) return null;
  let base: string;
  const valid = task.effectiveBase ?? validBriefParts(task);
  if (valid) {
    if (valid.some((p) => p.kind === "dialogue") && !task.dialogue?.entries.length) return null;
    const block = task.dialogue?.detached ? renderRecentDialogue(task.dialogue) : "";
    const parts = withoutBackgroundParts(valid).filter((p) => p.kind !== "dialogue");
    if (!block) {
      base = renderBriefParts(parts);
    } else {
      const footerAt = parts.findIndex((p) => p.kind === "technical" && p.source?.footer === true);
      const at = footerAt >= 0 ? footerAt : parts.findIndex((p) => p.kind === "technical");
      base =
        at < 0
          ? joinWorkBlocks(renderBriefParts(parts), block)
          : renderBriefParts([
              ...parts.slice(0, at),
              { kind: "dialogue", text: block },
              ...parts.slice(at),
            ]);
    }
  } else {
    if (task.dialogue?.detached && !task.dialogue.entries.length) return null;
    const block = task.dialogue?.detached ? renderRecentDialogue(task.dialogue) : "";
    const flat = withoutBackground(task.brief);
    if (!block) {
      base = flat;
    } else {
      let placed = false;
      const out = mapUnfencedLines(flat, (line) => {
        if (!placed && line === "---") {
          placed = true;
          return `${block}\n\n${line}`;
        }
        return line;
      });
      base = placed ? out : joinWorkBlocks(flat, block);
    }
  }
  const followups = followupsOf(task)
    .map((f) => renderBriefParts(withoutBackgroundParts(f.parts)))
    .filter(Boolean);
  return followups.length ? joinWorkBlocks(base, ...followups) : base;
}

const LATEST_OWN_KINDS: ReadonlySet<BriefPartKind> = new Set([
  "assignment",
  "user",
  "desk",
  "found",
  "request",
  "shown",
  "legacy",
]);

function renderCheckedParts(parts: readonly BriefPart[]): string | null {
  if (!parts.length || parts.some((p) => !p.text)) return null;
  return renderBriefParts(parts);
}

/** Render one delivered follow-up or bundled move unit without leading background; null if any part lacks text. */
export function latestOfDeliveryParts(parts: readonly BriefPart[]): string | null {
  return renderCheckedParts(withoutBackgroundParts(parts));
}

/** AGT-668: select one whole applied instruction by recorded provenance for the overflow second check. */
export function latestInstructionForCheck(
  task: Pick<
    Task,
    | "brief"
    | "briefParts"
    | "briefPartsDigest"
    | "effectiveBase"
    | "effectiveFollowups"
    | "reviewUnavailable"
    | "instructions"
    | "lastInstruction"
  >,
): string | null {
  if (task.reviewUnavailable) return null;
  const last = followupsOf(task).at(-1);
  if (last) return latestOfDeliveryParts(last.parts);
  const base =
    task.effectiveBase ?? (Array.isArray(task.briefParts) ? validBriefParts(task) : undefined);
  if (!base) {
    if (Array.isArray(task.briefParts)) return null;
    return withoutBackground(task.brief) || null;
  }
  for (let i = base.length - 1; i >= 0; i--) {
    const p = base[i];
    if (!p || p.wrapped) continue;
    if (p.source?.checkLatest !== undefined) {
      return typeof p.source.checkLatest === "string" && p.source.checkLatest
        ? p.source.checkLatest
        : null;
    }
    if (p.source?.edit !== undefined) return p.text || null;
    // A restart handover written before AGT-668 carries no checkLatest; the applied order cannot be identified from it.
    if (
      p.kind === "earlier" &&
      p.join === "\n" &&
      (task.lastInstruction || task.instructions?.length)
    )
      return null;
  }
  const routine = base.filter(
    (p) => !p.wrapped && p.kind === "run" && p.source?.routine !== undefined,
  );
  if (routine.length) return renderCheckedParts(routine);
  return renderCheckedParts(base.filter((p) => !p.wrapped && LATEST_OWN_KINDS.has(p.kind)));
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
async function writeHandoffRef(
  rt: Runtime,
  slug: string,
  content: string,
  ref: string,
): Promise<{ pointer: string; file: BriefFileRef }> {
  const pointer = await rt.store.handoffText(slug, content, 0, ref);
  const path = pointer.slice(pointer.indexOf(": ") + 2);
  return { pointer, file: { path, digest: sha256(content), length: content.length } };
}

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
  const files: {
    context?: BriefFileRef;
    found?: BriefFileRef;
    part?: BriefFileRef;
    primary?: BriefFileRef;
    lead?: BriefFileRef;
  } = {};
  const over = (...blocks: string[]) => joinWorkBlocks(...blocks).length > WORK_BRIEF_LIMIT;
  if (!over(staticBackground, lead, primary, part, found, context, technical))
    return { staticBackground, lead, primary, part, found, context, files, overflowed: false };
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
            return { staticBackground, lead, ...p, files, overflowed: true };
      }
    }
    throw new Error(
      "Cannot deliver this work in full: its worker cannot read the private handoff file on the primary host.",
    );
  }
  if (context) {
    const written = await writeHandoffRef(rt, slug, context, ref);
    files.context = written.file;
    const line = `Read the full reference context from this private file if needed. ${written.pointer}`;
    context =
      aside && parts.shownLabel
        ? `Previous reply shown to the user (reference), word for word — ${parts.shownLabel}:\n${line}`
        : line;
  }
  if (over(lead, primary, part, found, context, technical) && found) {
    const written = await writeHandoffRef(rt, slug, found, ref);
    files.found = written.file;
    found = `Already found by the agent that asked:\nRead the result already found in this private file before working. ${written.pointer}`;
  }
  const wholeInFile = async (head: string, text: string) => {
    const written = await writeHandoffRef(rt, slug, text, ref);
    return {
      text: `${head}\nRead the complete instruction in this private file before working. ${written.pointer}`,
      file: written.file,
    };
  };
  const partToFile = async () => {
    if (parts.part && over(lead, primary, part, found, context, technical)) {
      const written = await wholeInFile(parts.part.heading, parts.part.text);
      part = written.text;
      files.part = written.file;
    }
  };
  const partFirst = part.length > primary.length;
  if (partFirst) await partToFile();
  if (over(lead, primary, part, found, context, technical) && primary) {
    const written = await wholeInFile(heading, original);
    primary = written.text;
    files.primary = written.file;
  }
  if (!partFirst) await partToFile();
  if (over(lead, primary, part, found, context, technical) && lead) {
    const written = await writeHandoffRef(rt, slug, lead, ref);
    files.lead = written.file;
    lead = `Assignment from the agent that asked (your part of the work):\nRead the complete instruction in this private file before working. ${written.pointer}`;
  }
  if (over(lead, primary, part, found, context, technical))
    throw new Error(
      "Cannot deliver this work: the technical envelope exceeds the worker input limit.",
    );
  return { staticBackground: "", lead, primary, part, found, context, files, overflowed: true };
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
  const { text: out } = await appendEarlierWorkParts(
    rt,
    slug,
    ref,
    text ? [{ kind: "legacy", text }] : [],
    { text: earlier },
    hostId,
    staticBackground,
  );
  return out;
}

export async function appendEarlierWorkParts(
  _rt: Runtime,
  _slug: string,
  _ref: string,
  textParts: readonly BriefPart[],
  earlier: { text: string; parts?: readonly BriefPart[] },
  _hostId: string | null,
  staticBackground = "",
): Promise<{ text: string; parts: BriefPart[] }> {
  const text = renderBriefParts(textParts);
  const full = joinWorkBlocks(staticBackground, text, earlier.text);
  const whole: BriefPart[] = [
    ...(staticBackground ? [{ kind: "background" as const, text: staticBackground }] : []),
    ...textParts,
    ...(earlier.parts ?? (earlier.text ? [{ kind: "earlier" as const, text: earlier.text }] : [])),
  ];
  return { text: full, parts: whole };
}

/**
 * AGT-642: work that has not started takes a change in every text its start may send: the
 * brief, a replacement worker's own, and a routine run's, which then goes whole and not split
 * into its file. The texts are made first; the returned function puts them in place.
 */
export async function changeUnstarted(
  task: Task,
  change: (
    brief: string,
    parts: BriefPart[],
  ) => { brief: string; parts: BriefPart[] } | Promise<{ brief: string; parts: BriefPart[] }>,
): Promise<(files?: PendingTell["files"]) => void> {
  const h = task.handover;
  const baseParts = briefPartsOf(task);
  const next = await change(renderBriefParts(baseParts), baseParts);
  const ownBase = h ? briefPartsOf(h) : null;
  const own = h && ownBase ? await change(renderBriefParts(ownBase), ownBase) : null;
  return (files = []) => {
    task.brief = next.brief;
    Object.assign(task, briefPartsRecord(next.brief, next.parts));
    delete task.briefDelivery;
    delete task.runBrief;
    if (!h || !own) return;
    h.brief = own.brief;
    Object.assign(h, briefPartsRecord(own.brief, own.parts));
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

async function verifyHandoffFileRefs(
  rt: Runtime,
  slug: string,
  files: readonly BriefFileRef[],
  host: () => Promise<string | null>,
) {
  if (!files.length) return;
  const dir = join(`${resolve(rt.store.root)}-handoffs`, slug);
  if (!rt.primaryHostId || (await host()) !== rt.primaryHostId)
    throw new Error(
      "Cannot deliver this work in full: the worker cannot read its private handoff on this host.",
    );
  for (const { path, digest, length } of files) {
    const valid =
      dirname(path) === dir && /^t_[a-z0-9_]+\.[a-f0-9]{64}\.txt$/i.test(basename(path));
    const stat = valid ? await lstat(path).catch(() => null) : null;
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

/** Recheck delayed delivery from recorded descriptors only (legacy parts fall back to scanner). */
export async function verifyWorkHandoffParts(
  rt: Runtime,
  slug: string,
  parts: readonly BriefPart[],
  host: () => Promise<string | null>,
) {
  const files: BriefFileRef[] = [];
  for (const part of parts) {
    if (part.files?.length) files.push(...part.files);
    else if (part.kind === "legacy" && part.text)
      await verifyWorkHandoffs(rt, slug, part.text, host);
  }
  await verifyHandoffFileRefs(rt, slug, files, host);
}

/** Extract verified-shape handoff file descriptors from unfenced flat text. */
export function handoffFileRefsInText(rt: Runtime, slug: string, text: string): BriefFileRef[] {
  const dir = join(`${resolve(rt.store.root)}-handoffs`, slug);
  const files: BriefFileRef[] = [];
  mapUnfencedLines(text, (line) => {
    const match = WORK_FILE_LINES.exec(line);
    const path = match?.[2];
    if (path && dirname(path) === dir) {
      const digest = /^t_[a-z0-9_]+\.([a-f0-9]{64})\.txt$/i.exec(basename(path))?.[1];
      if (digest) files.push({ path, digest, length: Number(match?.[1]) });
    }
    return line;
  });
  return files;
}

/** Recheck delayed delivery, including a queued work item that changed host or outlived its file. */
export async function verifyWorkHandoffs(
  rt: Runtime,
  slug: string,
  text: string,
  host: () => Promise<string | null>,
) {
  await verifyHandoffFileRefs(rt, slug, handoffFileRefsInText(rt, slug, text), host);
}

/** The group a part moves with: what a wrapper holds goes with its heading; technical parts never move. */
const moveKind = (p: BriefPart): BriefPartKind =>
  p.wrapped && p.kind !== "technical" && p.kind !== "request" ? "earlier" : p.kind;

const MOVE_ORDER: readonly BriefPartKind[][] = [
  ["dialogue"],
  ["background"],
  ["earlier"],
  ["shown"],
  ["found"],
  ["desk"],
  ["user"],
  ["assignment"],
  ["legacy", "run"],
];

/** Render the detached dialogue entries into one reference block. */
export function fullDialogueBlock(dialogue: TaskDialogue): string {
  return `${DIALOGUE_HEADING}\n${dialogue.entries.map((e) => fence(e.text, true)).join("\n\n")}`;
}

/** Materialise dialogue placeholder or append detached dialogue for S2 start planning. */
export function expandDialogueParts(
  parts: readonly BriefPart[],
  slug: string,
  task: Pick<Task, "dialogue">,
  allowDetached: boolean,
): BriefPart[] {
  const hasPlaceholder = parts.some((p) => p.kind === "dialogue" && !p.text);
  const d = allowDetached ? task.dialogue : undefined;
  const usable = d?.detached && d.agent === slug && d.entries.length > 0 ? d : undefined;
  if (hasPlaceholder && !usable)
    throw new DeliveryError("part of the original request is unavailable");
  if (!usable) return [...parts];
  const block = fullDialogueBlock(usable);
  if (hasPlaceholder)
    return parts.map((p) => (p.kind === "dialogue" && !p.text ? { ...p, text: block } : p));
  return [...parts, { kind: "dialogue", text: block }];
}

function bytesDigest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function insertPointerPart(kept: readonly BriefPart[], pointer: string): BriefPart[] {
  const ptr: BriefPart = { kind: "technical", text: pointer };
  const footerAt = kept.findIndex((p) => p.kind === "technical" && p.source?.footer === true);
  const techAt = footerAt >= 0 ? footerAt : kept.findIndex((p) => p.kind === "technical");
  if (techAt < 0) return [...kept, ptr];
  return [...kept.slice(0, techAt), ptr, ...kept.slice(techAt)];
}

/**
 * S2 start planner: count all text items in UTF-8 bytes against WORK_INPUT_BYTES.
 * On overflow, move whole part groups in fixed order into one verified BB attachment.
 */
export async function planStartInput(
  rt: Runtime,
  projectId: string,
  parts: readonly BriefPart[],
  opts: {
    shown: string | undefined;
    /** Entries the visible line repeats; it may give way only when parts carry them all. Absent: a record of an earlier build. */
    shownFrom?: readonly string[] | undefined;
    /** Delivery correlation key kept inline and counted toward WORK_INPUT_BYTES. */
    key?: string | undefined;
    relayText?: string | undefined;
    supplied: readonly WorkerFileItem[];
    previousDelivery?: BriefDelivery | undefined;
  },
): Promise<{
  input: Array<import("./stateblock.ts").TextItem | WorkerFileItem>;
  delivery: BriefDelivery | undefined;
}> {
  const suppliedNames = new Set(opts.supplied.map((f) => basename(f.name ?? f.path).toLowerCase()));
  const choosePrefix = (reuse?: string): string => {
    if (reuse && ![...suppliedNames].some((n) => n.startsWith(reuse.toLowerCase()))) return reuse;
    for (let i = 0; i < 8; i++) {
      const candidate = `brief-${randomUUID()}`;
      if (![...suppliedNames].some((n) => n.startsWith(candidate.toLowerCase()))) return candidate;
    }
    throw new DeliveryError("BB could not save the instruction file");
  };
  const reusedPrefix =
    opts.previousDelivery?.projectId === projectId
      ? /^brief-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/i.exec(opts.previousDelivery.name)?.[0]
      : undefined;
  const prefix = choosePrefix(reusedPrefix);
  const pointer = overflowPointerLine(prefix);
  const keyItems = opts.key
    ? [
        {
          type: "text" as const,
          text: `<agents-key>${opts.key}</agents-key>`,
          mentions: [] as [],
          visibility: "agent-only" as const,
        },
      ]
    : [];
  const relayItems = opts.relayText
    ? [{ type: "text" as const, text: opts.relayText, mentions: [] as [] }]
    : [];
  const carried = new Set(parts.flatMap((p) => (p.text && p.from) || []));
  const canDropEcho =
    !!opts.shown?.trim() &&
    parts.some((p) => !!p.text && p.kind !== "technical" && p.kind !== "request") &&
    (!opts.shownFrom ||
      (opts.shownFrom.length > 0 && opts.shownFrom.every((id) => carried.has(id))));
  const echoModes = canDropEcho ? [opts.shown, ""] : [opts.shown];

  type Candidate = {
    inlineText: string;
    shown: string | undefined;
    movedIndices: number[];
    movedParts: BriefPart[];
  };
  let chosen: Candidate | null = null;

  for (const echo of echoModes) {
    // k = 0: inline only; k = 1..MOVE_ORDER.length: move cumulative groups
    let prevCount = -1;
    const movedKinds = new Set<BriefPartKind>();
    for (let k = 0; k <= MOVE_ORDER.length; k++) {
      if (k > 0) for (const kind of MOVE_ORDER[k - 1] ?? []) movedKinds.add(kind);
      const movedIndices: number[] = [];
      const kept: BriefPart[] = [];
      const movedParts: BriefPart[] = [];
      parts.forEach((p, idx) => {
        if (k > 0 && p.text && movedKinds.has(moveKind(p))) {
          movedIndices.push(idx);
          movedParts.push(p);
        } else {
          kept.push(p);
        }
      });
      if (k > 0 && movedIndices.length === prevCount) continue;
      prevCount = movedIndices.length;
      const inlineText =
        movedIndices.length > 0
          ? renderBriefParts(insertPointerPart(kept, pointer))
          : renderBriefParts(kept);
      const textItems = [...workerText(rt, inlineText, echo), ...keyItems, ...relayItems];
      if (textItemsBytes(textItems) <= WORK_INPUT_BYTES) {
        chosen = { inlineText, shown: echo, movedIndices, movedParts };
        break;
      }
    }
    if (chosen) break;
  }

  if (!chosen) throw new DeliveryError("the required instructions do not fit in one message");

  if (!chosen.movedParts.length) {
    return {
      input: [
        ...workerText(rt, chosen.inlineText, chosen.shown),
        ...keyItems,
        ...opts.supplied,
        ...relayItems,
      ],
      delivery: undefined,
    };
  }

  const body = renderBriefParts(chosen.movedParts);
  const bodyBytes = Buffer.from(body, "utf8");
  if (bodyBytes.byteLength > MAX_ATTACHMENT_BYTES)
    throw new DeliveryError("the remaining text exceeds BB’s file limit");
  const digest = sha256(body);

  let activePrefix = prefix;
  let inlineText = chosen.inlineText;
  let delivery: BriefDelivery | undefined;

  // Reuse an existing verified attachment only for the same project, prefix, and exact bytes.
  const prev = opts.previousDelivery;
  if (
    prev &&
    reusedPrefix === prefix &&
    prev.projectId === projectId &&
    prev.digest === digest &&
    prev.bytes === bodyBytes.byteLength &&
    prev.name.startsWith(prefix) &&
    prev.path &&
    !prev.path.startsWith("/") &&
    !prev.path.includes("..")
  ) {
    try {
      const read = await rt.sdk.projects.attachments.read({ projectId, path: prev.path });
      const readBytes =
        read.bytes instanceof Uint8Array
          ? read.bytes
          : new Uint8Array(await new Response(read.bytes).arrayBuffer());
      if (readBytes.byteLength === bodyBytes.byteLength && bytesDigest(readBytes) === digest) {
        delivery = { ...prev, indices: chosen.movedIndices };
      }
    } catch {
      // Expired or unreadable: fall through to fresh upload with a new prefix.
    }
  }

  if (!delivery) {
    if (reusedPrefix === prefix) {
      activePrefix = choosePrefix();
      inlineText = inlineText.replace(pointer, overflowPointerLine(activePrefix));
    }
    let uploaded: Awaited<ReturnType<Runtime["sdk"]["projects"]["attachments"]["upload"]>>;
    try {
      uploaded = await rt.sdk.projects.attachments.upload({
        projectId,
        filename: `${activePrefix}.txt`,
        clientFile: bodyBytes,
      });
    } catch {
      throw new DeliveryError("BB could not save the instruction file");
    }
    if (
      uploaded.type !== "localFile" ||
      (uploaded.sourceProjectId && uploaded.sourceProjectId !== projectId) ||
      typeof uploaded.name !== "string" ||
      !uploaded.name.startsWith(activePrefix) ||
      typeof uploaded.path !== "string" ||
      !uploaded.path ||
      uploaded.path.startsWith("/") ||
      uploaded.path.includes("..") ||
      (typeof uploaded.sizeBytes === "number" && uploaded.sizeBytes !== bodyBytes.byteLength)
    )
      throw new DeliveryError("BB could not verify the instruction file");
    try {
      const read = await rt.sdk.projects.attachments.read({ projectId, path: uploaded.path });
      const readBytes =
        read.bytes instanceof Uint8Array
          ? read.bytes
          : new Uint8Array(await new Response(read.bytes).arrayBuffer());
      if (readBytes.byteLength !== bodyBytes.byteLength || bytesDigest(readBytes) !== digest)
        throw new DeliveryError("BB could not verify the instruction file");
    } catch (err) {
      if (err instanceof DeliveryError) throw err;
      throw new DeliveryError("BB could not verify the instruction file");
    }
    delivery = {
      container: "attachment",
      projectId,
      name: uploaded.name,
      path: uploaded.path,
      digest,
      bytes: bodyBytes.byteLength,
      indices: chosen.movedIndices,
    };
  }

  const fileItem: WorkerFileItem = {
    type: "localFile",
    name: delivery.name,
    path: delivery.path,
    sizeBytes: delivery.bytes,
    sourceProjectId: projectId,
    visibility: "agent-only",
  };
  return {
    input: [
      ...workerText(rt, inlineText, chosen.shown, fileItem),
      ...keyItems,
      ...opts.supplied,
      ...relayItems,
    ],
    delivery,
  };
}
