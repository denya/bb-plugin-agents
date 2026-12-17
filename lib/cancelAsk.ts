// AGT-577 (CEO's addition to SPEC v2, section B): the asker takes its request back.
// What has not started is taken off; what runs is stopped; the asker hears which.
import { cardIo } from "./cardComment.ts";
import { delegateWorkOfTurn } from "./delegate.ts";
import { applyEvent, exchangeOfTurn, markDropped } from "./exchange.ts";
import { sha256 } from "./ids.ts";
import { isLive } from "./requestLife.ts";
import type { Runtime } from "./runtime.ts";
import { scrub } from "./scrub.ts";
import { closeTask, stopTask } from "./tasks.ts";
import type { ExchangeItem, Task } from "./types.ts";
import { rootOfRun, sameRoot } from "./userRoot.ts";

const IN_WORK: readonly Task["state"][] = ["queued", "starting", "running", "needs_you"];
const short = (text: string, max = 80) => {
  const s = scrub(text).replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};
/** A reason in the agent's own words may end with its own full stop. */
const sentence = (text: string) => (/[.!?…]$/.test(text) ? text : `${text}.`);
const nameOf = (rt: Runtime, slug: string) => rt.store.get(slug)?.agent.name ?? slug;

/** The running turn serves a request its asker has taken back: no new work for it. */
export function cancelledRequest(rt: Runtime, slug: string): string | null {
  const x = exchangeOfTurn(rt, slug);
  if (!x || x.asker === slug) return null;
  const item = rt.store.get(x.asker)?.exchanges.items.find((i) => i.id === x.id);
  return item?.resolution === "withdrawn"
    ? `Not started: «${nameOf(rt, x.asker)}» took this request back. There is nothing to do for it.`
    : null;
}

/** agents_ask with `cancel`. Outside the queues: takes the asker's, then the receiver's. */
export async function cancelAsk(
  rt: Runtime,
  from: string,
  id: string,
  why: string,
): Promise<{ state: "cancelled"; note: string } | { refused: string }> {
  const reason = short(why, 300);
  const first = await rt.store.run(
    from,
    async (): Promise<
      { refused: string } | { item: ExchangeItem; sent: boolean; again?: boolean }
    > => {
      const item = rt.store
        .require(from)
        .exchanges.items.find((i) => i.id === id.trim() && !i.forTask);
      if (!item) return { refused: "No request of yours by that id; agents_ask returned it." };
      // Again after a stop that did not come through: the work is looked at once more.
      const again = item.resolution === "withdrawn";
      if (!isLive(item) && !again)
        return {
          refused: `That request has already ended (${item.resolution ?? "closed"}): there is nothing to cancel.`,
        };
      // Another agent takes back only what was asked on its own request.
      const x = exchangeOfTurn(rt, from);
      if (
        x &&
        x.asker !== from &&
        // The chain ends with the one that was asked: that one is not its asker.
        !item.chain.slice(0, -1).includes(x.asker) &&
        delegateWorkOfTurn(rt, from) === null
      )
        return {
          refused: `Not cancelled: that request was not made for «${nameOf(rt, x.asker)}», and only the user or the one it was made for takes it back.`,
        };
      if (x?.asker === from && x.id !== item.id && !sameRoot(rootOfRun(rt, from), item.userRoot))
        return {
          refused:
            "Not cancelled: this turn brings another agent's answer to something else. Take the request back in a turn for the same message of the user.",
        };
      if (again) return { item, sent: true, again };
      const sent = !item.deferred;
      await applyEvent(rt, from, item.id, { type: "withdraw" });
      const now = rt.store.require(from).exchanges.items.find((i) => i.id === item.id);
      if (now) {
        delete now.pendingDelivery;
        delete now.pendingCardUpdates;
        await rt.store.saveExchanges(from);
      }
      await markDropped(rt, from, item.id, "cancelled");
      return { item, sent };
    },
  );
  if ("refused" in first) return first;
  const { item, sent } = first;
  const to = nameOf(rt, item.to);
  if (item.boardCard && !first.again)
    await cardIo()
      .comment(
        item.boardCard,
        `CANCELLED\n«${nameOf(rt, from)}» takes back its request to «${to}»: «${short(item.text, 200)}»${reason ? `\nWhy: ${reason}` : ""}`,
        nameOf(rt, from),
      )
      .catch((e: unknown) => rt.bb.log.warn(`cancel ${item.id}: ${String(e)}`));
  if (!sent)
    return { state: "cancelled", note: `It had not gone out to «${to}» yet, and will not.` };
  if (!rt.store.get(item.to)) return { state: "cancelled", note: `«${to}» is gone.` };
  const { done, asks } = await rt.store.run(item.to, () => stopFor(rt, from, item, reason));
  if (asks.length)
    await rt
      .chatSend(item.to, {
        clientKey: `ck_${sha256(`cancel:${item.id}`).slice(0, 16)}`,
        text: `«${nameOf(rt, from)}» took back its request «${short(item.text, 200)}». Open requests of yours for the same user message: ${asks.join("; ")}. Take back those that only served it (agents_ask with cancel), and leave the rest.`,
        attachments: [],
        replyTo: null,
        sender: {
          kind: "agent",
          slug: from,
          exchange: {
            id: item.id,
            asker: from,
            depth: item.depth,
            chain: item.chain,
            ...(item.origin ? { origin: item.origin } : {}),
            tainted: true,
          },
        },
      })
      .catch((e: unknown) => rt.bb.log.warn(`cancel ${item.id} to ${item.to}: ${String(e)}`));
  return {
    state: "cancelled",
    note: done.length
      ? `At «${to}»: ${done.join("; ")}.`
      : `«${to}» had started nothing for it, and cannot any more.`,
  };
}

