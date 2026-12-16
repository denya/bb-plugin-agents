// AGT-506 (SPEC v2, D-101): the life of a question card.
//
// One question, one key (choiceKey): a worker's question `q:<questionId>` (its
// card in the owner's chat and every held copy at another agent), a desk's own
// question `c:<choice id>`. Every close goes through closeEverywhere, so one
// answer closes every copy and every mark that follows it (waitingOnUser reads
// the entries' choice views).
//
// Ways a card closes besides a tap (lib/choices.ts):
// - the user's typed reply to a desk card in the asking desk's own chat (closeOnReply);
// - the work no longer waits on the question id (settleChoiceOfEntry, sweep);
// - a turn that read the user's answer closes a card it was shown (agents_choice_close);
// - ✕ «Don't answer» (dismissChoice): the work is told, in a fixed plugin note
//   that is never consent, to go on without the answer and not ask again.
// «Later» (laterChoice) hides a card until laterUntil; the sweep brings it back
// with one push. No close ever answers or approves anything: only a tap's
// `chosen` state is consent (consentedItems, tapOf).
//
// Locking (lib/exchange.ts rule): nothing inside store.run(x) calls store.run(y);
// a close of another agent's copy from inside a queue is deferred (closeLater).

import { z } from "zod";
import { choiceOf, normAction, selectMember, showView, waitsOnQuestion } from "./choices.ts";
import { turnEntry } from "./exchange.ts";
import { chatLabels } from "./language.ts";
import type { Runtime } from "./runtime.ts";
import { answerWorkQuestion } from "./tasks.ts";
import type { Choice, ChoiceClosedBy, PublicEntry, Task, UserEntry } from "./types.ts";

/** As CHOICE_ID_RE in choices.ts (not imported: the two modules import each other). */
const CHOICE_ID_RE = /^c_[0-9a-z]{10}$/;
/** A ✕ keeps the same question from being asked again this long. */
export const DISMISS_GUARD_MS = 24 * 3_600_000;
/** «Later» hides a card this long (night moves it to 09:00). */
export const LATER_MS = 3 * 3_600_000;
/** The night, on the plugin's local clock: «Later» never ends inside it. */
const NIGHT_FROM = 23;
const MORNING = 9;
/** Lines of open cards in a turn's input. */
const OPEN_LINES_MAX = 10;

/** What the waiting work reads after a ✕. Fixed text: it is never the user's words or a consent. */
export const DISMISS_NOTE =
  "The user closed this question without answering. This is not a yes and not a no; it approves nothing. Do not ask it again. Go on without it: skip the step that needs it or take the choice that needs no permission; if nothing can go on, end with STATUS: blocked and say what is missing.";

/** The question a card shows. Old records without `key` derive it. */
export function choiceKey(c: Pick<Choice, "id" | "from" | "key">): string {
  if (c.key) return c.key;
  if (c.from.kind === "task") return `q:${c.from.questionId}`;
  if (c.from.kind === "held") return `q:${c.from.held}`;
  return `c:${c.id}`;
}

/**
 * The user's message that began the chain of a turn: the user's own message, or the
 * one an agent's request was made from (`userSource`, read raw: listing only,
 * never proof). A read.
 */
export function rootOfEntry(
  rt: Runtime,
  slug: string,
  e: UserEntry | null | undefined,
): Choice["root"] | undefined {
  if (!e) return undefined;
  if (e.sender.kind === "user") {
    // A reply to a card, or a tap on it, goes on with the request that card came from.
    const quoted = e.replyEntry ? rt.store.entry(slug, e.replyEntry) : undefined;
    const id =
      e.choice ??
      (quoted?.kind === "agent" || quoted?.kind === "task" ? quoted.choice?.id : undefined);
    const card = id ? choiceOf(rt, slug, id) : undefined;
    return card?.root ?? { agent: slug, entryId: e.id };
  }
  if (e.sender.kind === "agent") {
    const id = e.sender.userSource?.entryId;
    const head = e.sender.exchange.chain[0];
    if (id && head) return { agent: head, entryId: id };
  }
  return undefined;
}

export const rootOfTurn = (rt: Runtime, slug: string): Choice["root"] | undefined =>
  rt.store.get(slug) ? rootOfEntry(rt, slug, turnEntry(rt, slug)) : undefined;

