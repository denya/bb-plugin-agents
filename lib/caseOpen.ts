// AGT-572 (D-138): the ways out for updates that wait in a case without a thread. The case
// gets its one permanent thread, or the updates leave the queue with a reason and can
// come back. Nothing here runs by itself: the case's agent, or the user's terminal, asks.
import { randomUUID } from "node:crypto";
import {
  bindPlaceOf,
  briefSections,
  choose,
  emptyCase,
  type Found,
  locate,
  nameClient,
  namesClient,
  normHandle,
  ownedCase,
  readCase,
  refuseBusy,
  threadOf,
} from "./caseBinding.ts";
import {
  type CaseState,
  dropDependents,
  ended,
  eventOf,
  type Fact,
  factId,
  findCase,
  type Journal,
  keyFor,
  knownUpdate,
  NO_BINDING,
  owed,
  RELEASE,
  type ReleaseReason,
  STOP,
  transaction,
  untouched,
} from "./caseJournal.ts";
import { quietThread } from "./notifyLevel.ts";
import { workerModelOf } from "./ops.ts";
import { spawnModeFor } from "./permission.ts";
import { httpStatus, type Runtime } from "./runtime.ts";

/** A created thread with no answer from BB shows up in a search well within this time. */
const UNSEEN_MS = 120_000;
const MAX_TITLE = 200;

/**
 * BB starts no thread without a message, so the plugin writes the first one itself. It holds
 * nothing of the client's: the updates come by the queue, one at a time, each exactly once.
 */
const firstLine = (ru: boolean) =>
  ru
    ? "Это постоянный тред одного дела. Обновления по делу плагин Agents будет присылать сюда сам, каждое с пометкой «[Case update». Сейчас делать ничего не нужно: не открывай файлы и чаты, ответь одной строкой, что тред готов."
    : "This is the permanent thread of one case. The Agents plugin sends the case's updates here by itself, each marked «[Case update». Nothing is to be done now: open no files or chats, answer in one line that the thread is ready.";

/** Every thread of the case's section that names the client. */
async function clientThreads(rt: Runtime, c: CaseState) {
  const ids: string[] = [];
  for (let offset = 0; ; offset += 200) {
    const page = await rt.sdk.threads.list({
      sectionId: c.section,
      archived: false,
      limit: 200,
      offset,
    });
    ids.push(...page.filter((t) => namesClient(t.title, c.handles ?? [])).map((t) => t.id));
    if (page.length < 200) return ids;
  }
}

export type Opened = {
  key: string;
  thread: string;
  /** False: the case already had this thread, or a free one of the client was bound. */
  opened: boolean;
  /** False: its environment is still starting; the updates go out by themselves. */
  ready: boolean;
  pending: number;
};

