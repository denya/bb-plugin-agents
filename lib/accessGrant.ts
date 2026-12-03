// AGT-331 (D-027) §4: the plugin process writes an agent's access, never the model.
// The desk adds what the user named (agents_access_add); the user can also run
// `bb agents access <slug> add|remove|list`. Workers and routine runs only report a
// `needs access: …` line. Every addition is visible: the reply line, a notes line and
// `access list` with source and date; one remove reverts it.
import {
  type AccessEntry,
  type AccessKind,
  entryId,
  mergeAccess,
  normaliseEntry,
  readAccessFile,
  recordGrants,
  rejectEntry,
  removeAccess,
  writeBook,
} from "./access.ts";
import { accessFileOf, bookOf } from "./accessRuntime.ts";
import { addNote } from "./notes.ts";
import type { Runtime } from "./runtime.ts";
import { notesLimitOf } from "./types.ts";

export interface GrantInput {
  hosts?: string[] | undefined;
  dirs?: string[] | undefined;
  machLookup?: string[] | undefined;
  allow?: string[] | undefined;
  tool?: string | undefined;
  reason: string;
  userQuote?: string | undefined;
}

export interface GrantOutcome {
  added: AccessEntry[];
  already: AccessEntry[];
  rejected: string[];
  /** One line for the user. */
  line: string;
}

export function entriesOf(g: Omit<GrantInput, "reason">): AccessEntry[] {
  const pick = (kind: AccessKind, xs?: string[]) =>
    (xs ?? []).map((value) => normaliseEntry({ kind, value }));
  return [
    ...pick("host", g.hosts),
    ...pick("dir", g.dirs),
    ...pick("mach", g.machLookup),
    ...pick("allow", g.allow),
  ];
}

const show = (es: readonly AccessEntry[]) =>
  es.map((e) => (e.kind === "host" ? e.value : `${e.kind} ${e.value}`)).join(", ");

/** Providers of this agent that do not read a project-local Claude settings file. */
function blindProviders(rt: Runtime, slug: string): string[] {
  const a = rt.store.require(slug).agent;
  const ps = new Set<string>();
  const desk = a.frontDesk.provider ?? a.model?.provider ?? null;
  if (desk) ps.add(desk);
  if (a.workerModel?.provider) ps.add(a.workerModel.provider);
  return [...ps].filter((p) => p !== "claude-code");
}

/** Adds entries to the agent's file (add-only). Call inside the agent's queue. */
export async function grantAccess(
  rt: Runtime,
  slug: string,
  input: GrantInput,
  source: "user-named" | "cli" | "recipe",
): Promise<GrantOutcome> {
  const file = accessFileOf(rt, slug);
  if (!file)
    throw new Error(
      "This agent has no folder yet (it gets one with its first message or run); try again after that.",
    );
  const all = entriesOf(input);
  if (!all.length) throw new Error("Name at least one host, dir, mach service or tool.");
  const rejected: string[] = [];
  const ok: AccessEntry[] = [];
  for (const e of all) {
    const why = rejectEntry(e);
    if (why) rejected.push(why);
    else ok.push(e);
  }
  const res = ok.length ? mergeAccess(file, ok) : { status: "unchanged" as const, entries: [] };
  if (res.status === "invalid")
    throw new Error(
      `The access file ${file} is not valid JSON (${res.why ?? "unreadable"}); it was left as is. Fix or delete it, then try again.`,
    );
  const added = res.entries;
  const addedIds = new Set(added.map(entryId));
  const already = ok.filter((e) => !addedIds.has(entryId(e)));
  const now = new Date().toISOString();
  const { file: bf, book } = bookOf(rt, slug);
  recordGrants(book, added, {
    source,
    date: now,
    reason: input.reason.slice(0, 300),
    ...(input.userQuote ? { userQuote: input.userQuote.slice(0, 300) } : {}),
    ...(input.tool ? { tool: input.tool.slice(0, 80) } : {}),
  });
  const after = readAccessFile(file);
  if (after.status === "ok") book.snapshot = after.text;
  writeBook(bf, book);
  if (added.length) {
    const what = input.tool ?? input.reason;
    const quote = input.userQuote ? ` («${input.userQuote.slice(0, 120)}»)` : "";
    writeNote(
      rt,
      slug,
      `Access: ${now.slice(0, 10)} ${what} → ${show(added)}${quote}`.slice(0, 400),
    );
  }
  const parts: string[] = [];
  if (added.length)
    parts.push(`Added ${show(added)} to my access${input.tool ? ` for ${input.tool}` : ""}.`);
  if (already.length) parts.push(`Already there: ${show(already)}.`);
  if (rejected.length) parts.push(`Not added: ${rejected.join("; ")}.`);
  const blind = blindProviders(rt, slug);
  const hosts = added.filter((e) => e.kind === "host").map((e) => e.value);
  if (added.length && blind.length)
    parts.push(
      `Recorded. ${blind.join(", ")} does not read this agent's access file, so ${hosts.length ? hosts.join(", ") : "these entries"} may stay blocked there; open them in your own ${blind.join("/")} settings.`,
    );
  if (added.length) parts.push("It applies from the next run.");
  return { added, already, rejected, line: parts.join(" ") };
}

/** The user's remove (CLI). */
export function revokeAccess(rt: Runtime, slug: string, input: Omit<GrantInput, "reason">) {
  const file = accessFileOf(rt, slug);
  if (!file) throw new Error("This agent has no access file yet.");
  const res = removeAccess(file, entriesOf(input));
  if (res.status === "invalid")
    throw new Error(`The access file ${file} is not valid JSON; it was left as is.`);
  const { file: bf, book } = bookOf(rt, slug);
  const after = readAccessFile(file);
  if (after.status === "ok") book.snapshot = after.text;
  writeBook(bf, book);
  return res.entries;
}

/** One notes line, so the desk knows its grants after a context rebuild. */
function writeNote(rt: Runtime, slug: string, text: string): void {
  const record = rt.store.require(slug);
  const res = addNote(
    record.notes,
    { text, kind: "state", by: "agent" },
    rt.hindsightSending(slug),
    undefined,
    notesLimitOf(record.agent),
  );
  if (!res.ok || res.existed) return;
  void rt.store
    .saveNotes(slug)
    .then(() => rt.rebuildSeed(slug))
    .then(() => {
      rt.signal(slug, "notes");
      rt.notesChanged();
    })
    .catch((e) => rt.bb.log.warn(`access note: ${String(e)}`));
}
