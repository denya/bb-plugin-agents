// AGT-563 (D-130): which thread takes a case's updates. What matters is what a
// thread is now, not who created it. One check serves the handover, the send,
// the dispatch hook and the bind command; it answers with the thread or a reason.
import { existsSync } from "node:fs";
import {
  AMBIGUOUS,
  type CaseState,
  type CaseWork,
  caseFile,
  eventOf,
  type Fact,
  findCase,
  type Journal,
  joinCase,
  keyFor,
  mergeTwins,
  NO_BINDING,
  STOP,
  type StopCode,
  transaction,
  unbound,
} from "./caseJournal.ts";
import { outsideThreadCircle } from "./circles.ts";
import { httpStatus, type Runtime } from "./runtime.ts";
import type { Task } from "./types.ts";

type Thread = Awaited<ReturnType<Runtime["sdk"]["threads"]["get"]>>;
type Options = NonNullable<
  Awaited<ReturnType<Runtime["sdk"]["threads"]["defaultExecutionOptions"]>>
>;
export type Place = Pick<
  CaseState,
  "root" | "project" | "section" | "sectionName" | "env" | "host" | "mode" | "anchorTitle" | "work"
>;
export type Found = { place: Place; t: Thread; opts: Options; ready: boolean };
export type From = Pick<Fact, "slug" | "routine" | "probe">;
export type Outcome =
  | { kind: "bound"; found: Found }
  | { kind: "wait"; reason: string }
  | { kind: "several" }
  | { kind: "stop"; code: StopCode; reasons: { thread: string; code: StopCode }[] };

/** Work that may hold a case's thread: its current thread, not a run, not ended for good. */
function workFit(
  rt: Runtime,
  slug: string,
  task: Task | undefined,
  id: string | null,
): StopCode | null {
  if (!task || rt.store.get(slug)?.agent.archivedAt) return "closed";
  if (task.threadId !== id) return "attempt";
  if (task.routine) return "routine";
  return task.state === "stopped" || task.state === "closed" ? "closed" : null;
}

/** What the thread is now: an ordinary root, or the current thread of Agents' work. */
export function threadKind(
  rt: Runtime,
  t: Pick<Thread, "id" | "deletedAt" | "archivedAt" | "parentThreadId" | "originPluginId">,
  /** AGT-572: the thread the plugin opened for the case that asks. Nobody else's case may use it. */
  opened?: string,
): { work?: CaseWork } | { stop: StopCode } {
  if (t.deletedAt) return { stop: "deleted" };
  if (t.archivedAt) return { stop: "archived" };
  const role = rt.roles.get(t.id);
  if (role?.role === "front-desk") return { stop: "desk" };
  if (role?.ref) {
    const stop = workFit(rt, role.slug, rt.store.task(role.slug, role.ref) ?? undefined, t.id);
    return stop ? { stop } : { work: { slug: role.slug, ref: role.ref } };
  }
  if (role) return { stop: "orphan" };
  for (const slug of rt.store.slugs())
    for (const task of rt.store.get(slug)?.tasks.tasks ?? [])
      if (
        task.matter?.prev?.includes(t.id) ||
        (task.threadId !== t.id && task.attempts?.some((a) => a.threadId === t.id))
      )
        return { stop: "attempt" };
  if (t.originPluginId && t.originPluginId !== "session-history" && t.id !== opened)
    return { stop: "orphan" };
  return t.parentThreadId ? { stop: "child" } : {};
}

export const normHandle = (h: string) => h.trim().replace(/^@+/, "").toLowerCase();
/** `@username` as a whole word in the title, as the handover's own search reads it. */
export function namesClient(title: string | null | undefined, handles: readonly string[]) {
  const text = (title ?? "").toLowerCase();
  return handles.some((h) => {
    const at = `@${normHandle(h)}`;
    if (at.length < 2) return false;
    for (let i = text.indexOf(at); i >= 0; i = text.indexOf(at, i + 1))
      if (!/[\p{L}\p{N}_]/u.test(text.slice(i + at.length).slice(0, 1))) return true;
    return false;
  });
}

