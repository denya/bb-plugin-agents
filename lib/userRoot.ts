// AGT-577 (D-144): which message of the user a piece of work or a request comes
// from. Ids only, copied onto the record when it is made. It tells agents who works
// on the same message and feeds the stats; it is never evidence of consent.
import { sha256, wakeRefOf } from "./ids.ts";
import type { Runtime } from "./runtime.ts";
import type { ExchangeRef, UserRoot } from "./types.ts";

/**
 * The root the running turn of `slug` inherits: the user's entry it answers, else
 * the root of the request or the work the turn is for. Undefined: no such message
 * (a routine, a command line message, a thread).
 */
export function rootOfRun(rt: Runtime, slug: string): UserRoot | undefined {
  const id = rt.store.get(slug)?.agent.frontDesk.turnEntryId;
  if (!id) return undefined;
  const ref = wakeRefOf(id);
  if (ref) return rt.store.task(slug, ref)?.userRoot;
  const entry = rt.store.entry(slug, id);
  if (entry?.kind !== "user") return undefined;
  if (entry.sender.kind === "user") return { agent: slug, entryId: entry.id };
  return entry.sender.kind === "agent" ? rootOfExchange(rt, entry.sender.exchange) : undefined;
}

/** The root of the request a message between agents belongs to. */
export const rootOfExchange = (rt: Runtime, x: Pick<ExchangeRef, "id" | "asker">) =>
  rt.store.get(x.asker)?.exchanges.items.find((i) => i.id === x.id)?.userRoot;

/** The root as one key. */
export const rootCode = (root: UserRoot) => `${root.agent}#${root.entryId}`;

/** A request with nothing to inherit is its own root: no message of the user is behind it. */
export const isRequestRoot = (root: UserRoot) => root.entryId.startsWith("x_");

export const sameRoot = (a: UserRoot | undefined, b: UserRoot | undefined) =>
  !!a && !!b && a.agent === b.agent && a.entryId === b.entryId;

/** The root in the metrics log: a code, never a name; `x_` for a request's own. */
export const rootMetric = (root: UserRoot) =>
  `${isRequestRoot(root) ? "x" : "m"}_${sha256(rootCode(root)).slice(0, 12)}`;