const sameRoot = (a: Choice["root"], b: Choice["root"]) =>
  !!a && !!b && a.agent === b.agent && a.entryId === b.entryId;

/** Inside `slug`'s queue: an open card stops being open; its entry follows. */
async function closeHere(
  rt: Runtime,
  slug: string,
  c: Choice,
  state: Exclude<Choice["state"], "open" | "chosen">,
  closedBy: ChoiceClosedBy,
): Promise<void> {
  if (c.state !== "open") return;
  c.state = state;
  c.closedBy = closedBy;
  delete c.laterUntil;
  await rt.store.saveExchanges(slug);
  await showView(rt, slug, c);
  rt.signal(slug, "user");
}

/** Outside the queues: every open card with `key` closes, one agent's queue after the other. */
export async function closeEverywhere(
  rt: Runtime,
  key: string,
  state: Exclude<Choice["state"], "open" | "chosen">,
  closedBy: ChoiceClosedBy,
): Promise<number> {
  let n = 0;
  for (const slug of rt.store.slugs()) {
    const has = (rt.store.get(slug)?.exchanges.choices ?? []).some(
      (c) => c.state === "open" && choiceKey(c) === key,
    );
    if (!has) continue;
    n += await rt.store.run(slug, async () => {
      let here = 0;
      for (const c of rt.store.get(slug)?.exchanges.choices ?? []) {
        if (c.state !== "open" || choiceKey(c) !== key) continue;
        await closeHere(rt, slug, c, state, closedBy);
        here += 1;
      }
      return here;
    });
  }
  return n;
}

/** From inside a queue: the other copies close right after it is let go. */
export function closeLater(
  rt: Runtime,
  key: string,
  state: Exclude<Choice["state"], "open" | "chosen">,
  closedBy: ChoiceClosedBy,
): void {
  rt.timers.after(0, () => {
    void closeEverywhere(rt, key, state, closedBy).catch((err) =>
      rt.bb.log.warn(`choice close ${key}: ${err instanceof Error ? err.message : String(err)}`),
    );
  });
}

/** The state the copies of a closed card take. */
function copyState(c: Choice): Exclude<Choice["state"], "open" | "chosen"> {
  if (c.state === "dismissed") return "dismissed";
  if (c.state === "chosen" || c.state === "answered-in-text") return "answered-in-text";
  return "closed";
}

/** After a card left `open` inside `slug`'s queue: its copies follow. */
export function followCopies(rt: Runtime, c: Choice): void {
  if (c.state === "open") return;
  const how: ChoiceClosedBy["how"] = c.state === "dismissed" ? "dismiss" : "same-question";
  closeLater(rt, choiceKey(c), copyState(c), { how, at: new Date().toISOString() });
}

/**
 * The user's typed message that replies to a desk card in this chat (the desk that
 * asked) answers it: the card closes before the desk turn starts. A tap's own
 * message (`isTap`) is not a reply. Inside `slug`'s queue.
 */
export async function closeOnReply(
  rt: Runtime,
  slug: string,
  quoted: PublicEntry | undefined,
  isTap: boolean,
): Promise<void> {
  if (isTap || quoted?.kind !== "agent" || quoted.choice?.state !== "open") return;
  const c = choiceOf(rt, slug, quoted.choice.id);
  if (c?.from.kind !== "desk" || c.entryId !== quoted.id) return;
  await closeHere(rt, slug, c, "answered-in-text", {
    how: "reply",
    by: slug,
    at: new Date().toISOString(),
  });
  followCopies(rt, c);
}

export type ActOutcome =
  | { ok: true; state: Choice["state"]; laterUntil?: string }
  | { ok: false; status: 404 | 409; state?: Choice["state"]; error: string };

/** The work a card's question belongs to, if any. */
function workOf(slug: string, c: Choice): { owner: string; ref: string; qid: string } | null {
  if (c.from.kind === "task") return { owner: slug, ref: c.from.task, qid: c.from.questionId };
  if (c.from.kind === "held") return { owner: c.from.owner, ref: c.from.task, qid: c.from.held };
  return null;
}

