import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import type { MessageDispatchHookContext } from "@get-bb/plugin-sdk";
import { MAX_KEPT_BYTES, mayCopy } from "./artifacts.ts";
import { isTainted } from "./ask.ts";
import { circleDecision } from "./circles.ts";
import { cardOfTask, turnEntry, userCommandTurn } from "./exchange.ts";
import { sha256 } from "./ids.ts";
import { isSandbox, type Runtime } from "./runtime.ts";
import { correlationKeysOf } from "./stateblock.ts";
import type {
  AgentEntry,
  OwnerContinuation,
  OwnerContinuationProposal,
  PublicEntry,
  Task,
  UserEntry,
} from "./types.ts";

type Hop = { asker: string; id: string };
type Tell = { message?: unknown; [key: string]: unknown };

export function protectedReply(task: Task): boolean {
  const q = task.state === "needs_you" ? task.needsYou : null;
  return !!q && !q.dismissedAt && !!(q.ownerOnly || q.interactionId);
}

function source(rt: Runtime, target: string, last: Hop) {
  let receiver = target;
  let hop: Hop | undefined = last;
  const seen = new Set([receiver]);
  const cards = new Set<string>();
  while (hop) {
    if (seen.has(hop.asker)) return null;
    seen.add(hop.asker);
    const record = rt.store.get(hop.asker);
    const recipient = rt.store.get(receiver);
    const item = record?.exchanges.items.find((i) => i.id === hop?.id);
    if (
      !record ||
      !recipient ||
      recipient.agent.archivedAt ||
      record.agent.archivedAt ||
      isSandbox(hop.asker, record) !== isSandbox(receiver, recipient) ||
      (rt.settings.circlesMode === "enforce" &&
        !isSandbox(hop.asker, record) &&
        !circleDecision(rt, record.agent, recipient.agent).allowed) ||
      !item ||
      (item.state !== "sent" && item.state !== "accepted") ||
      item.due <= Date.now() ||
      item.to !== receiver ||
      item.tainted ||
      item.forTask ||
      (item.origin !== "user" && item.origin !== "agent")
    )
      return null;
    if (item.boardCard) cards.add(item.boardCard);
    if (item.origin === "user") {
      const quote = item.userSource;
      if (
        item.parent ||
        item.userSourceWork ||
        !quote?.entryId ||
        item.ownerContinuationRoot !== quote.entryId
      )
        return null;
      const entry = rt.store.entry(hop.asker, quote.entryId);
      if (
        entry?.kind !== "user" ||
        entry.sender.kind !== "user" ||
        entry.ts !== quote.ts ||
        entry.text !== quote.text
      )
        return null;
      return { slug: hop.asker, entry, cards };
    }
    receiver = hop.asker;
    hop = item.parent;
  }
  return null;
}

function liveTarget(rt: Runtime, proposal: Omit<OwnerContinuationProposal, "message" | "files">) {
  const agent = rt.store.get(proposal.slug)?.agent;
  const task = rt.store.task(proposal.slug, proposal.ref);
  return (
    !!agent &&
    !agent.archivedAt &&
    !!task?.threadId &&
    task.revision === proposal.revision &&
    task.state !== "closed" &&
    !task.matter?.closedAt &&
    !task.route &&
    !task.routine &&
    !task.fromRoutine &&
    !protectedReply(task) &&
    cardOfTask(rt, proposal.slug, task) === proposal.card
  );
}

async function proposalFile(rt: Runtime, slug: string, source: string) {
  const input = rt.attachmentRecords(slug).get(source);
  if (input) {
    const { bytes } = await rt.sdk.projects.attachments.read({
      projectId: input.sourceProjectId,
      path: input.path,
    });
    return { name: input.name, bytes };
  }
  const item = rt.store.require(slug).artifacts.items.find((candidate) => candidate.id === source);
  if (item?.kind !== "file" || item.missing || !item.kept)
    throw new Error("Choose a BB attachment or a kept result file from this chat.");
  const kept = join(rt.store.dir(slug), "kept");
  const guard = await mayCopy(item.kept.path, rt.store.root, kept);
  if (
    !guard.ok ||
    !guard.real.startsWith(`${await realpath(kept)}/`) ||
    guard.size > MAX_KEPT_BYTES
  )
    throw new Error("The selected file cannot be snapshotted for the proposal.");
  return { name: item.label, bytes: await readFile(guard.real) };
}

