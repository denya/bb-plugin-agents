// routines.json: the shape on disk and its strict check.
// A file that fails the check is never overwritten: the store keeps it aside.

import { z } from "zod";
import { START_CAUSES } from "./probeStall.ts";
import type { RoutinesJson } from "./types.ts";

export const emptyRoutines = (): RoutinesJson => ({
  schema: 1,
  routines: [],
  runs: [],
  charges: [],
  quotaNoticeAt: null,
});

/** AGT-262: threads one routine may write into. */
export const THREAD_SEND_TARGETS_MAX = 5;
/** AGT-606: sections one routine may send into. */
export const SEND_SECTIONS_MAX = 5;

const iso = z.string().refine((s) => Number.isFinite(Date.parse(s)), "not a time");
const taskKind = z.enum(["text", "code", "architecture", "judge", "ui", "image", "other"]);

const trigger = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("cron"),
    cron: z.string().min(1).max(200),
    timezone: z.string().min(1),
  }),
  z.object({ type: z.literal("once"), at: iso }),
  z.object({
    type: z.literal("interval"),
    everyMinutes: z.number().int().positive(),
    anchor: iso,
  }),
  z.object({ type: z.literal("hook") }),
  z.object({
    type: z.literal("thread"),
    threadId: z.string().regex(/^thr_[a-z0-9]+$/),
    on: z.literal("failed"),
  }),
]);

const routine = z.object({
  id: z.string().regex(/^rt_[a-z0-9]{8}$/),
  title: z.string().min(1).max(200),
  label: z.string().max(300),
  trigger,
  action: z.object({
    kind: z.literal("work"),
    brief: z.string().min(1).max(8000),
    taskKind,
    where: z.discriminatedUnion("mode", [
      z.object({ mode: z.literal("scratch") }),
      z.object({ mode: z.literal("read"), path: z.string().min(1) }),
    ]),
    provider: z.string().optional(),
    model: z.string().optional(),
    reasoning: z.string().optional(),
    report: z.enum(["always", "when-something"]),
    wake: z.boolean(),
    computer: z.boolean().optional(),
    caseThreads: z.boolean().optional(),
  }),
  authorised: z.array(z.string()),
  paused: z.enum(["user", "failures", "expired", "blocked"]).nullable(),
  pausedNote: z.string().nullable(),
  rev: z.number().int().min(1),
  scopeHash: z.string(),
  nextRunAt: iso.nullable(),
  lastStartAt: iso.nullable(),
  failures: z.number().int().min(0),
  createdAt: iso,
  updatedAt: iso,
  createdEntryId: z.string().nullable(),
  approvedAt: iso.nullable().optional(),
  told: z.array(z.object({ k: z.string(), by: z.string(), at: iso })).optional(),
  threadSendTargets: z
    .array(z.string().regex(/^thr_[a-z0-9]+$/))
    .max(THREAD_SEND_TARGETS_MAX)
    .optional(),
  sendSections: z
    .array(z.object({ section: z.string().min(1), mayOpen: z.literal(true).optional() }))
    .max(SEND_SECTIONS_MAX)
    .optional(),
  requireEventOutcomes: z.literal(true).optional(),
  caseThreads: z
    .array(
      z.object({
        key: z.string().regex(/^[a-f0-9]{64}$/),
        event: z.string().regex(/^[a-f0-9]{64}$/),
        ticket: z.string().uuid(),
        createdAt: iso.optional(),
        threadId: z
          .string()
          .regex(/^thr_[a-z0-9]+$/)
          .optional(),
      }),
    )
    .max(1000)
    .optional(),
});

const run = z.object({
  id: z.string(),
  routine: z.string(),
  rev: z.number().int(),
  slot: z.string(),
  cause: z.enum(["schedule", "catch-up", "manual", "cli", "thread", "panel", "probe"]),
  scheduledFor: iso.nullable(),
  firedAt: iso,
  task: z.string().nullable(),
  status: z.enum(["reserved", "running", "reported", "quiet", "failed", "skipped", "missed"]),
  note: z.string().nullable(),
  neverStarted: z.literal(true).optional(),
  startCause: z.enum(START_CAUSES).optional(),
  started: z.literal(true).optional(),
  counted: z.literal(true).optional(),
  prevStartAt: iso.nullable().optional(),
  tickets: z.array(z.string()).optional(),
});

const file = z.object({
  schema: z.union([z.literal(1), z.literal(2)]),
  routines: z.array(routine),
  runs: z.array(run),
  charges: z.array(z.object({ at: iso, routine: z.string() })),
  quotaNoticeAt: iso.nullable().optional(),
});

/**
 * Schema 2 differs only by run cause "probe". A file is written as 2 only while
 * it holds such a run, so a build that knows only 1 keeps reading every other file.
 */
export function schemaFor(file: Pick<RoutinesJson, "runs">): 1 | 2 {
  return file.runs.some((r) => r.cause === "probe") ? 2 : 1;
}

/** The parsed file, or null when it is not valid JSON or not schema 1 or 2 (also a future schema). */
export function parseRoutinesFile(text: string): RoutinesJson | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const res = file.safeParse(raw);
  return res.success ? (res.data as RoutinesJson) : null;
}