/**
 * ✕ «Don't answer»: the card and every copy close as `dismissed`; a waiting
 * worker gets DISMISS_NOTE (not the user's words, never a consent) and goes on.
 * Writes no user message, so no turn reads it as the user's words. Outside the queues.
 */
export async function dismissChoice(rt: Runtime, slug: string, id: string): Promise<ActOutcome> {
  if (!CHOICE_ID_RE.test(id) || !rt.store.get(slug))
    return { ok: false, status: 404, error: "No such card." };
  const at = new Date().toISOString();
  const won = await rt.store.run(slug, async () => {
    const c = choiceOf(rt, slug, id);
    if (!c) return { ok: false as const, status: 404 as const, error: "No such card." };
    if (c.state !== "open")
      return {
        ok: false as const,
        status: 409 as const,
        state: c.state,
        error: "This card is already answered.",
      };
    await closeHere(rt, slug, c, "dismissed", { how: "dismiss", at });
    return { ok: true as const, c: structuredClone(c) };
  });
  if (!won.ok) return won;
  await closeEverywhere(rt, choiceKey(won.c), "dismissed", { how: "dismiss", at });
  const w = workOf(slug, won.c);
  if (w) {
    try {
      for (const m of won.c.members ?? [{ task: w.ref, id: w.qid }])
        await tellDismissed(rt, w.owner, m.task, m.id);
    } catch (err) {
      rt.bb.log.warn(
        `choice dismiss ${slug}/${id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return { ok: true, state: "dismissed" };
}

/** The waiting work hears the fixed note, once per question; its question settles. Outside the queues. */
async function tellDismissed(rt: Runtime, owner: string, ref: string, qid: string): Promise<void> {
  await rt.store.run(owner, async () => {
    const task = rt.store.get(owner)?.tasks.tasks.find((t) => t.ref === ref);
    if (!waitsOnQuestion(task, qid)) return;
    const entryId = task.needsYou?.entryId;
    if (entryId) await rt.settleQuestionEntry(owner, entryId, "dismissed", "you");
    try {
      await answerWorkQuestion(rt, owner, task, DISMISS_NOTE, { fromUser: false });
    } catch (err) {
      // Not told: the entry waits again, and the sweep tells it later (retellDismissed).
      if (entryId) await rt.store.patch(owner, entryId, { settled: null });
      throw err;
    }
  });
  // The holders' records of it are settled: nobody is asked to answer it any more.
  for (const s of rt.store.slugs()) {
    const held = (rt.store.get(s)?.exchanges.questions ?? []).some(
      (h) => h.id === qid && h.state !== "settled" && h.state !== "answered",
    );
    if (!held) continue;
    await rt.store.run(s, async () => {
      const h = (rt.store.get(s)?.exchanges.questions ?? []).find((x) => x.id === qid);
      if (!h || h.state === "settled" || h.state === "answered") return;
      h.state = "settled";
      await rt.store.saveExchanges(s);
      rt.signal(s, "exchanges");
    });
  }
}

/** When «Later» ends: +3 h; inside the night (23:00–09:00 local) it is 09:00. */
export function laterTime(now: number): string {
  const t = new Date(now + LATER_MS);
  const h = t.getHours();
  if (h >= NIGHT_FROM || h < MORNING) {
    if (h >= NIGHT_FROM) t.setDate(t.getDate() + 1);
    t.setHours(MORNING, 0, 0, 0);
  }
  return t.toISOString();
}

/**
 * «Later»: every copy of the card stays open but hidden until laterUntil; a
 * waiting worker's mark is snoozed to the same time. The work is not woken.
 * Outside the queues.
 */
export async function laterChoice(
  rt: Runtime,
  slug: string,
  id: string,
  now = Date.now(),
): Promise<ActOutcome> {
  if (!CHOICE_ID_RE.test(id) || !rt.store.get(slug))
    return { ok: false, status: 404, error: "No such card." };
  const until = laterTime(now);
  const card = await rt.store.run(slug, async () => {
    const c = choiceOf(rt, slug, id);
    return c ? structuredClone(c) : null;
  });
  if (!card) return { ok: false, status: 404, error: "No such card." };
  if (card.state !== "open")
    return { ok: false, status: 409, state: card.state, error: "This card is already answered." };
  const key = choiceKey(card);
  for (const s of rt.store.slugs()) {
    if (!(rt.store.get(s)?.exchanges.choices ?? []).some((c) => choiceKey(c) === key)) continue;
    await rt.store.run(s, async () => {
      let changed = false;
      for (const c of rt.store.get(s)?.exchanges.choices ?? []) {
        if (c.state !== "open" || choiceKey(c) !== key) continue;
        c.laterUntil = until;
        changed = true;
        await showView(rt, s, c);
      }
      if (changed) {
        await rt.store.saveExchanges(s);
        rt.signal(s, "user");
      }
    });
  }
  const w = workOf(slug, card);
  if (w)
    await rt.store.run(w.owner, async () => {
      const task = rt.store.get(w.owner)?.tasks.tasks.find((t) => t.ref === w.ref);
      if (!waitsOnQuestion(task, w.qid) || !task.needsYou) return;
      task.needsYou.snoozedUntil = until;
      await rt.store.saveTasks(w.owner);
      rt.signal(w.owner, "task");
    });
  return { ok: true, state: "open", laterUntil: until };
}

/** A card's question was dismissed or put off by the user: why it may not be asked again now. A read. */
function refusedSame(c: Choice, text: string, now: number): string | null {
  if (normAction(c.question) !== normAction(text)) return null;
  if (
    c.state === "dismissed" &&
    c.closedBy?.at &&
    now - Date.parse(c.closedBy.at) < DISMISS_GUARD_MS
  )
    return `The user closed this question at ${hhmm(c.closedBy.at)} without answering; do not ask it again.`;
  if (c.state === "open" && c.laterUntil && Date.parse(c.laterUntil) > now)
    return `The user put this question off until ${hhmm(c.laterUntil)}: do not ask it before then.`;
  return null;
}

/** agents_choice of a desk: the same text after a ✕ (24 h) or while put off is refused. A read. */
export function deskReaskRefusal(
  rt: Runtime,
  slug: string,
  question: string,
  now = Date.now(),
): string | null {
  for (const c of rt.store.get(slug)?.exchanges.choices ?? []) {
    if (c.from.kind !== "desk") continue;
    const why = refusedSame(c, question, now);
    if (why) return why;
  }
  return null;
}

/** A worker asks again, in the same words, a question the user closed with ✕ within 24 h. A read. */
export function workerAskedDismissed(
  rt: Runtime,
  owner: string,
  ref: string,
  text: string,
  now = Date.now(),
): boolean {
  for (const s of rt.store.slugs())
    for (const c of rt.store.get(s)?.exchanges.choices ?? []) {
      const w = workOf(s, c);
      if (!w || w.owner !== owner || w.ref !== ref || c.state !== "dismissed") continue;
      if (refusedSame(c, text.trim().slice(0, 600), now)) return true;
    }
  return false;
}

/**
 * The same worker question again after a ✕: no card, no push; the work gets
 * DISMISS_NOTE at once (deferred: the caller holds the owner's queue).
 */
export function answerReaskLater(rt: Runtime, owner: string, task: Task): void {
  const qid = task.needsYou?.questionId;
  if (!qid) return;
  rt.timers.after(0, () => {
    void tellDismissed(rt, owner, task.ref, qid).catch((err) =>
      rt.bb.log.warn(
        `choice re-ask ${owner}/${task.ref}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  });
}

const hhmm = (iso: string) => {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const nameOf = (rt: Runtime, s: string) => rt.store.get(s)?.agent.name ?? s;
const short = (t: string) => t.replace(/\s+/g, " ").trim().slice(0, 160);

/** The cards a turn of `slug` is shown and may close: its own open ones, and desk cards of the same request elsewhere. */
function closable(
  rt: Runtime,
  slug: string,
  root: Choice["root"] | undefined,
): Array<{ at: string; c: Choice }> {
  // The turn's own request, and the requests this chat's open cards came from.
  const roots = [
    root,
    ...(rt.store.get(slug)?.exchanges.choices ?? [])
      .filter((c) => c.state === "open" && c.root)
      .map((c) => c.root),
  ];
  const out: Array<{ at: string; c: Choice }> = [];
  for (const s of rt.store.slugs())
    for (const c of rt.store.get(s)?.exchanges.choices ?? []) {
      if (c.state !== "open") continue;
      if (s === slug || (c.from.kind === "desk" && roots.some((r) => sameRoot(c.root, r))))
        out.push({ at: s, c });
    }
  return out.sort((a, b) => Date.parse(b.c.at) - Date.parse(a.c.at)).slice(0, OPEN_LINES_MAX);
}

/** AGT-506 §3.3: the state block of a desk turn: open cards, and its cards others closed. A read. */
export function openCardLines(
  rt: Runtime,
  slug: string,
  root: Choice["root"] | undefined,
  now = Date.now(),
): string[] {
  const open = closable(rt, slug, root);
  const lines = open.map(({ at, c }) => {
    const whose = at === slug ? "yours" : `«${nameOf(rt, at)}»'s, same request of the user`;
    const later =
      c.laterUntil && Date.parse(c.laterUntil) > now
        ? `; put off by the user until ${hhmm(c.laterUntil)}: do not ask before`
        : "";
    return `- ${c.id} «${short(c.question)}» (${whose}, ${hhmm(c.at)}${later})`;
  });
  const told: string[] = [];
  for (const c of rt.store.get(slug)?.exchanges.choices ?? []) {
    if (c.from.kind !== "desk" || !c.closedBy?.at) continue;
    if (now - Date.parse(c.closedBy.at) > DISMISS_GUARD_MS) continue;
    if (c.closedBy.how === "dismiss")
      told.push(
        `- The user closed your card «${short(c.question)}» without answering: approve nothing from it; do not ask it again.`,
      );
    else if (c.closedBy.how === "agent" && c.closedBy.by && c.closedBy.by !== slug)
      told.push(
        `- Your card «${short(c.question)}» was closed by «${nameOf(rt, c.closedBy.by)}»: the user answered in that chat at ${hhmm(c.closedBy.at)}. If you need what they said, ask «${nameOf(rt, c.closedBy.by)}».`,
      );
  }
  if (!lines.length && !told.length) return [];
  return [
    ...(lines.length
      ? [
          "Open question cards:",
          ...lines,
          "If the user's message or the work since has answered one or made it moot, call agents_choice_close for it. Never ask one again while it is open or put off.",
        ]
      : []),
    ...told.slice(-OPEN_LINES_MAX),
  ];
}

export const choiceCloseParams = z.object({
  id: z.string().regex(CHOICE_ID_RE).describe("The card's id (c_…) from «Open question cards»"),
});

/**
 * agents_choice_close: a turn closes a card it was shown because the user
 * answered it in words or it is moot. It delivers nothing and approves
 * nothing. A card of work that still waits on its question is refused: the
 * work needs the answer (agents_question_answer or agents_task_tell, which
 * close the card). Outside the queues.
 */
export async function closeChoiceByAgent(
  rt: Runtime,
  slug: string,
  args: z.output<typeof choiceCloseParams>,
): Promise<{ state: string }> {
  const hit = closable(rt, slug, rootOfTurn(rt, slug)).find((x) => x.c.id === args.id);
  if (!hit) throw new Error(`No open card ${args.id} in «Open question cards» of this turn.`);
  const w = workOf(hit.at, hit.c);
  if (
    w &&
    waitsOnQuestion(
      rt.store.get(w.owner)?.tasks.tasks.find((t) => t.ref === w.ref),
      w.qid,
    )
  )
    throw new Error(
      "That work still waits on this question: answer it with agents_question_answer or agents_task_tell with the user's words; the card then closes by itself.",
    );
  const closedBy: ChoiceClosedBy = { how: "agent", by: slug, at: new Date().toISOString() };
  const done = await rt.store.run(hit.at, async () => {
    const c = choiceOf(rt, hit.at, args.id);
    if (c?.state !== "open") return false;
    await closeHere(rt, hit.at, c, "answered-in-text", closedBy);
    return true;
  });
  if (!done) return { state: "already closed" };
  await closeEverywhere(rt, choiceKey(hit.c), "answered-in-text", closedBy);
  return {
    state: "closed: the card shows it was answered in the chat. Nothing was delivered or approved.",
  };
}

/**
 * A ✕ whose note did not reach the work (its send failed): the work still waits
 * on the question and its entry is not settled. Told again, within the guard's 24 h.
 */
async function retellDismissed(rt: Runtime, now: number): Promise<void> {
  const due = new Map<string, { owner: string; ref: string; qid: string }>();
  for (const s of rt.store.slugs())
    for (const c of rt.store.get(s)?.exchanges.choices ?? []) {
      if (c.state !== "dismissed" || !c.closedBy?.at) continue;
      if (now - Date.parse(c.closedBy.at) > DISMISS_GUARD_MS) continue;
      const w = workOf(s, c);
      if (!w) continue;
      const task = rt.store.get(w.owner)?.tasks.tasks.find((t) => t.ref === w.ref);
      if (!waitsOnQuestion(task, w.qid)) continue;
      const q = task.needsYou?.entryId ? rt.store.entry(w.owner, task.needsYou.entryId) : undefined;
      if (q?.kind === "task" && q.settled) continue;
      due.set(w.qid, w);
    }
  for (const w of due.values())
    await tellDismissed(rt, w.owner, w.ref, w.qid).catch((err) =>
      rt.bb.log.warn(
        `choice re-tell ${w.owner}/${w.ref}: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
}

/**
 * Reconcile (every tick, outside the queues): cards heal and come back.
 * - an open copy whose question was closed elsewhere closes (a lost deferred close);
 * - a worker's card whose work no longer waits on its question closes;
 * - a desk card the user's typed reply answered before AGT-506 closes (history);
 * - a put-off card whose time is up shows again with one push.
 */
export async function sweepChoices(rt: Runtime, now = Date.now()): Promise<void> {
  await retellDismissed(rt, now);
  const closedKeys = new Map<string, Choice>();
  // A card closed by the cap, or before AGT-506 with no reason, closes no copy.
  for (const s of rt.store.slugs())
    for (const c of rt.store.get(s)?.exchanges.choices ?? [])
      if (c.state !== "open" && c.closedBy && c.closedBy.how !== "cap")
        closedKeys.set(choiceKey(c), c);
  for (const s of rt.store.slugs()) {
    const choices = rt.store.get(s)?.exchanges.choices ?? [];
    if (!choices.some((c) => c.state === "open")) continue;
    const back: Choice[] = [];
    await rt.store.run(s, async () => {
      const entries = rt.store.view(s);
      for (const c of rt.store.get(s)?.exchanges.choices ?? []) {
        if (c.state !== "open") continue;
        const at = new Date(now).toISOString();
        const sibling = closedKeys.get(choiceKey(c));
        if (sibling) {
          await closeHere(rt, s, c, copyState(sibling), {
            how: sibling.state === "dismissed" ? "dismiss" : "same-question",
            at,
          });
          continue;
        }
        selectMember(rt, s, c);
        const w = workOf(s, c);
        if (w) {
          const task = rt.store.get(w.owner)?.tasks.tasks.find((t) => t.ref === w.ref);
          if (!waitsOnQuestion(task, w.qid)) {
            const q = c.from.kind === "task" ? rt.store.entry(s, c.entryId) : undefined;
            const answered = q?.kind === "task" && q.settled?.how === "answered";
            await closeHere(rt, s, c, answered ? "answered-in-text" : "closed", {
              how: "work",
              at,
            });
            continue;
          }
        } else if (c.from.kind === "desk" && c.entryId) {
          const i = entries.findIndex((e) => e.id === c.entryId);
          const reply =
            i < 0
              ? undefined
              : entries
                  .slice(i + 1)
                  .find(
                    (e) =>
                      e.kind === "user" &&
                      e.sender.kind === "user" &&
                      e.replyEntry === c.entryId &&
                      !e.choice,
                  );
          if (reply) {
            await closeHere(rt, s, c, "answered-in-text", { how: "reply", by: s, at });
            continue;
          }
        }
        if (c.laterUntil && Date.parse(c.laterUntil) <= now) {
          back.push(structuredClone(c));
          delete c.laterUntil;
          await rt.store.saveExchanges(s);
          await showView(rt, s, c);
          rt.signal(s, "user");
        }
      }
    });
    for (const c of back)
      await rt.pushText(
        s,
        `choice-later:${choiceKey(c)}:${c.laterUntil}`,
        chatLabels(rt.chatLanguage(s)).choice.back(short(c.question)),
      );
  }
}
