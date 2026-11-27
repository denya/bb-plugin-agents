// The Agent panel's data (spec v3 section 7): notes, working notes, starred
// rows and the files list. Writes run inside the agent's queue.

import { orderedArtifacts } from "./artifacts.ts";
import { addNote, notesUsed, removeNote, replaceNote } from "./notes.ts";
import type { Runtime } from "./runtime.ts";
import { starRows } from "./stars.ts";
import { LIMITS, type Note, type NoteKind } from "./types.ts";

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
    limit: LIMITS.notes,
    working: await rt.store.readFileText(slug, "state"),
  };
}

/** A note written or changed by the user: the agent learns it before its next message (7.6). */
async function userChanged(rt: Runtime, slug: string): Promise<void> {
  const a = rt.store.require(slug).agent;
  if (a.frontDesk.threadId) a.seedDirty = true;
  await rt.store.saveNotes(slug);
  await rt.store.saveAgent(slug);
  await rt.rebuildSeed(slug);
  rt.signal(slug, "notes");
}

export function notesSave(
  rt: Runtime,
  input: { slug: string; id?: string | undefined; text: string; kind?: NoteKind | undefined },
): Promise<Note> {
  return rt.store.run(input.slug, async () => {
    const file = rt.store.require(input.slug).notes;
    const sending = rt.hindsightSending(input.slug);
    const res = input.id
      ? replaceNote(
          file,
          { id: input.id, text: input.text, kind: input.kind, by: "user" },
          sending,
        )
      : addNote(file, { text: input.text, kind: input.kind, by: "user" }, sending);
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
    await rt.rebuildSeed(slug);
    rt.signal(slug, "notes");
  });
}

export function starsList(rt: Runtime, slug: string) {
  const record = rt.store.require(slug);
  return starRows(record.starred, rt.store.view(slug), record.agent.name);
}

/** Files and links of results, pinned first; ids never leave as text (10.1). */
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
  }));
}