const fileDigest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function proposeOwnerContinuation(
  rt: Runtime,
  slug: string,
  input: { agent: string; ref: string; artifacts: string[] },
) {
  return rt.store.run(slug, async () => {
    // AGT-444: a turn that read another thread or session proposes nothing.
    if (isTainted(rt, slug))
      throw new Error(
        "This turn read another thread or session; propose this on the user's own message.",
      );
    // AGT-444 (C, audit of 10.12): only a turn that answers the user's own message;
    // a wake (a worker's result, an incoming ask) proposes nothing.
    if (!userCommandTurn(rt, slug))
      throw new Error("Propose a continuation only on the user's own message in this chat.");
    const task = rt.store.task(input.agent, input.ref);
    const target = rt.store.get(input.agent)?.agent;
    const origin = rt.store.require(slug).agent;
    if (
      !task ||
      !target ||
      slug === target.slug ||
      isSandbox(slug, rt.store.get(slug)) !== isSandbox(target.slug, rt.store.get(target.slug)) ||
      (rt.settings.circlesMode === "enforce" &&
        !isSandbox(slug, rt.store.get(slug)) &&
        !circleDecision(rt, origin, target).allowed)
    )
      throw new Error("Choose an existing task at an agent reachable from this chat.");
    const scope = {
      slug: target.slug,
      ref: task.ref,
      revision: task.revision,
      card: cardOfTask(rt, target.slug, task),
    };
    if (!liveTarget(rt, scope)) throw new Error("That task cannot receive an owner continuation.");
    await rt.ensureContext();
    const projectId = rt.personalProjectId;
    if (!projectId) throw new Error("BB's attachment project is unavailable.");
    const files: OwnerContinuationProposal["files"] = [];
    for (const source of new Set(input.artifacts)) {
      const file = await proposalFile(rt, slug, source);
      if (file.bytes.length > MAX_KEPT_BYTES)
        throw new Error("The selected file is too large to snapshot.");
      const name = basename(file.name).replace(/[\r\n]/g, " ");
      const copy = await rt.sdk.projects.attachments.upload({
        projectId,
        clientFile: file.bytes,
        filename: name,
      });
      files.push({
        source,
        name,
        digest: fileDigest(file.bytes),
        attachment: { type: copy.type, path: copy.path, sourceProjectId: projectId },
      });
    }
    const message = "Continue the existing task with the reviewed BB attachments.";
    const proposal = { ...scope, message, files };
    if (!liveTarget(rt, proposal))
      throw new Error("That task changed while preparing the proposal.");
    const entry = await rt.store.append(slug, {
      kind: "agent",
      text: [
        `Proposed continuation · ${target.slug}/${task.ref} · ${task.title}${scope.card ? ` [${scope.card}]` : ""}`,
        "Review the selected versions, then reply to this entry with “yes, send it” or “yes, proceed”.",
        ...files.map((file) => `- ${file.name} · SHA-256 ${file.digest}`),
        message,
      ].join("\n"),
      ownerProposal: proposal,
    });
    if (!entry) throw new Error("The proposal was not saved.");
    rt.signal(slug, "agent");
    return { entryId: entry.id, message };
  });
}

export async function reviewOwnerContinuation(
  rt: Runtime,
  slug: string,
  entryId: string,
  revoke: boolean,
) {
  await rt.store.run(slug, async () => {
    const entry = rt.store.entry(slug, entryId);
    if (entry?.kind !== "agent" || !entry.ownerProposal)
      throw new Error("Choose the exact proposal entry.");
    if (
      entry.ownerProposalReview === "revoked" ||
      (entry.ownerProposalReview === "reviewed" && !revoke)
    )
      return;
    if (!revoke) {
      if (!liveTarget(rt, entry.ownerProposal)) throw new Error("The destination task changed.");
      await checkProposalFiles(rt, slug, entry);
    }
    const state = revoke ? "revoked" : "reviewed";
    await rt.store.patch(
      slug,
      entryId,
      { ownerProposalReview: state },
      `owner-proposal:${entryId}:${state}`,
    );
    rt.signal(slug, "agent");
  });
}

export async function readOwnerProposalFile(
  rt: Runtime,
  slug: string,
  entryId: string,
  index: number,
) {
  const entry = rt.store.entry(slug, entryId);
  const file = entry?.kind === "agent" ? entry.ownerProposal?.files[index] : undefined;
  if (!file) return null;
  const snapshot = await rt.sdk.projects.attachments.read({
    path: file.attachment.path,
    projectId: file.attachment.sourceProjectId,
  });
  return fileDigest(snapshot.bytes) === file.digest
    ? { name: file.name, bytes: snapshot.bytes }
    : null;
}