/** `bb agents routine case-open`: the one permanent thread of a case whose updates wait. */
export async function openCase(
  rt: Runtime,
  slug: string,
  a: { caseKey: string; username?: string | undefined; title: string },
): Promise<Opened> {
  const root = rt.store.root;
  const { key, c, from } = readCase(rt, slug, a.caseKey);
  if (!c.pending.length) throw new Error("Nothing waits in this case.");
  await nameClient(rt, c, a.username);
  const title = a.title.trim();
  const handles = a.username ? [normHandle(a.username)] : (c.handles ?? []);
  if (!title || title.length > MAX_TITLE || !namesClient(title, handles))
    throw new Error(`The title must name the client's @username, at most ${MAX_TITLE} characters.`);
  const routines = rt.store.get(slug)?.routines.routines ?? [];
  if (
    [from, ...c.pending].some(
      (f) => f.probe && routines.find((r) => r.id === f.routine)?.threadSendTargets !== undefined,
    )
  )
    throw new Error(`Not opened: a new thread would not do, ${STOP.target.en}.`);
  if (!(await briefSections(rt, from)).has(c.section))
    throw new Error("Not opened: the case's section is not one the routine names.");

  const change = <T>(fn: (live: CaseState, j: Journal) => T) =>
    transaction(root, (j) => {
      const live = j.cases[key]!;
      refuseBusy(live);
      live.handles = c.handles ?? [];
      if (!key.startsWith(a.caseKey)) live.caseKey ??= a.caseKey;
      return fn(live, j);
    });
  const bind = (found: Found, opened: boolean): Opened =>
    change((live, j) => {
      if (!bindPlaceOf(j, key, live, found.place)) throw new Error(`Not bound: ${STOP.taken.en}.`);
      live.candidates = [...new Set([found.t.id, ...(live.candidates ?? [])])];
      return { key, thread: found.t.id, opened, ready: found.ready, pending: live.pending.length };
    });
  /** Opened, but not to be read as a place yet: the sweep binds it. */
  const later = (thread: string, opened: boolean): Opened =>
    change((live) => {
      delete live.checked;
      live.hold ??= NO_BINDING;
      return { key, thread, opened, ready: false, pending: live.pending.length };
    });

  if (c.root) {
    const at = await locate(rt, c, from);
    if ("place" in at) return bind(at, false);
    if ("wait" in at) throw new Error(`Not opened: ${at.wait} Try again later.`);
  }
  // A creation whose outcome was never seen: its ticket finds the thread, or proves there is none.
  if (c.opened && !c.opened.thread) {
    const { ticket, at } = c.opened;
    const found = await rt.findOwnThreadByTicket(ticket);
    if (found === undefined)
      throw new Error("The thread opened before could not be looked up. Repeat the command.");
    if (!found && Date.now() - at <= UNSEEN_MS)
      throw new Error(
        "The creation of the case's thread is not confirmed yet. Repeat the command in two minutes.",
      );
    change((live) => {
      if (found) live.opened = { ticket, at, thread: found };
      else delete live.opened;
    });
    if (found) c.opened = { ticket, at, thread: found };
    else delete c.opened;
  }
  const own = c.opened?.thread;
  const ids = [...(await clientThreads(rt, c)), ...(c.root ? [c.root] : []), ...(own ? [own] : [])];
  const { fit, reasons } = await choose(rt, key, from, c, ids);
  if (fit.length > 1)
    throw new Error(
      `Not opened: several threads fit (${fit.map((x) => x.t.id).join(", ")}). Choose one with routine case-bind.`,
    );
  if (fit[0]) return bind(fit[0], false);
  if (own && reasons.some((r) => r.thread === own && r.code === "settings"))
    return later(own, false);

  await rt.ensureContext();
  const model = workerModelOf(rt, rt.store.require(slug).agent);
  const mode = await spawnModeFor(rt, model.providerId, model.model, "auto");
  if ("error" in mode) throw new Error(`Not opened: ${mode.error}`);
  const ticket = randomUUID();
  change((live) => {
    live.opened = { ticket, at: Date.now() };
  });
  let thread: string;
  try {
    const created = await rt.sdk.threads.spawn({
      projectId: c.project,
      // The project's own folder, where the case's files are.
      environment: {
        type: "host",
        hostId: c.host || (rt.primaryHostId as string),
        workspace: { type: "unmanaged", path: null },
      },
      sectionId: c.section,
      visibility: "visible",
      title,
      providerId: model.providerId,
      model: model.model,
      ...(model.reasoningLevel ? { reasoningLevel: model.reasoningLevel } : {}),
      permissionMode: mode.permissionMode,
      ...(mode.sessionOptions ? { sessionOptions: mode.sessionOptions } : {}),
      pluginMetadata: { role: "case-root", caseKey: key, agent: slug, ticket },
      input: [{ type: "text", text: firstLine(rt.chatLanguage(slug) === "Russian"), mentions: [] }],
    });
    thread = created.id;
  } catch (err) {
    const status = httpStatus(err);
    // Only a plain refusal proves that there is no thread; otherwise the ticket stays.
    if (status !== null && status >= 400 && status < 500 && status !== 408) {
      change((live) => {
        if (live.opened?.ticket === ticket) delete live.opened;
      });
      throw err;
    }
    throw new Error("The creation of the case's thread is not confirmed. Repeat the command.");
  }
  void quietThread(rt, thread, "case-root");
  change((live) => {
    live.opened = { ticket, at: Date.now(), thread };
    live.candidates = [...new Set([thread, ...(live.candidates ?? [])])];
    c.opened = live.opened;
  });
  const now = (await threadOf(rt, thread).catch(() => null))
    ? await choose(rt, key, from, c, [thread]).catch(() => null)
    : null;
  return now?.fit[0] ? bind(now.fit[0], true) : later(thread, true);
}

/** The updates a command names by id, or by the start of one; all of them when it names none. */
function pick<T>(all: T[], idOf: (x: T) => string, ids: readonly string[]): T[] {
  if (!ids.length) return all;
  return ids.map((id) => {
    const hits = id.length >= 8 ? all.filter((x) => idOf(x).startsWith(id)) : [];
    if (hits.length !== 1) throw new Error(`No such update here: ${id}.`);
    return hits[0]!;
  });
}
const short = (f: Fact) => {
  const text = (f.original ?? f.text).trim();
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
};