function routineOf(rt: Runtime, f: From) {
  return rt.store.get(f.slug)?.routines.routines.find((r) => r.id === f.routine);
}
/**
 * Whose case it is. An earlier version kept no owner once the queue was empty: then it is the
 * agent whose routines name the case's section, if only one agent's do (a handover needs that).
 */
function ownerOf(rt: Runtime, c: CaseState): From | null {
  const known = c.from ?? c.pending[0];
  if (known || !c.sectionName) return known ?? null;
  const named = rt.store.slugs().flatMap((slug) =>
    (rt.store.get(slug)?.routines.routines ?? [])
      .filter((r) => r.action.brief.includes(`«${c.sectionName}»`))
      // `probe`: the stricter check, the routine's approved destinations count.
      .map((r) => ({ slug, routine: r.id, probe: true })),
  );
  return named.every((x) => x.slug === named[0]!.slug) ? (named[0] ?? null) : null;
}
/** The sections this routine's brief names, with their current names. */
export async function briefSections(rt: Runtime, f: From) {
  const brief = routineOf(rt, f)?.action.brief ?? "";
  return new Map(
    (await rt.sdk.threadSections.list())
      .filter((s) => s.name && brief.includes(`«${s.name}»`))
      .map((s) => [s.id, s.name]),
  );
}

/** Every condition a thread must meet to take this case's updates. */
function misfit(
  rt: Runtime,
  f: From,
  t: Thread,
  want: {
    sections: ReadonlyMap<string, string>;
    project?: string;
    handles?: readonly string[];
    title?: string;
    opened?: string | undefined;
  },
): { stop: StopCode } | { work?: CaseWork } {
  const kind = threadKind(rt, t, want.opened);
  if ("stop" in kind) return kind;
  if (t.visibility !== "visible") return { stop: "hidden" };
  if (want.project && t.projectId !== want.project) return { stop: "project" };
  if (!t.sectionId || !want.sections.has(t.sectionId)) return { stop: "section" };
  if (want.handles?.length) {
    if (!namesClient(t.title, want.handles)) return { stop: "username" };
  } else if (want.title !== undefined && keyFor(t.title ?? "") !== want.title)
    return { stop: "title" };
  if (outsideThreadCircle(rt, f.slug, t.id)) return { stop: "circle" };
  const targets = f.probe ? routineOf(rt, f)?.threadSendTargets : undefined;
  return targets && !targets.includes(t.id) ? { stop: "target" } : kind;
}

export async function threadOf(rt: Runtime, id: string): Promise<Thread | null> {
  try {
    return await rt.sdk.threads.get({ threadId: id });
  } catch (err) {
    if (httpStatus(err) === 404) return null;
    throw err;
  }
}

async function placeOf(
  rt: Runtime,
  t: Thread,
  sections: ReadonlyMap<string, string>,
  work?: CaseWork,
): Promise<Found | null> {
  const env = t.environmentId
    ? await rt.sdk.environments.get({ environmentId: t.environmentId })
    : null;
  const opts = await rt.sdk.threads.defaultExecutionOptions({ threadId: t.id });
  if (!env?.hostId || !opts) return null;
  return {
    t,
    opts,
    ready: env.status === "ready",
    place: {
      root: t.id,
      project: t.projectId,
      section: t.sectionId ?? "",
      sectionName: sections.get(t.sectionId ?? "") ?? "",
      env: t.environmentId ?? "",
      host: env.hostId,
      mode: opts.permissionMode,
      anchorTitle: keyFor(t.title ?? ""),
      ...(work ? { work } : {}),
    },
  };
}

/** The bound thread as it is now: where it stands, why it no longer fits, or what to wait for. */
export async function locate(
  rt: Runtime,
  c: CaseState,
  f: From,
): Promise<Found | { stop: StopCode } | { wait: string }> {
  let id = c.root;
  if (c.work) {
    const task = rt.store.task(c.work.slug, c.work.ref) ?? undefined;
    const stop = workFit(rt, c.work.slug, task, task?.threadId ?? null);
    if (stop) return { stop };
    if (!task?.threadId) return { wait: "The work is getting a new thread." };
    id = task.threadId;
  }
  const sections = await briefSections(rt, f);
  const t = await threadOf(rt, id);
  if (!t) return { stop: "deleted" };
  const fit = misfit(rt, f, t, {
    sections,
    project: c.project,
    handles: c.handles,
    title: c.anchorTitle,
    opened: c.opened?.thread,
  });
  if ("stop" in fit) {
    // The work's replacement thread gets the old one's place when it is attached.
    if (c.work && id !== c.root && ["hidden", "section", "username"].includes(fit.stop))
      return { wait: "The work's new thread is not in the case's place yet." };
    return fit;
  }
  return (await placeOf(rt, t, sections, fit.work)) ?? { stop: "settings" };
}

