// AGT-331 (D-027) §4: the plugin process writes an agent's access, never the model.
// The desk adds what the user named (agents_access_add); the user can also run
// `bb agents access <slug> add|remove|list`. Workers and routine runs only report a
// `needs access: …` line. Every addition is visible: the reply line, a notes line and
// `access list` with source and date; one remove reverts it.
import {
  type AccessEntry,
  type AccessKind,
  ALLOW_WARNING,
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
import { isTainted, readOthersInTurn } from "./ask.ts";
import { cliRecipe } from "./cliRecipes.ts";
import { superDelegateOfTurn, userQuotedForNote, userSourceOfTurn } from "./delegate.ts";
import { turnEntry, turnOrigin, userCommandTurn } from "./exchange.ts";
import { addNote } from "./notes.ts";
import { pluginThread } from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import { notesLimitOf } from "./types.ts";

export interface GrantInput {
  hosts?: string[] | undefined;
  dirs?: string[] | undefined;
  machLookup?: string[] | undefined;
  allow?: string[] | undefined;
  tool?: string | undefined;
  reason: string;
  /** Set by the plugin only (AGT-331 v3.1): the user's words the grant rests on. */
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
/** AGT-345 (D-039): sources that are the user's own word (CLI, or proven by the plugin). */
const USER_SOURCES = new Set(["cli", "user-turn", "user-words", "relay"]);

export async function grantAccess(
  rt: Runtime,
  slug: string,
  input: GrantInput,
  source: "user-named" | "cli" | "recipe" | "user-turn" | "user-words" | "relay",
  // AGT-349 (D-040): the CLI caller's thread; `cli` from a plugin thread is refused.
  fromThread?: string,
): Promise<GrantOutcome> {
  if (source === "cli" && fromThread && pluginThread(rt, fromThread))
    throw new Error(
      "From an agent's thread, access changes only on the user's proven word (their own turn, --user-words or a relay).",
    );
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
    // AGT-331 v3.2 (D-030): an allow rule skips the classifier; only the user's CLI writes one.
    // AGT-345 (D-039): or an agent's thread on the user's own message, proven by the plugin.
    const why =
      e.kind === "allow" && !USER_SOURCES.has(source)
        ? `allow ${e.value}: only the user adds an allow rule, in their own terminal (bb agents access <slug> add allow …)`
        : rejectEntry(e);
    if (why) rejected.push(why);
    else ok.push(e);
  }
  // AGT-604: only the copy that owns the folder changes rights. No await from here to writeBook.
  rt.store.assertWriter();
  const res = ok.length ? mergeAccess(file, ok) : { status: "unchanged" as const, entries: [] };
  if (res.status === "invalid")
    throw new Error(
      `The access file ${file} is not valid JSON (${res.why ?? "unreadable"}); it was left as is. Fix or delete it, then try again.`,
    );
  if (res.status === "unreadable")
    throw new Error(
      `The access file ${file} cannot be read (${res.why ?? "error"}); it was left as is. Fix its permissions or what is at that path, then try again.`,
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
  if (added.some((e) => e.kind === "allow")) parts.push(ALLOW_WARNING);
  if (added.length) parts.push("It applies from the next run.");
  return { added, already, rejected, line: parts.join(" ") };
}

/** Both callers prove the user's approval before expanding a CLI's access. */
export async function grantRecipeAccess(
  rt: Runtime,
  slug: string,
  cli: string,
  reason: string,
  quote: string | null | undefined,
): Promise<GrantOutcome> {
  const recipe = cliRecipe(cli);
  if (
    quote !== undefined &&
    !quote
      ?.toLowerCase()
      .split(/[^\p{L}\p{N}_-]+/u)
      .includes(recipe.tool)
  )
    throw new Error("The user's proven words must name this CLI.");
  return grantAccess(
    rt,
    slug,
    { ...recipe, reason, ...(quote ? { userQuote: quote } : {}) },
    "recipe",
  );
}

/** The user's remove (CLI). */
export function revokeAccess(rt: Runtime, slug: string, input: Omit<GrantInput, "reason">) {
  const file = accessFileOf(rt, slug);
  if (!file) throw new Error("This agent has no access file yet.");
  rt.store.assertWriter();
  const res = removeAccess(file, entriesOf(input));
  if (res.status === "invalid" || res.status === "unreadable")
    throw new Error(
      `The access file ${file} is ${res.status === "invalid" ? "not valid JSON" : `unreadable (${res.why ?? "error"})`}; it was left as is.`,
    );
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

/**
 * AGT-331 v3.1 (D-030): tool-access recipes kept empty here (CLI tool recipes
 * live in lib/cliRecipes.ts; access gating tests import ACCESS_RECIPES).
 */
export const ACCESS_RECIPES: Record<
  string,
  { hosts?: string[]; dirs?: string[]; machLookup?: string[] }
> = {};

/** AGT-479: the plugin's proof of the user's consent (UserApproval in lib/cliMore.ts). */
type ConsentProof = { path: string; user: { text: string } | null };

export const GRANT_REFUSED =
  "Only the user's own message can add access. If they already agreed in your chat in the last 24 h, pass userWords (20+ characters of that message word for word, or their whole short reply); if not, ask them once (yes/no).";

const QUOTE_MAX = 300;

/**
 * Who may grant from a desk turn: the user's own untainted turn, a super delegate's
 * request, or the user's words quoted by the plugin; a turn that read a worker result,
 * memory or a peek does not count. The quote is the plugin's, never the model's. A wake
 * may add only entries from the recipe of a tool the user already named.
 */
export function grantOrigin(
  rt: Runtime,
  slug: string,
  input: Omit<GrantInput, "reason" | "userQuote">,
  proof?: ConsentProof | null,
): { source: "user-named" | "recipe"; quote: string | null } | { refuse: string } {
  // AGT-479 (D-094): the user's words, found and quoted by the plugin, count in any turn.
  if (proof?.path === "words" && proof.user)
    return { source: "user-named", quote: proof.user.text.slice(0, QUOTE_MAX) };
  if (isTainted(rt, slug) || readOthersInTurn(rt, slug)) return { refuse: GRANT_REFUSED };
  const entry = turnEntry(rt, slug);
  const text = (entry?.text ?? "").slice(0, QUOTE_MAX);
  if (userCommandTurn(rt, slug)) return { source: "user-named", quote: text || null };
  if (superDelegateOfTurn(rt, slug) !== null) return { source: "user-named", quote: text || null };
  if (userQuotedForNote(rt, slug))
    return {
      source: "user-named",
      quote: userSourceOfTurn(rt, slug)?.text.slice(0, QUOTE_MAX) ?? null,
    };
  // The one wake exception: every entry is in the recipe of a tool the user named.
  if (turnOrigin(rt, slug) === "wake" && input.tool && !input.allow?.length) {
    const recipe = ACCESS_RECIPES[input.tool];
    const { book } = bookOf(rt, slug);
    const named = book.grants.some((g) => g.source === "user-named" && g.tool === input.tool);
    const wanted = entriesOf(input);
    const inRecipe = (e: AccessEntry) => {
      const list =
        e.kind === "host"
          ? recipe?.hosts
          : e.kind === "dir"
            ? recipe?.dirs
            : e.kind === "mach"
              ? recipe?.machLookup
              : undefined;
      return (list ?? [])
        .map((v) => normaliseEntry({ kind: e.kind, value: v }).value)
        .includes(e.value);
    };
    if (recipe && named && wanted.length && wanted.every(inRecipe))
      return { source: "recipe", quote: null };
  }
  return { refuse: GRANT_REFUSED };
}

/** agents_access_add: the origin gate, then the add-only grant. Call inside the agent's queue. */
export async function deskGrantAccess(
  rt: Runtime,
  slug: string,
  input: Omit<GrantInput, "userQuote" | "allow"> & { cli?: string | undefined },
  proof?: ConsentProof | null,
): Promise<string> {
  if (input.cli !== undefined) {
    if (input.hosts?.length || input.dirs?.length || input.machLookup?.length || input.tool)
      return "Specify a CLI recipe on its own.";
    if (!proof?.user?.text) return GRANT_REFUSED;
    try {
      return (await grantRecipeAccess(rt, slug, input.cli, input.reason, proof.user.text)).line;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  const who = grantOrigin(rt, slug, input, proof);
  if ("refuse" in who) return who.refuse;
  const r = await grantAccess(
    rt,
    slug,
    { ...input, ...(who.quote ? { userQuote: who.quote } : {}) },
    who.source,
  );
  return r.line;
}
