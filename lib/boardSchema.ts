// Board settings as stored and sent by the page; no Node imports, so the page
// bundle can use it (lib/boardConfig.ts checks paths on the server).

import { z } from "zod";

export const BOARDS_KEY = "board.configs";

export const boardConfigSchema = z
  .object({
    id: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,39}$/)
      .max(40),
    name: z.string().trim().min(1).max(60),
    /** Absolute path of the backlog .md; null: the agents' work only. */
    backlog: z.string().trim().max(1024).nullable(),
    /** Agent slugs whose work shows; empty: every agent. */
    agents: z.array(z.string().min(1).max(64)).max(100),
    lead: z.string().max(64).nullable(),
    builder: z.string().max(64).nullable(),
    designer: z.string().max(64).nullable(),
  })
  .strict();

export type BoardConfig = z.infer<typeof boardConfigSchema>;

export const boardConfigsSchema = z.array(boardConfigSchema).min(1).max(20);
