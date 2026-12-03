// AGT-353 (D-043): the trigger rules a probe carries. A leaf module (zod only):
// probes.ts builds its file schema from it at load, before any import cycle settles.
import { z } from "zod";

export const triggerZ = z.object({
  /** «Run when …», numbered from 1 in the prompt. */
  rules: z.array(z.string().trim().min(3).max(300)).min(1).max(8),
  /** «Do not run for …». */
  ignore: z.array(z.string().trim().min(1).max(300)).max(8).default([]),
  classifier: z
    .object({
      /** Empty = the plugin setting classifierMode. */
      mode: z.enum(["off", "shadow", "on"]).optional(),
      /** provider/model; empty = the plugin setting classifierModel. */
      model: z.string().optional(),
      /** Sources whose text the user allowed to this model's vendor; a vendor change clears it. */
      approvedScopes: z.array(z.string()).default([]),
      approved: z
        .object({
          openai: z.array(z.string()).optional(),
          anthropic: z.array(z.string()).optional(),
          typesafe: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .default({ approvedScopes: [] }),
  decisionMaker: z
    .object({
      model: z.string().optional(),
      reasoning: z.string().optional(),
      backend: z.enum(["auto", "jev", "openai-decisions", "bb-thread"]).optional(),
    })
    .optional(),
  /** A local skill of this agent the run follows; the trigger block is its input. */
  skill: z.string().optional(),
  rev: z.number().int().min(1),
});
export type EventTrigger = z.infer<typeof triggerZ>;