/** The only ordinary root among the candidates; with none, the only current work thread. */
export async function choose(
  rt: Runtime,
  key: string | null,
  f: From,
  c: CaseState,
  ids: string[],
) {
  const sections = await briefSections(rt, f);
  const roots = transaction(rt.store.root, (j) => j.roots);
  const found: Found[] = [];
  const reasons: { thread: string; code: StopCode }[] = [];
  const own = new Map([...sections].filter(([id]) => id === c.section));
  for (const id of new Set(ids)) {
    const t = await threadOf(rt, id);
    // A successor must name the client: an old record without usernames chooses nothing.
    const fit: { stop: StopCode } | { work?: CaseWork } = !t
      ? { stop: "deleted" }
      : !c.handles?.length
        ? { stop: "username" }
        : misfit(rt, f, t, { sections: own, handles: c.handles, opened: c.opened?.thread });
    if ("stop" in fit || !t) {
      reasons.push({ thread: id, code: "stop" in fit ? fit.stop : "deleted" });
      continue;
    }
    const holder = roots[keyFor(t.projectId, t.id)];
    const place = holder && holder !== key ? null : await placeOf(rt, t, sections, fit.work);
    if (place) found.push(place);
    else reasons.push({ thread: id, code: holder && holder !== key ? "taken" : "settings" });
  }
  const plain = found.filter((x) => !x.place.work);
  return { fit: plain.length ? plain : found, reasons };
}

/** The bound thread while it fits; else the only fitting successor; else why there is none. */
export async function resolvePlace(
  rt: Runtime,
  key: string | null,
  c: CaseState,
  f: From,
): Promise<Outcome> {
  let code: StopCode | null = null;
  if (c.root) {
    const at = await locate(rt, c, f);
    if ("place" in at) return { kind: "bound", found: at };
    if ("wait" in at) return { kind: "wait", reason: at.wait };
    code = at.stop;
  }
  const { fit, reasons } = await choose(
    rt,
    key,
    f,
    c,
    [...(c.candidates ?? []), ...(c.opened?.thread ? [c.opened.thread] : [])].filter(
      (id) => id !== c.root,
    ),
  );
  if (fit.length === 1) return { kind: "bound", found: fit[0]! };
  if (fit.length > 1) return { kind: "several" };
  return { kind: "stop", code: code ?? reasons[0]?.code ?? "settings", reasons };
}

/** Stops a case: no fitting thread. Its updates stay; one notice per new reason. */
function stopCase(c: CaseState, code: StopCode) {
  if (c.stop?.code !== code) {
    c.stops = (c.stops ?? 0) + 1;
    c.stop = { code, n: c.stops };
  }
  c.hold = `No fitting thread: ${STOP[code].en}.`;
}

/** Puts the case on this thread. False when another case holds it. No open send may exist. */
export function bindPlaceOf(j: Journal, key: string, c: CaseState, p: Place): boolean {
  const anchor = keyFor(p.project, p.root);
  if (j.roots[anchor] && j.roots[anchor] !== key) return false;
  const sameWork = !!c.work && c.work.slug === p.work?.slug && c.work.ref === p.work.ref;
  const moved = c.root !== p.root;
  const changed = moved || c.env !== p.env || c.host !== p.host || c.mode !== p.mode;
  if (moved) {
    const old = keyFor(c.project, c.root);
    if (j.roots[old] === key) delete j.roots[old];
  }
  j.roots[anchor] = key;
  const { work, ...rest } = p;
  Object.assign(c, rest);
  if (work) c.work = work;
  else delete c.work;
  if (changed) {
    c.generation++;
    delete c.active;
    c.tried = [];
    c.due = 0;
    c.delay = 0;
  }
  // The new thread never saw what a resume request refers to (same work: its handover has it).
  if (moved && !sameWork)
    for (const f of c.pending) {
      if (f.original) f.text = f.original;
      delete f.original;
      if (f.begun) f.begun = "elsewhere";
    }
  delete c.hold;
  delete c.stop;
  delete c.wait;
  delete c.checked;
  return true;
}