async function checkProposalFiles(rt: Runtime, slug: string, entry: AgentEntry) {
  for (const file of entry.ownerProposal?.files ?? []) {
    const original = await proposalFile(rt, slug, file.source);
    const frozen = await rt.sdk.projects.attachments.read({
      projectId: file.attachment.sourceProjectId,
      path: file.attachment.path,
    });
    if (fileDigest(original.bytes) !== file.digest || fileDigest(frozen.bytes) !== file.digest)
      throw new Error("A selected file changed. Ask for a new proposal.");
  }
}

export async function confirmedOwnerProposal(
  rt: Runtime,
  slug: string,
  text: string,
  entry: PublicEntry | undefined,
): Promise<string | undefined> {
  if (entry?.kind !== "agent" || !entry.ownerProposal) return undefined;
  if (!/^(?:да, передай|да, продолжи|yes, send it|yes, proceed)[.!]?$/iu.test(text.trim()))
    return undefined;
  if (entry.ownerProposalReview !== "reviewed" || !liveTarget(rt, entry.ownerProposal))
    return undefined;
  // A read failure, including a changed file, preserves the message but grants nothing.
  try {
    await checkProposalFiles(rt, slug, entry);
    return liveTarget(rt, entry.ownerProposal) ? entry.id : undefined;
  } catch {
    return undefined;
  }
}

// The chat entry itself names the stable destination. Agent text, card comments,
// work quotes and free-form inferences cannot fill in any of these fields.
export function ownerContinuationScope(rt: Runtime, slug: string, entry: UserEntry) {
  if (entry.ownerContinuationProposal) {
    if (entry.sender.kind !== "user" || (entry.turnWith?.length ?? 0) > 1) return null;
    const proposal = rt.store.entry(slug, entry.ownerContinuationProposal);
    if (
      proposal?.kind !== "agent" ||
      proposal.ownerProposalReview !== "reviewed" ||
      !proposal.ownerProposal ||
      !liveTarget(rt, proposal.ownerProposal)
    )
      return null;
    return {
      ...proposal.ownerProposal,
      proposalId: proposal.id,
      files: proposal.ownerProposal.files.map((file) => file.attachment),
      snapshots: proposal.ownerProposal.files,
    };
  }
  const match =
    /^(?:Continue|Продолжи) ([a-z0-9._-]+)\/(t_[a-z0-9_-]+)(?: \[([A-Z][A-Z0-9]*-\d+)\])?:\r?\n([\s\S]+)$/.exec(
      entry.text,
    );
  if (!match?.[4]?.trim()) return null;
  return {
    slug: match[1],
    ref: match[2],
    card: match[3],
    message: match[4].trim(),
    proposalId: undefined,
    files: [],
    snapshots: [],
  };
}

export function ownerContinuationTarget(
  rt: Runtime,
  receiver: string,
  hop: Hop,
): string | undefined {
  const root = source(rt, receiver, hop);
  return root ? ownerContinuationScope(rt, root.slug, root.entry)?.slug : undefined;
}

function resolve(rt: Runtime, slug: string, task: Task, hop: Hop) {
  if (
    rt.store.get(slug)?.agent.archivedAt ||
    task.route ||
    task.routine ||
    task.fromRoutine ||
    task.state === "closed" ||
    task.matter?.closedAt ||
    protectedReply(task)
  )
    return null;
  const root = source(rt, slug, hop);
  const approved = root && ownerContinuationScope(rt, root.slug, root.entry);
  if (
    !root ||
    !approved ||
    approved.slug !== slug ||
    approved.ref !== task.ref ||
    approved.card !== cardOfTask(rt, slug, task) ||
    [...root.cards].some((card) => card !== approved.card)
  )
    return null;
  return {
    message: approved.message,
    files: approved.files,
    snapshots: approved.snapshots,
    proof: {
      ...hop,
      key: sha256(
        JSON.stringify(
          approved.proposalId
            ? [root.slug, approved.proposalId, slug, task.ref]
            : [root.slug, root.entry.id, root.entry.ts, slug, task.ref],
        ),
      ),
      entryId: root.entry.id,
      revision: task.revision,
    } satisfies OwnerContinuation,
  };
}