/** `bb agents routine case-release`: waiting updates leave the queue with a reason, kept whole. */
export async function releaseCase(
  rt: Runtime,
  slug: string,
  a: { caseKey: string; reason: ReleaseReason; updates?: readonly string[] | undefined },
) {
  const at = Date.now();
  const out = transaction(rt.store.root, (j) => {
    const { key, c } = ownedCase(rt, j, slug, a.caseKey);
    refuseBusy(c);
    const facts = new Set(pick(c.pending, (f) => f.id, a.updates ?? []));
    if (!facts.size) throw new Error("Nothing waits in this case.");
    const open = [...facts].flatMap((f) => (f.steps ?? []).filter((id) => owed(j, id)));
    if (open.some((id) => j.steps?.[id] && !untouched(j.steps[id])))
      throw new Error("A step of this update has begun. Let it end first.");
    for (const id of open) {
      const s = j.steps?.[id];
      if (s) s.dropped = { reason: `Its update was released: ${a.reason}.`, at, by: "release" };
    }
    dropDependents(j, at);
    c.pending = c.pending.filter((f) => !facts.has(f));
    c.released = [
      ...(c.released ?? []),
      ...[...facts].map((f) => {
        f.text = f.original ?? f.text;
        delete f.original;
        return { fact: f, reason: a.reason, at };
      }),
    ];
    c.due = 0;
    return { key, released: [...facts].map((f) => f.id), texts: [...facts].map(short) };
  });
  const ru = rt.chatLanguage(slug) === "Russian";
  const n = out.released.length;
  await rt.append(slug, {
    kind: "notice",
    level: "info",
    text: ru
      ? `Обновления по делу сняты с очереди, не доставлены (${n}): ${RELEASE[a.reason].ru}. Их можно вернуть.`
      : `Case updates taken out of the queue, not delivered (${n}): ${RELEASE[a.reason].en}. They can be put back.`,
    details: out.texts.join("\n\n"),
    eventKey: `case-release:${out.key}:${at}`,
  });
  return { key: out.key, released: out.released };
}

/**
 * `bb agents routine case-restore`: released updates wait again, before the newer ones. `to`:
 * in another case of this agent, when the lead became a case with a key of its own.
 */
export async function restoreCase(
  rt: Runtime,
  slug: string,
  a: { caseKey: string; updates?: readonly string[] | undefined; to?: string | undefined },
) {
  return transaction(rt.store.root, (j) => {
    const { key, c } = ownedCase(rt, j, slug, a.caseKey);
    const list = pick(
      (c.released ?? []).filter((r) => !r.movedTo),
      (r) => r.fact.id,
      a.updates ?? [],
    );
    if (!list.length) throw new Error("This case has no released updates.");
    let target = { key, c };
    if (a.to !== undefined) {
      if (!/^[\w.:-]{8,128}$/.test(a.to)) throw new Error("Use the key of the case.");
      if (findCase(j, a.to)) target = ownedCase(rt, j, slug, a.to);
      else {
        const fresh = emptyCase(a.to, c.section, c.sectionName);
        fresh.project = c.project;
        if (c.from) fresh.from = c.from;
        if (c.handles) fresh.handles = c.handles;
        target = { key: keyFor(c.project, a.to), c: fresh };
        j.cases[target.key] = fresh;
      }
    }
    refuseBusy(target.c);
    const back: Fact[] = [];
    const moved = target.key !== key;
    for (const r of list) {
      const fact = moved ? structuredClone(r.fact) : r.fact;
      const event = eventOf(j, fact);
      if (moved && event) {
        const e = { source: fact.source, event, version: fact.version };
        // The other case has the event already: here it only leaves the list.
        if (knownUpdate(j, target.key, target.c, e)) {
          r.movedTo = target.key;
          continue;
        }
        const path = keyFor(slug, a.to!, keyFor(e.source, e.event, e.version));
        if (j.paths?.[path] === "local")
          throw new Error("A run has already settled this event for that case itself.");
        j.paths ??= {};
        j.paths[path] = "thread";
        fact.id = factId(target.key, e);
        fact.event = event;
        for (const id of fact.steps ?? []) {
          const s = j.steps?.[id];
          if (s) Object.assign(s, { path, caseId: keyFor(slug, a.to!) });
        }
      }
      for (const id of fact.steps ?? []) {
        const s = j.steps?.[id];
        if (s?.dropped?.by === "release" && !s.validators?.some((v) => lost(j, v)))
          delete s.dropped;
      }
      // It names no event: its id, made from this case's key, is how the event is known again.
      if (moved && !event)
        target.c.aka = [...new Set([...(target.c.aka ?? []), key, ...(c.aka ?? [])])];
      if (fact.begun) fact.begun = "elsewhere";
      back.push(fact);
      if (moved) r.movedTo = target.key;
    }
    if (!moved) {
      c.released = c.released!.filter((r) => !list.includes(r));
      if (!c.released.length) delete c.released;
    }
    target.c.pending.unshift(...back);
    target.c.due = 0;
    // A new record has no thread yet: it waits for case-open or case-bind like any other.
    if (!target.c.root) target.c.hold ??= NO_BINDING;
    return { key: target.key, restored: back.length, pending: target.c.pending.length };
  });
}
/** A check that will not come back: released ones do, together with what waits for them. */
const lost = (j: Journal, id: string) => ended(j, id) && j.steps?.[id]?.dropped?.by !== "release";