/** Writes what `resolvePlace` found, unless a send is open or the hold is not ours to lift. */
export function applyPlace(j: Journal, key: string, c: CaseState, o: Outcome, now = Date.now()) {
  if (c.flight || (c.hold && !unbound(c))) return;
  c.checked = now;
  if (o.kind === "wait") c.wait = o.reason;
  else if (o.kind === "stop") stopCase(c, o.code);
  else if (o.kind === "several" || !bindPlaceOf(j, key, c, o.found.place)) {
    c.hold = AMBIGUOUS;
    delete c.stop;
  }
}

export const emptyCase = (caseKey: string, section: string, sectionName: string): CaseState => ({
  project: "",
  root: "",
  section,
  sectionName,
  anchorTitle: keyFor(""),
  env: "",
  host: "",
  mode: "accept-edits",
  generation: 0,
  pending: [],
  done: [],
  tried: [],
  history: [],
  due: 0,
  delay: 0,
  caseKey,
});

/** The agent's own case by its key, or by the start of its journal key, as `routine cases` shows it. */
export function ownedCase(rt: Runtime, j: Journal, slug: string, caseKey: string) {
  joinCase(j, caseKey, slug);
  const short = Object.keys(j.cases).filter((k) => k.startsWith(caseKey));
  const key =
    findCase(j, caseKey) ?? (caseKey.length >= 8 && short.length === 1 ? short[0]! : null);
  const c = key ? j.cases[key]! : null;
  const from = c && ownerOf(rt, c);
  if (!key || !c || from?.slug !== slug) throw new Error("This agent has no such case.");
  return { key, c, from };
}
/** Nothing changes a case while an update is on its way, or while its outcome is unknown. */
export function refuseBusy(c: CaseState) {
  if (c.flight) throw new Error("An update is being delivered now. Try again after it ends.");
  if (c.hold && !unbound(c)) throw new Error(c.hold);
}
/** The same, read: the updates of one event that wait twice are joined on the way. */
export function readCase(rt: Runtime, slug: string, caseKey: string) {
  return transaction(rt.store.root, (j) => {
    const { key, c, from } = ownedCase(rt, j, slug, caseKey);
    refuseBusy(c);
    mergeTwins(j, key, c);
    return { key, c: structuredClone(c), from };
  });
}
/** Sets the client's @username on the case, or refuses one that is not its client's. */
export async function nameClient(rt: Runtime, c: CaseState, username: string | undefined) {
  const name = username ? normHandle(username) : "";
  if (c.handles?.length) {
    if (name && !c.handles.some((h) => normHandle(h) === name))
      throw new Error("This @username is not the case's client.");
  } else {
    if (!name) throw new Error("Name the client: --username.");
    // An old record knows its client only by the thread it was bound to.
    const old = c.root ? await threadOf(rt, c.root) : null;
    if (old && !namesClient(old.title, [name]))
      throw new Error("The case's earlier thread names another client.");
    c.handles = [name];
  }
}

/** `bb agents routine case-bind`: the agent names the thread; every check stays the same. */
export async function bindCase(
  rt: Runtime,
  slug: string,
  a: { caseKey: string; thread: string; username?: string | undefined },
) {
  const root = rt.store.root;
  const { key, c, from } = readCase(rt, slug, a.caseKey);
  await nameClient(rt, c, a.username);
  c.candidates = [a.thread];
  const sections = await briefSections(rt, from);
  const t = await threadOf(rt, a.thread);
  if (t?.sectionId && sections.has(t.sectionId)) c.section = t.sectionId;
  const { fit, reasons } = await choose(rt, key, from, c, [a.thread]);
  const found = fit[0];
  if (!found) throw new Error(`Not bound: ${STOP[reasons[0]?.code ?? "settings"].en}.`);
  return transaction(root, (j) => {
    const live = j.cases[key]!;
    refuseBusy(live);
    if (!bindPlaceOf(j, key, live, found.place)) throw new Error(`Not bound: ${STOP.taken.en}.`);
    live.handles = c.handles;
    live.candidates = [...new Set([a.thread, ...(live.candidates ?? [])])];
    if (!key.startsWith(a.caseKey)) live.caseKey ??= a.caseKey;
    return { key, thread: a.thread, pending: live.pending.length };
  });
}