/** The receiver's side, inside its queue. */
async function stopFor(rt: Runtime, from: string, item: ExchangeItem, reason: string) {
  const to = item.to;
  const record = rt.store.require(to);
  const by = nameOf(rt, from);
  const entries = rt.store.view(to);
  for (const e of entries)
    if (
      e.kind === "user" &&
      e.held === true &&
      e.sender.kind === "agent" &&
      e.sender.exchange?.id === item.id
    )
      await rt.store.patch(to, e.id, {
        text: `«${by}» took this request back before you read it. There is nothing to do: reply [[silent]].`,
      });
  const done: string[] = [];
  // The same, as the receiver's own chat says it: «you» there is not the asker.
  const here: string[] = [];
  const say = (forAsker: string, own = forAsker) => {
    done.push(forAsker);
    here.push(own);
  };
  const usersTurn = (id: string | null | undefined) =>
    !!id && entries.some((e) => e.id === id && e.kind === "user" && e.sender.kind === "user");
  for (const t of record.tasks.tasks) {
    const title = `«${short(t.title)}»`;
    if (t.reviewQueue?.some((p) => p.instruction?.review?.id === item.id)) {
      t.reviewQueue = t.reviewQueue.filter((p) => p.instruction?.review?.id !== item.id);
      await rt.store.saveTasks(to);
      say(`a review in ${title} was taken off the queue`);
    }
    const own = t.exchange?.id === item.id && t.exchange.asker === from;
    const held = t.pendingTell;
    const heldUser = !!held?.ownerContinuation || usersTurn(held?.instruction?.turn);
    const heldFor = held?.instruction?.review ?? held?.instruction?.exchange;
    // Left there, it would start the work again as soon as a place frees.
    // A follow-up of somebody else's request is not this one's to take.
    const others = !!heldFor && heldFor.id !== item.id;
    const dropHeld = async () => {
      if (!held || heldUser || others || held.submitted) return;
      t.pendingTell = null;
      await rt.store.saveTasks(to);
      await rt.append(to, {
        kind: "notice",
        level: "info",
        text: `A held follow-up to ${title} was not sent («${by}» took its request back). ${await rt.store.handoffText(to, held.text, 2_000, t.ref)}`,
        eventKey: `held-lost:${t.ref}:${held.at}`,
      });
    };
    if (!own) {
      if (heldFor?.id !== item.id) continue;
      await dropHeld();
      if (!t.pendingTell) say(`a follow-up that waited for ${title} will not be sent`);
      continue;
    }
    if (!IN_WORK.includes(t.state)) {
      await dropHeld();
      if (t.state === "done" || t.state === "review") say(`${title} had already finished`);
      continue;
    }
    if (usersTurn(t.tellTurn) || heldUser) {
      say(`${title} goes on, because the user has written to it since`);
      continue;
    }
    await dropHeld();
    const started = !!t.threadId || t.state !== "queued";
    const ran = t.startedAt ? Math.round((Date.now() - Date.parse(t.startedAt)) / 60_000) : 0;
    // The asker hears it from this very call, not as a failed result too.
    t.exchangeReturned = t.revision;
    t.cancelled = true;
    const { revision } = t;
    try {
      // Work that only asks something in its text has no turn to stop: it is closed.
      const asksOnly = t.state === "needs_you" && !t.needsYou?.interactionId;
      if (asksOnly) await closeTask(rt, to, t.ref);
      const { kept } = asksOnly
        ? {}
        : await stopTask(rt, to, t.ref, { keepOthersRows: true, waiting: true });
      if (kept?.length)
        say(`the user's own message waiting in ${title} was kept and still goes to it`);
      if (others && t.revision !== revision) {
        delete t.cancelled;
        await rt.store.saveTasks(to);
        say(
          `${title} was stopped for you and goes on with another agent's request`,
          `${title} goes on with another agent's request`,
        );
        continue;
      }
      if (t.state === "starting") {
        // Kept on disk: a restart before its thread appears must not let it run.
        await rt.store.saveTasks(to);
        say(`${title} was just being started; it is stopped as soon as it appears`);
        continue;
      }
      delete t.cancelled;
      await rt.store.saveTasks(to);
      if (IN_WORK.includes(t.state)) throw new Error("it is still running");
      const ended = t.state === "done" || t.state === "review";
      const stopped = `${title} was stopped after ${ran} min; what it had done so far stays in its place`;
      if (ended)
        say(
          `${title} finished in the meantime; its result comes to you`,
          `${title} finished in the meantime; its result goes to «${by}»`,
        );
      else if (started) say(`${stopped}, ask «${nameOf(rt, to)}» if you need it`, stopped);
      else say(`${title} was taken off the queue and never started`);
    } catch (err) {
      delete t.exchangeReturned;
      delete t.cancelled;
      await rt.store.saveTasks(to);
      const failed = `${title} could not be stopped (${short(err instanceof Error ? err.message : String(err), 120)})`;
      say(`${failed}; cancel again to try once more`, failed);
    }
  }
  await rt.append(to, {
    kind: "notice",
    level: "info",
    text: `«${by}» took back its request «${short(item.text)}»${reason ? `: ${sentence(reason)}` : "."}${here.length ? ` ${here.join("; ")}.` : ""}`,
    eventKey: `${item.id}:cancelled`,
  });
  const asks = record.exchanges.items
    .filter(
      (i) =>
        isLive(i) &&
        i.to !== from &&
        i.askedAt >= item.askedAt &&
        (sameRoot(i.userRoot, item.userRoot) || i.chain.includes(from)),
    )
    .map((i) => `«${nameOf(rt, i.to)}» (cancel: "${i.id}")`);
  return { done, asks };
}
