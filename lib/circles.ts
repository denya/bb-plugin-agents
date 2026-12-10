import type { Runtime } from "./runtime.ts";
import type { Section } from "./types.ts";

type Party = { slug: string; sectionId?: string | null };
type Rules = {
  sections: readonly Section[];
  personalBot: string;
  isMember: (slug: string, circle: string) => boolean;
  name: (slug: string) => string;
};

export type CircleDecision =
  | { allowed: true; unconfigured?: true }
  | { allowed: false; reason: string };

/** AGT-469: the live communicator of a section; none (None, missing, departed) means an open section. */
function communicatorOf(circle: Section, isMember: Rules["isMember"]): string | undefined {
  const slug = circle.communicator;
  return slug && isMember(slug, circle.id) ? slug : undefined;
}

/** Applies to new requests between agents. Existing returns never go through it. */
export function canReach(from: Party, to: Party, rules: Rules): CircleDecision {
  if (rules.personalBot && to.slug === rules.personalBot)
    return { allowed: false, reason: "The personal bot receives replies to its own requests." };
  const target = rules.sections.find((circle) => circle.id === to.sectionId);
  const source = rules.sections.find((circle) => circle.id === from.sectionId);
  const bot = rules.personalBot && from.slug === rules.personalBot;
  if (!target || (!bot && !source)) return { allowed: true, unconfigured: true };
  if (!bot && source?.id === target.id) return { allowed: true };

  // AGT-469: a section without a communicator is an ordinary open section.
  const receiver = communicatorOf(target, rules.isMember);
  if (!receiver) return { allowed: true };
  if (bot || !source)
    return receiver === to.slug
      ? { allowed: true }
      : {
          allowed: false,
          reason: `Ask «${rules.name(receiver)}», the communicator for «${target.name}».`,
        };
  const sender = communicatorOf(source, rules.isMember);
  if (!sender) return { allowed: true };
  if (sender !== from.slug)
    return { allowed: false, reason: `Ask your communicator «${rules.name(sender)}» to send it.` };
  if (!source.writesTo) return { allowed: true, unconfigured: true };
  if (!source.writesTo.includes(target.id))
    return { allowed: false, reason: `«${source.name}» has no link to «${target.name}».` };
  return receiver === to.slug
    ? { allowed: true }
    : {
        allowed: false,
        reason: `Ask «${rules.name(receiver)}», the communicator for «${target.name}».`,
      };
}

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
  });
}

/** AGT-246: agent-owned threads only, with both circles known. AGT-469: a section
 *  without a communicator is open, so its threads and its agents cross freely. */
export function outsideThreadCircle(rt: Runtime, slug: string, threadId: string): boolean {
  const role = rt.roles.get(threadId);
  if (!role) return false;
  const target = rt.store.get(role.slug)?.agent;
  const source = rt.store.get(slug)?.agent;
  if (!target || target.archivedAt || !source || source.sectionId === target.sectionId)
    return false;
  const sections = rt.store.sections.sections;
  const isMember = memberOf(rt);
  const closed = (sectionId: string | null | undefined) => {
    const circle = sections.find(({ id }) => id === sectionId);
    return !!circle && !!communicatorOf(circle, isMember);
  };
  return closed(target.sectionId) && closed(source.sectionId);
}

export const THREAD_OUTSIDE_CIRCLE = "This thread belongs to an agent in another circle.";
