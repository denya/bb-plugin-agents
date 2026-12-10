import { superDelegatesOf } from "./delegate.ts";
import { isSandbox, type Runtime } from "./runtime.ts";
import type { Section } from "./types.ts";

type Party = { slug: string; sectionId?: string | null };
type Rules = {
  sections: readonly Section[];
  personalBot: string;
  isMember: (slug: string, circle: string) => boolean;
  /** AGT-507 (Denis 11.12): the target's super delegate configures it in any circle. */
  isSuperDelegate?: (from: string, to: string) => boolean;
  name: (slug: string) => string;
};

export type CircleDecision =
  | { allowed: true; unconfigured?: true }
  | { allowed: false; reason: string }
  /** AGT-507 (D-099, D-102): the target sits in a closed circle; the request goes to its communicator. */
  | { route: string; circle: string };

/** AGT-469: the live communicator of a section; none (None, missing, departed) means an open section. */
function communicatorOf(circle: Section, isMember: Rules["isMember"]): string | undefined {
  const slug = circle.communicator;
  return slug && isMember(slug, circle.id) ? slug : undefined;
}

/** Applies to new requests between agents. Existing returns never go through it.
 *  AGT-507 (D-099, D-102): a section with a live communicator is closed: from
 *  outside, a request to any other member is routed to the communicator, never
 *  refused. Senders are not restricted; `writesTo` is kept but has no effect. */
export function canReach(from: Party, to: Party, rules: Rules): CircleDecision {
  if (rules.personalBot && to.slug === rules.personalBot)
    return { allowed: false, reason: "The personal bot receives replies to its own requests." };
  const target = rules.sections.find((circle) => circle.id === to.sectionId);
  if (!target) return { allowed: true, unconfigured: true };
  if (rules.personalBot && from.slug === rules.personalBot) return { allowed: true };
  if (rules.isSuperDelegate?.(from.slug, to.slug)) return { allowed: true };
  if (from.sectionId === target.id) return { allowed: true };
  // AGT-469: a section without a communicator is an ordinary open section.
  const receiver = communicatorOf(target, rules.isMember);
  if (!receiver || receiver === to.slug) return { allowed: true };
  return { route: receiver, circle: target.name };
}

/** Whether `from` may treat `to` as directly reachable (a card, a relay): a route is not. */
export const reachable = (d: CircleDecision): boolean => "allowed" in d && d.allowed;

const memberOf =
  (rt: Pick<Runtime, "store">): Rules["isMember"] =>
  (slug, sectionId) => {
    const agent = rt.store.get(slug)?.agent;
    return !!agent && !agent.archivedAt && agent.sectionId === sectionId;
  };

export function circleDecision(
  rt: Pick<Runtime, "store" | "settings">,
  from: Party,
  to: Party,
): CircleDecision {
  return canReach(from, to, {
    sections: rt.store.sections.sections,
    personalBot: rt.settings.personalBot,
    name: (slug) => rt.store.get(slug)?.agent.name ?? slug,
    isMember: memberOf(rt),
    isSuperDelegate: (from, to) => superDelegatesOf(rt as Runtime, to).includes(from),
  });
}

/** AGT-246, AGT-507 (D-102): an agent-owned thread of a closed circle, seen from
 *  outside it: hidden from agents_find and closed to agents_thread_send in every
 *  mode. Returns the circle and its communicator, or null when the thread is in reach. */
export function outsideThreadCircle(
  rt: Pick<Runtime, "roles" | "store" | "settings">,
  slug: string,
  threadId: string,
): { circle: string; communicator: string } | null {
  const role = rt.roles.get(threadId);
  const outside = role ? outsideCircle(rt, slug, role.slug) : null;
  return outside
    ? {
        circle: outside.circle,
        communicator: rt.store.get(outside.communicator)?.agent.name ?? outside.communicator,
      }
    : null;
}

/** AGT-507 (D-102): the closed circle `target` sits in, when `viewer` is outside
 *  it (not a member, not the personal bot, not a test agent); else null. */
export function outsideCircle(
  rt: Pick<Runtime, "store" | "settings">,
  viewer: string,
  target: string,
): { circle: string; communicator: string } | null {
  if (isSandbox(viewer, rt.store.get(viewer))) return null;
  if (rt.settings.personalBot && viewer === rt.settings.personalBot) return null;
  if (superDelegatesOf(rt as Runtime, target).includes(viewer)) return null;
  const other = rt.store.get(target)?.agent;
  const me = rt.store.get(viewer)?.agent;
  if (!other || other.archivedAt || !me || me.sectionId === other.sectionId) return null;
  const circle = rt.store.sections.sections.find(({ id }) => id === other.sectionId);
  const communicator = circle && communicatorOf(circle, memberOf(rt));
  return circle && communicator ? { circle: circle.name, communicator } : null;
}

/** The calm pointer for a thread of a closed circle (AGT-507). */
export const threadOutsideCircle = (o: { circle: string; communicator: string }): string =>
  `This thread belongs to an agent in «${o.circle}»: ask «${o.communicator}» with agents_ask; nothing is lost.`;
