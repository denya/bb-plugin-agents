// The Agent panel's data: notes, working notes, starred
// rows and the files list. Writes run inside the agent's queue.

import { join } from "node:path";
import { fileIcon, keepCopy, MAX_KEPT_BYTES, mayCopy, orderedArtifacts } from "./artifacts.ts";
import { type HouseStar, houseStars } from "./houseStars.ts";
import { addNote, notesUsed, removeNote, replaceNote } from "./notes.ts";
import { isSandbox, type Runtime } from "./runtime.ts";
import { starRows } from "./stars.ts";
import { type Note, type NoteKind, notesLimitOf } from "./types.ts";

export interface NotesView {
  notes: Note[];
  used: number;
  limit: number;
  working: string;
}

export async function notesList(rt: Runtime, slug: string): Promise<NotesView> {
  const record = rt.store.require(slug);
  const notes = [...record.notes.notes].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return {
    notes,
    used: notesUsed(record.notes.notes),
    limit: notesLimitOf(record.agent),
    working: await rt.store.readFileText(slug, "state"),
  };
}

/** A note written or changed by the user: the agent learns it before its next message. */
async function userChanged(rt: Runtime, slug: string): Promise<void> {
  const a = rt.store.require(slug).agent;
  if (a.frontDesk.threadId) a.seedDirty = true;
  await rt.store.saveNotes(slug);
  await rt.store.saveAgent(slug);
  await rt.rebuildSeed(slug);
  rt.signal(slug, "notes");
  rt.notesChanged();
}

export function notesSave(
  rt: Runtime,
  input: {
    slug: string;
    id?: string | undefined;
    text: string;
    kind?: NoteKind | undefined;
    by?: "agent" | "user" | undefined;
    from?: string | undefined;
  },
): Promise<Note> {
  return rt.store.run(input.slug, async () => {
    const file = rt.store.require(input.slug).notes;
    const sending = rt.hindsightSending(input.slug);
    const res = input.id
      ? replaceNote(
          file,
          { id: input.id, text: input.text, kind: input.kind, by: input.by ?? "user" },
          sending,
          undefined,
          notesLimitOf(rt.store.require(input.slug).agent),
        )
      : addNote(
          file,
          { text: input.text, kind: input.kind, by: input.by ?? "user", from: input.from },
          sending,
          undefined,
          notesLimitOf(rt.store.require(input.slug).agent),
        );
    if (!res.ok) throw new Error(res.reason);
    if (!res.existed) await userChanged(rt, input.slug);
    return res.note;
  });
}

export function notesRemove(rt: Runtime, slug: string, id: string): Promise<void> {
  return rt.store.run(slug, async () => {
    if (removeNote(rt.store.require(slug).notes, id)) await userChanged(rt, slug);
  });
}

export function clearWorking(rt: Runtime, slug: string): Promise<void> {
  return rt.store.run(slug, async () => {
    await rt.store.writeFileText(slug, "state", "");
    const a = rt.store.require(slug).agent;
    if (a.frontDesk.threadId && !a.seedDirty) {
      a.seedDirty = true;
      await rt.store.saveAgent(slug);
    }
    await rt.rebuildSeed(slug);
    rt.signal(slug, "notes");
  });
}

export function starsList(rt: Runtime, slug: string) {
  const record = rt.store.require(slug);
  return starRows(record.starred, rt.store.view(slug), record.agent.name);
}

/** stars.all (AGT-627): every live agent's stars in one list, for the page only. */
export function allStars(
  rt: Runtime,
  caller: { readonly kind: "client" | "plugin"; readonly pluginId?: string },
): { items: HouseStar[] } {
  if (caller.kind !== "client")
    throw new Error("The list of saved items is for the Agents page only.");
  const agents = rt.store.slugs().flatMap((slug) => {
    const rec = rt.store.require(slug);
    // An agent with nothing starred needs no read of its chat; a test agent is left out,
    // as in the work list.
    if (rec.agent.archivedAt || isSandbox(slug, rec) || !rec.starred.items.length) return [];
    return [
      {
        slug,
        name: rec.agent.name,
        archived: false,
        stars: rec.starred.items,
        rows: starsList(rt, slug),
      },
    ];
  });
  return { items: houseStars(agents) };
}

/** Files and links of results, pinned first; ids never leave as text. */
export function artifactsList(rt: Runtime, slug: string) {
  return orderedArtifacts(rt.store.require(slug).artifacts.items).map((a) => ({
    id: a.id,
    kind: a.kind,
    label: a.label,
    target: a.target,
    url: a.url,
    taskTitle: a.taskTitle,
    anchor: a.entryId,
    ts: a.ts,
    pinned: a.pinnedAt !== null,
    missing: a.missing,
    icon: a.kind === "link" ? "link" : fileIcon(a.label),
    // A kept copy opens instead of the original.
    open:
      a.kept && rt.primaryHostId
        ? { kind: "host" as const, hostId: rt.primaryHostId, path: a.kept.path }
        : a.target,
  }));
}

/**
 * Pin or unpin a file or link. Pinning a file copies it to the
 * agent's kept/ when the copy guard allows, it is on this machine and at
 * most 50 MB; otherwise it is pinned without a copy and the reason returned.
 */
export function artifactsPin(
  rt: Runtime,
  input: { slug: string; id: string; pinned: boolean },
): Promise<{ copied?: boolean; reason?: string }> {
  return rt.store.run(input.slug, async () => {
    const record = rt.store.require(input.slug);
    const item = record.artifacts.items.find((a) => a.id === input.id);
    if (!item) throw new Error("That file is no longer in the list.");
    const done = async (out: { copied?: boolean; reason?: string }) => {
      await rt.store.saveArtifacts(input.slug);
      rt.signal(input.slug, "artifacts");
      return out;
    };
    if (!input.pinned) {
      item.pinnedAt = null;
      return done({});
    }
    item.pinnedAt = new Date().toISOString();
    if (item.kind !== "file" || !item.target || item.kept) return done({});
    let path: string | null = null;
    let reason: string | null = null;
    let workspaceRoot: string | undefined;
    const t = item.target;
    if (t.kind === "workspace") {
      const env = await rt.sdk.environments
        .get({ environmentId: t.environmentId })
        .catch(() => null);
      if (!env?.path) reason = "not found";
      else if (env.hostId && rt.primaryHostId && env.hostId !== rt.primaryHostId)
        reason = "on another machine";
      else {
        path = join(env.path, t.path);
        workspaceRoot = env.path;
      }
    } else if (t.kind === "host") {
      if (rt.primaryHostId && t.hostId !== rt.primaryHostId) reason = "on another machine";
      else path = t.path;
    } else {
      // Thread storage lives under ~/.bb, which the copy guard never copies from.
      reason = "this file is not copied";
    }
    if (!path) return done({ copied: false, reason: reason ?? "not found" });
    const dir = rt.store.dir(input.slug);
    const guard = await mayCopy(path, rt.store.root, join(dir, "kept"), { workspaceRoot });
    if (!guard.ok) return done({ copied: false, reason: guard.reason });
    if (guard.size > MAX_KEPT_BYTES) return done({ copied: false, reason: "larger than 50 MB" });
    item.kept = await keepCopy(guard.real, dir, item.id);
    item.missing = false;
    return done({ copied: true });
  });
}
