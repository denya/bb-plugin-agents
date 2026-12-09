// `bb agents routine add` / `import`: routine specs from a JSON file. Each
// routine is created paused and unapproved (addRoutine); the user turns it on
// in the Routines panel.

import { z } from "zod";
import { type AddArgs, type AddResult, addRoutine } from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import { errMessage } from "./runtime.ts";

const when = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("cron"),
    cron: z.string().min(9).max(120),
    timezone: z.string().max(64).optional(),
  }),
  z.object({
    type: z.literal("once"),
    at: z.string().max(40).optional(),
    inMinutes: z.number().int().min(1).max(527_040).optional(),
    timezone: z.string().max(64).optional(),
  }),
  z.object({ type: z.literal("interval"), everyMinutes: z.number().int().min(15).max(44_640) }),
  z.object({ type: z.literal("hook") }),
  z.object({ type: z.literal("thread"), thread: z.string().min(1).max(200) }),
]);

const spec = z.object({
  title: z.string().min(1).max(80),
  label: z.string().min(1).max(120),
  when,
  brief: z.string().min(1).max(4000),
  kind: z.enum(["text", "architecture", "judge", "ui", "other"]).optional(),
  where: z
    .discriminatedUnion("mode", [
      z.object({ mode: z.literal("scratch") }),
      z.object({ mode: z.literal("read"), path: z.string().min(1) }),
    ])
    .optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  reasoning: z.string().min(1).max(20).optional(),
  report: z.enum(["when-something", "always"]).optional(),
  wake: z.boolean().optional(),
  computer: z.boolean().optional(),
  caseThreads: z.boolean().optional(),
  // Kept so addRoutine refuses it loudly instead of zod dropping it silently.
  probe: z.any().optional(),
});

/**
 * AGT-449: what `bb agents routine update` takes: the same fields and limits
 * as an import, all optional; null clears provider, model or reasoning. Case
 * threads and the probe are not changed from there.
 */
export const updateSpec = spec
  .omit({ caseThreads: true, probe: true })
  .partial()
  .extend({
    provider: z.string().min(1).nullable().optional(),
    model: z.string().min(1).nullable().optional(),
    reasoning: z.string().min(1).max(20).nullable().optional(),
  })
  .strict();

/** One item: the spec itself, or `{ agent, args: spec }` (also `{ agent, ...spec }`). */
export interface ImportItem {
  agent: string | null;
  spec: unknown;
}

/** The items of a JSON text: one object or an array; throws on bad JSON. */
export function importItems(text: string): ImportItem[] {
  const raw: unknown = JSON.parse(text);
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((x) => {
    const o = (x ?? {}) as Record<string, unknown>;
    const agent = typeof o.agent === "string" ? o.agent : null;
    if (o.args && typeof o.args === "object") return { agent, spec: o.args };
    const { agent: _a, source: _s, ...rest } = o;
    return { agent, spec: rest };
  });
}

export type ImportRow =
  | ({ agent: string } & AddResult)
  | { agent: string | null; title: string; state: "error"; error: string };

/**
 * Adds every item, one after another; a bad item is reported and the rest go
 * on. `slug` set: every item goes to that agent (an item naming another agent
 * is an error). `resolve` checks the agent name and throws when there is none.
 */
export async function importRoutines(
  rt: Runtime,
  items: ImportItem[],
  resolve: (agent: string) => string,
  slug: string | null,
  now = Date.now(),
): Promise<ImportRow[]> {
  const rows: ImportRow[] = [];
  for (const item of items) {
    const title = String((item.spec as { title?: unknown })?.title ?? "");
    let target: string;
    try {
      if (slug && item.agent && item.agent !== slug)
        throw new Error(`This item is for agent "${item.agent}", not "${slug}".`);
      const name = slug ?? item.agent;
      if (!name) throw new Error('Name the agent: `routine add <agent>`, or "agent" in the item.');
      target = resolve(name);
    } catch (err) {
      rows.push({ agent: item.agent, title, state: "error", error: errMessage(err) });
      continue;
    }
    const parsed = spec.safeParse(item.spec);
    if (!parsed.success) {
      const why = parsed.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join(".") || "item"}: ${i.message}`)
        .join("; ");
      rows.push({ agent: target, title, state: "error", error: why });
      continue;
    }
    try {
      const out = await addRoutine(rt, target, parsed.data as AddArgs, now);
      rows.push({ agent: target, ...out });
    } catch (err) {
      rows.push({ agent: target, title, state: "error", error: errMessage(err) });
    }
  }
  return rows;
}
