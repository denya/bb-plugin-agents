import { isOpenMatter } from "./matters.ts";
import { scrub } from "./scrub.ts";
import type { ExchangeItem, Routine, Task } from "./types.ts";

type Count = { asker: string; done: number; answered: number; returned: number };

export interface AgentCard {
  who: string;
  regularly: string[];
  workingOn: string[];
  requests: number;
  trackRecord: Count[];
  notMine: Array<{ to: string | null }>;
}

export function buildAgentCard(
  input: {
    who: string;
    routines: readonly Routine[];
    tasks: readonly Task[];
    requests: ReadonlyArray<{ asker: string; item: ExchangeItem }>;
  },
  name: (slug: string) => string,
  now = Date.now(),
): AgentCard {
  const cutoff = now - 30 * 86_400_000;
  const counts = new Map<string, Count>();
  const returned: Array<{ at: number; to: string | null }> = [];
  let requests = 0;
  for (const { asker, item } of input.requests) {
    const at = item.resolvedAt ?? Date.parse(item.askedAt);
    if (!Number.isFinite(at) || at < cutoff || at > now) continue;
    requests += 1;
    const count = counts.get(asker) ?? {
      asker: scrub(name(asker)),
      done: 0,
      answered: 0,
      returned: 0,
    };
    if (
      item.resolution === "done" ||
      item.resolution === "answered" ||
      item.resolution === "returned"
    )
      count[item.resolution] += 1;
    counts.set(asker, count);
    if (
      item.resolution === "returned" &&
      (item.reason === "redirect" || item.reason === "redirect-spent")
    )
      returned.push({ at, to: item.pointer ? scrub(name(item.pointer)) : null });
  }
  return {
    who: scrub(input.who),
    regularly: input.routines.map((routine) => scrub(routine.title)),
    workingOn: [
      ...new Set(input.tasks.filter(isOpenMatter).map((task) => scrub(task.matter.title))),
    ],
    requests,
    trackRecord: [...counts.values()].sort((a, b) => a.asker.localeCompare(b.asker)),
    notMine: returned
      .sort((a, b) => b.at - a.at)
      .slice(0, 3)
      .map(({ to }) => ({ to })),
  };
}