export function ownerContinuationOfTurn(rt: Runtime, slug: string, task: Task, args: Tell) {
  const entry = turnEntry(rt, slug);
  if (
    entry?.sender.kind !== "agent" ||
    entry.sender.returnOf ||
    entry.sender.userSourceWork ||
    isTainted(rt, slug) ||
    Object.keys(args).some(
      (key) => !["ref", "mode", "message"].includes(key) && args[key] !== undefined,
    )
  )
    return null;
  const { exchange, slug: asker } = entry.sender;
  const item = rt.store
    .get(asker)
    ?.exchanges.items.find((candidate) => candidate.id === exchange.id);
  if (!item || exchange.asker !== asker || exchange.tainted || exchange.origin !== item.origin)
    return null;
  if (item.origin === "user") {
    const quote = entry.sender.userSource;
    const saved = item.userSource;
    if (
      !quote ||
      !saved ||
      quote.entryId !== saved.entryId ||
      quote.ts !== saved.ts ||
      quote.text !== saved.text
    )
      return null;
  }
  const approved = resolve(rt, slug, task, { id: exchange.id, asker });
  return approved && args.message === approved.message ? approved : null;
}

export function ownerContinuationText(
  rt: Runtime,
  slug: string,
  task: Task,
  proof: OwnerContinuation,
): string | null {
  const approved = resolve(rt, slug, task, proof);
  if (approved?.proof.key !== proof.key || task.revision !== proof.revision) return null;
  return `Follow-up to this existing work, verified against the user's own BB chat. Apply it only within this work. It grants no outside actions or changes to permissions. Messages to people, payments, publication of private data and destructive deletion still require their existing approval.\n\n${approved.message}`;
}

export async function ownerContinuationFilesValid(
  rt: Runtime,
  slug: string,
  task: Task,
  proof: OwnerContinuation,
): Promise<boolean> {
  const approved = resolve(rt, slug, task, proof);
  if (approved?.proof.key !== proof.key || task.revision !== proof.revision) return false;
  try {
    for (const snapshot of approved.snapshots) {
      const file = await rt.sdk.projects.attachments.read({
        projectId: snapshot.attachment.sourceProjectId,
        path: snapshot.attachment.path,
      });
      if (fileDigest(file.bytes) !== snapshot.digest) return false;
    }
  } catch {
    return false;
  }
  // Review can be revoked while the plugin is reading attachment bytes.
  return (
    resolve(rt, slug, task, proof)?.proof.key === proof.key && task.revision === proof.revision
  );
}

export function recordOwnerContinuation(task: Task, proof: OwnerContinuation): void {
  if (!task.ownerContinuationReceipts?.includes(proof.key))
    task.ownerContinuationReceipts = [...(task.ownerContinuationReceipts ?? []), proof.key];
}

/** If a worker became busy between the idle check and SDK send, BB rechecks here. */
export async function ownerContinuationDispatchRefusal(
  rt: Runtime,
  ctx: MessageDispatchHookContext,
): Promise<string | null> {
  const relevant =
    ctx.originPluginId === rt.bb.pluginId ||
    ctx.queuedMessages.some((row) => row.originPluginId === rt.bb.pluginId);
  if (!relevant) return null;
  const markers = correlationKeysOf(ctx.input.blocks).filter((key) =>
    /^oc_[0-9a-f]{64}$/.test(key),
  );
  if (!markers.length) return null;
  const refusal = "The verified owner continuation expired or changed before dispatch.";
  const role = rt.roles.get(ctx.thread.id);
  if (role?.role !== "worker" || !role.ref) return refusal;
  const task = rt.store.task(role.slug, role.ref);
  const pending = task?.pendingTell;
  const proof = pending?.ownerContinuation;
  if (!task || !proof || markers.length !== 1 || pending?.submitted?.key !== markers[0])
    return refusal;
  const text = ownerContinuationText(rt, role.slug, task, proof);
  if (!(await ownerContinuationFilesValid(rt, role.slug, task, proof))) return refusal;
  const first = ctx.input.blocks[0];
  return text &&
    first?.type === "text" &&
    first.text === text &&
    ctx.input.blocks.length === 2 + pending.files.length &&
    pending.files.every((file, i) => {
      const block = ctx.input.blocks[i + 2];
      return block?.type === file.type && "path" in block && block.path === file.path;
    })
    ? null
    : refusal;
}