const cut = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
};
/** The cases of an agent, also with nothing waiting: their thread, how many updates wait, and why. */
export function caseRows(rt: Runtime, slug: string) {
  return transaction(rt.store.root, (j) => {
    const own = Object.entries(j.cases).filter(([, c]) => ownerOf(rt, c)?.slug === slug);
    const eventKey = (f: Fact) => {
      const event = eventOf(j, f);
      return event ? keyFor(f.source, event, f.version) : null;
    };
    const held = new Map<string, Set<string>>();
    for (const [key, c] of own)
      for (const f of c.pending) {
        const e = eventKey(f);
        if (e) held.set(e, (held.get(e) ?? new Set()).add(key));
      }
    const shown = (f: Fact) => ({
      id: f.id,
      event: eventOf(j, f) ?? null,
      version: f.version,
      at: f.at ? new Date(f.at).toISOString() : null,
      text: cut(f.original ?? f.text, 200),
    });
    return own.map(([key, c]) => {
      const updates = c.pending.map((f) => ({
        ...shown(f),
        // One message in two cases is not joined: a chat may be about both, or a key is wrong.
        alsoIn: [...(held.get(eventKey(f) ?? "") ?? [])].filter((k) => k !== key),
      }));
      return {
        key,
        caseKey: c.caseKey ?? null,
        thread: c.root || null,
        work: c.work?.ref ?? null,
        pending: c.pending.length,
        done: c.done.length,
        sending: !!c.flight,
        /** Waits for a thread: somebody has to bind one, open one or take the updates out. */
        unbound: c.pending.length > 0 && !c.flight && unbound(c),
        gone: c.stop?.code === "archived" || c.stop?.code === "deleted",
        reason:
          c.hold === AMBIGUOUS && c.candidates?.length
            ? "Several threads fit. Choose one with routine case-bind."
            : c.hold === NO_BINDING || (c.hold === AMBIGUOUS && !c.root)
              ? "No thread is bound yet."
              : (c.hold ?? (c.pending.length ? (c.wait ?? null) : null)),
        updates,
        released: (c.released ?? []).map((r) => ({
          ...shown(r.fact),
          reason: r.reason,
          releasedAt: new Date(r.at).toISOString(),
          movedTo: r.movedTo ?? null,
        })),
      };
    });
  });
}
export const rowKey = (r: { caseKey: string | null; key: string }) =>
  r.caseKey ?? r.key.slice(0, 12);
/** AGT-572 (D1): the cases whose updates wait for a decision, for a run's brief. */
export function waitingBrief(rt: Runtime, slug: string, max = 20): string[] {
  if (!existsSync(caseFile(rt.store.root))) return [];
  const rows = caseRows(rt, slug).filter((r) => r.unbound);
  if (!rows.length) return [];
  const list = rows
    .slice(0, max)
    .map((r) => `- ${rowKey(r)}: ${r.pending} waiting. ${r.reason ?? "No thread is bound yet."}`);
  if (rows.length > max) list.push(`- and ${rows.length - max} more: \`bb agents routine cases\`.`);
  return [
    `Case updates that wait for a thread:\n${list.join("\n")}`,
    `Decide on each of them in this run (\`bb agents routine cases ${slug} --json\` shows the updates). A fitting thread exists: \`bb agents routine case-bind\`. The case is active, its client and procedure are known and it has no thread: \`bb agents routine case-open ${slug} <case> --username <@client> --title "<title with @client>"\`; one client and one procedure have one thread. There is no case, or everything in the updates is done: \`bb agents routine case-release ${slug} <case> --reason no-case|handled|duplicate\`; \`case-restore\` brings them back once there is a case. The thread is archived or deleted: do not open another one, the case may have been closed on purpose; name it in one line of the report. Not clear: one line in the report. None of this fails the run.`,
  ];
}
