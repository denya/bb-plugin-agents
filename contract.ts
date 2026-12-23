// RPC contract shared by server.ts and app.tsx.

import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { AgentCard } from "./lib/agentCard.ts";
import type { forThreads, listAllThreads, listForAgent } from "./lib/bindings.ts";
import { CARD_KEY } from "./lib/cardKey.ts";
import type { HouseWorks } from "./lib/houseWorks.ts";
import type { AgentSummary, TaskView } from "./lib/ops.ts";
import type { allStars, artifactsList, NotesView, starsList } from "./lib/panel.ts";
import type { ProbeView } from "./lib/probes.ts";
import {
  BRIEF_MAX,
  EVERY_MAX,
  EVERY_MIN,
  type ScheduleView,
  TITLE_MAX,
} from "./lib/routineEditForm.ts";
import {
  charCount,
  FILE_LIMITS,
  type Note,
  type PublicEntry,
  SECTION_NAME_MAX,
} from "./lib/types.ts";
import { VIS_ID } from "./lib/visId.ts";

export const agentRequestText = z.string().min(1);
export const workInstructionText = z.string().max(30_000, "Put it in a file and pass the path.");

const slug = z.string().min(1).max(64);
const json = <T>() => z.custom<T>((v) => v !== null && typeof v === "object");
const binding = z
  .object({
    projectId: z.string().min(1).optional(),
    path: z.string().min(1).optional(),
    note: z.string().max(200).default(""),
    write: z.boolean().optional(),
  })
  .strict();
const file = z.enum(["identity", "memory", "state"]);
// Only the instructions are written from the page.
const writableFile = z.enum(["identity"]);
const ok = z.object({ ok: z.literal(true) });
/** AGT-627: the work as the list showed it; work that changed since is refused. */
const expectWork = z.object({ state: z.string(), revision: z.number() }).strict().optional();
const runStatus = z.enum([
  "reserved",
  "running",
  "reported",
  "quiet",
  "failed",
  "skipped",
  "missed",
]);
const routineRun = z.object({
  id: z.string(),
  at: z.string(),
  when: z.string(),
  cause: z.string(),
  status: runStatus,
  outcome: z.string(),
  anchor: z.string().nullable(),
});
/** AGT-606: what the owner lets a routine's runs send, and the outcome rule; absent when not set. */
const sendRules = {
  sendSections: z
    .array(z.object({ section: z.string(), mayOpen: z.literal(true).optional() }))
    .optional(),
  threadSendTargets: z.array(z.string()).optional(),
  requireEventOutcomes: z.literal(true).optional(),
};
const routineView = z.object({
  ...sendRules,
  id: z.string(),
  title: z.string(),
  label: z.string(),
  trigger: z.string(),
  zone: z.string(),
  kind: z.enum(["cron", "once", "interval", "hook", "thread"]),
  state: z.enum(["active", "paused", "blocked", "done"]),
  why: z.string().nullable(),
  next: z.object({ at: z.string(), when: z.string() }).nullable(),
  running: z.boolean(),
  waitingAnswer: z.boolean(),
  last: routineRun.nullable(),
  recent: z.array(routineRun).max(5),
  runs24h: z.number().int(),
  approved: z.boolean(),
  brief: z.string().max(4000),
  probe: z.string().max(400).nullable(),
  caseThreads: z.boolean(),
  /** AGT-360: the probe block, from probes.json only. */
  probeInfo: json<ProbeView>().nullable().optional(),
  /** AGT-492: the saved trigger, to fill the Edit form. */
  schedule: json<ScheduleView>(),
});
// The default worker model setting; empty fields mean "BB picks".
const workerDefault = z.object({
  provider: z.string().max(80),
  model: z.string().max(120),
  reasoning: z.string().max(20),
});
const budget = z.object({ used: z.number().int(), limit: z.number().int() });

const sectionView = z.object({
  id: z.string(),
  name: z.string(),
  collapsed: z.boolean(),
  communicator: z.string().nullable().optional(),
});

export const rpcContract = defineRpcContract({
  "agents.list": {
    input: z.null(),
    output: z.object({
      agents: z.array(json<AgentSummary>()),
      diagnostics: z.boolean(),
      listOrder: z.enum(["manual", "recent"]),
      personalProjectId: z.string().nullable(),
      primaryHostId: z.string().nullable(),
      frontDeskProvider: z.string(),
      hindsight: z.enum(["off", "ok", "down"]),
      sections: z.array(sectionView),
      /** AGT-133: since when the emergency pause is on for all agents, or null. */
      housePaused: z.string().nullable(),
      /** AGT-360: the plugin setting «Stop all probes» is on. */
      probesStopped: z.boolean(),
      activeProbes: z.number().int().min(0),
    }),
    tags: () => ["agents"],
  },
  /** AGT-611: the overview's list of work across agents; `at` buckets time so it refreshes. */
  "works.list": {
    input: z.object({ at: z.number().int() }).strict(),
    output: json<HouseWorks>(),
    tags: () => ["agents"],
  },
  /** AGT-360: the global probe stop (writes the plugin setting). */
  "probes.stop": {
    input: z.object({ on: z.boolean() }).strict(),
    output: ok,
  },
  /** AGT-360: pause or resume one routine's probe (the user's click). */
  "routines.probe": {
    input: z
      .object({
        slug,
        id: z.string().regex(/^rt_[a-z0-9]{8}$/),
        on: z.boolean(),
        catchUp: z.boolean().optional(),
      })
      .strict(),
    output: ok,
  },
  "circles.list": {
    input: z.null(),
    output: z.object({
      mode: z.enum(["log-only", "enforce"]),
      personalBot: z.string(),
      sections: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          communicator: z.string().nullable().optional(),
          writesTo: z.array(z.string()).optional(),
        }),
      ),
      agents: z.array(z.object({ slug, name: z.string(), sectionId: z.string().nullable() })),
    }),
    tags: () => ["agents", "sections", "circles"],
  },
  "circles.save": {
    input: z
      .object({
        circle: z.string().min(1).max(80),
        communicator: z.string().max(120).nullable().optional(),
        link: z
          .object({ circle: z.string().min(1).max(80), on: z.boolean() })
          .strict()
          .optional(),
        noLinks: z.boolean().optional(),
      })
      .strict(),
    output: ok,
  },
  "circles.settings": {
    input: z
      .object({
        mode: z.enum(["log-only", "enforce"]).optional(),
        personalBot: z.string().max(120).optional(),
      })
      .strict(),
    output: ok,
  },
  "agents.card": {
    input: z.object({ slug }).strict(),
    output: json<AgentCard | null>(),
    tags: ({ slug }) => ["agents", "sections", `chat:${slug}`, `routines:${slug}`, `tasks:${slug}`],
  },
  "agents.create": {
    input: z
      .object({
        // A preset brings its own name, so the page sends a blank one with it.
        name: z.string().trim().max(80),
        role: z.string().max(FILE_LIMITS.identity),
        bindings: z.array(binding).max(20),
        sectionId: z.string().nullable().optional(),
        preset: z.string().max(40).nullable().optional(),
      })
      .strict()
      .refine((v) => v.name !== "" || !!v.preset, { message: "An agent needs a name." }),
    output: json<AgentSummary>(),
  },
  "agents.skills.add": {
    input: z.object({ slug, path: z.string().trim().min(1).max(1000) }).strict(),
    output: json<AgentSummary>(),
  },
  "agents.skills.remove": {
    input: z.object({ slug, name: z.string().min(1).max(64) }).strict(),
    output: json<AgentSummary>(),
  },
  "presets.list": {
    input: z.null(),
    output: z.object({
      items: z.array(
        z.object({ id: z.string(), name: z.string(), emoji: z.string(), blurb: z.string() }),
      ),
    }),
  },
  "agents.update": {
    input: z
      .object({
        slug,
        name: z.string().trim().min(1).max(80).optional(),
        bindings: z.array(binding).max(20).optional(),
        sectionId: z.string().nullable().optional(),
        emoji: z.string().max(32).nullable().optional(),
        model: z
          .object({
            /** Provider id; missing: the front-desk provider in settings. */
            provider: z.string().min(1).max(80).optional(),
            model: z.string().min(1),
            reasoning: z.string().min(1),
          })
          .nullable()
          .optional(),
        /** AGT-310: the agent's worker model; null = the plugin default. Checked against the catalog. */
        workerModel: z
          .object({
            provider: z.string().min(1).max(80).optional(),
            model: z.string().min(1).max(120),
            reasoning: z.string().min(1).max(40).optional(),
          })
          .nullable()
          .optional(),
        /** AGT-308: parallel workers 1–10; null = the plugin default. */
        maxWorkers: z.number().int().min(1).max(10).nullable().optional(),
        hindsightTags: z.array(z.string().max(60)).max(5).optional(),
        hindsightSync: z.boolean().optional(),
        mayAsk: z.boolean().optional(),
        mayBeAsked: z.boolean().optional(),
        delegates: z.array(z.string().min(1).max(80)).max(10).optional(),
        superDelegates: z.array(z.string().min(1).max(80)).max(10).optional(),
      })
      .strict(),
    output: json<AgentSummary>(),
  },
  "agents.move": {
    input: z
      .object({ slug, sectionId: z.string().nullable(), before: z.string().nullable() })
      .strict(),
    output: ok,
  },
  "sections.collapse": {
    input: z.object({ id: z.string().min(1), collapsed: z.boolean() }).strict(),
    output: ok,
  },
  "sections.save": {
    input: z
      .object({
        sections: z
          .array(
            z
              .object({
                id: z.string().optional(),
                name: z
                  .string()
                  .trim()
                  .min(1)
                  .refine((name) => charCount(name) <= SECTION_NAME_MAX, {
                    message: `A section name has 1 to ${SECTION_NAME_MAX} characters.`,
                  }),
                collapsed: z.boolean(),
              })
              .strict(),
          )
          .max(50),
      })
      .strict(),
    output: z.object({
      sections: z.array(sectionView),
    }),
  },
  "avatar.set": {
    input: z.object({ slug, dataUrl: z.string().max(800_000) }).strict(),
    output: z.object({ v: z.number() }),
  },
  "avatar.clear": { input: z.object({ slug }).strict(), output: ok },
  "agents.archive": {
    input: z.object({ slug }).strict(),
    output: z.object({
      archived: z.boolean(),
      kept: z.array(z.object({ title: z.string(), path: z.string(), reason: z.string() })),
    }),
  },
  "agents.unarchive": { input: z.object({ slug }).strict(), output: json<AgentSummary>() },
  /** AGT-133: the emergency pause for one agent (slug) or for all (slug null). */
  "agents.pause": {
    input: z.object({ slug: slug.nullable(), on: z.boolean() }).strict(),
    output: ok,
  },
  /** Deep archive of an archived agent: hidden everywhere, kept on disk (lib/deepArchive.ts). */
  "agents.delete": {
    input: z.object({ slug }).strict(),
    output: z.object({ deleted: z.literal(true) }),
  },
  /** AGT-122: Restore from the page right after a delete (the agent comes back archived). */
  "agents.restore": {
    input: z.object({ slug }).strict(),
    output: z.object({ restored: z.literal(true) }),
  },
  "chat.list": {
    input: z
      .object({
        slug,
        before: z.string().optional(),
        around: z.string().optional(),
        after: z.string().optional(),
        /** With `around`: the window also reaches to this entry, so what they read stays on it. */
        keep: z.string().optional(),
        limit: z.number().int().min(1).max(500),
      })
      .strict(),
    output: z.object({
      entries: z.array(json<PublicEntry>()),
      hasMore: z.boolean(),
      hasNewer: z.boolean(),
      working: z.boolean(),
      deskPending: z.object({ at: z.string(), first: z.boolean() }).nullable(),
      starred: z.array(z.string()),
      read: z.object({ cursor: z.string().nullable(), ahead: z.array(z.string()) }),
      unread: z.object({
        count: z.number().int(),
        firstId: z.string().nullable(),
        firstTs: z.string().nullable(),
      }),
    }),
    tags: ({ slug }) => [`chat:${slug}`],
  },
  "chat.send": {
    input: z
      .object({
        slug,
        clientKey: z.string().regex(/^ck_[a-z0-9]{16}$/),
        text: z
          .string()
          .max(20000)
          .refine((text) => text.trim().length > 0, "Enter a message."),
        attachments: z
          .array(
            z.object({
              type: z.enum(["localFile", "localImage"]),
              path: z.string().min(1),
              name: z.string().min(1).max(300),
              mimeType: z.string().nullable(),
            }),
          )
          .max(20)
          .default([]),
        replyTo: z.string().nullable().default(null),
        /** The chat entry this message replies to; the server derives the task from it. */
        replyEntry: z
          .string()
          .regex(/^c_[0-9]{6,}$/)
          .nullable()
          .default(null),
        /** AGT-437: ignored; a page on an older bundle still sends it. */
        pick: z.unknown().optional(),
      })
      .strict(),
    output: json<PublicEntry>(),
  },
  "chat.ownerProposalReview": {
    input: z
      .object({ slug, entryId: z.string().regex(/^c_[0-9]{6,}$/), revoke: z.boolean() })
      .strict(),
    output: ok,
  },
  "chat.retrySend": {
    input: z.object({ slug, entryId: z.string() }).strict(),
    output: json<PublicEntry>(),
  },
  "chat.markRead": {
    input: z.object({ slug, entryIds: z.array(z.string()).min(1).max(200) }).strict(),
    output: ok,
  },
  "chat.markAllRead": { input: z.object({ slug }).strict(), output: ok },
  "tasks.list": {
    input: z.object({ slug }).strict(),
    output: z.object({ tasks: z.array(json<TaskView>()), maxWorkers: z.number().int() }),
    tags: ({ slug }) => [`tasks:${slug}`],
  },
  /** B-153 (AGT-141): the last step and context size of running workers; `at` buckets time so it refreshes. */
  "tasks.live": {
    input: z
      .object({
        slug,
        refs: z.array(z.string()).max(10),
        at: z.number().int().optional(),
        statusOnly: z.boolean().optional(),
      })
      .strict(),
    output: z.record(
      z.string(),
      z.object({
        step: z.string().nullable(),
        tokens: z.number().nullable(),
        activity: z
          .object({
            phase: z.enum(["working", "running", "quiet", "checking", "retrying"]),
            label: z.string().nullable(),
            detail: z.string().nullable(),
            sig: z.string(),
            shownAt: z.number(),
          })
          .optional(),
      }),
    ),
  },
  "tasks.stop": {
    input: z.object({ slug, task: z.string() }).strict(),
    output: z.object({ state: z.string() }),
  },
  "tasks.close": {
    input: z.object({ slug, task: z.string(), expect: expectWork }).strict(),
    output: z.object({ state: z.string(), kept: z.string().optional() }),
  },
  "tasks.retry": {
    input: z.object({ slug, task: z.string(), expect: expectWork }).strict(),
    output: z.object({ state: z.string() }),
  },
  "tasks.takeBack": { input: z.object({ slug, task: z.string() }).strict(), output: ok },
  // AGT-557: a matter's thread in BB's list («Show in BB») or out of it («Hide from BB»).
  "tasks.matterThread": {
    input: z.object({ slug, task: z.string(), keep: z.boolean() }).strict(),
    output: ok,
  },
  "tasks.matterArchive": {
    input: z.object({ slug, task: z.string(), archived: z.boolean() }).strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), kept: z.string().optional() }),
      z.object({
        ok: z.literal(false),
        newer: z.object({ title: z.string(), threadId: z.string().nullable() }),
      }),
    ]),
  },
  // The user's button on a message the send check stopped.
  "route.sendAnyway": {
    input: z.object({ slug, id: z.string().regex(/^bs_[a-z0-9]{1,16}$/) }).strict(),
    output: z.object({ state: z.string() }),
  },
  "tasks.dismissNeeds": { input: z.object({ slug, task: z.string() }).strict(), output: ok },
  /** AGT-353: a probe run was not relevant: its batch's classifier decision is marked. */
  "tasks.notRelevant": {
    input: z.object({ slug, task: z.string() }).strict(),
    output: z.object({ marked: z.number().int() }),
  },
  /** AGT-442 (D-069): Done on a step card closes it; nothing goes on. */
  "tasks.doneStep": {
    input: z.object({ slug, task: z.string() }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  /** B-152 (AGT-140): hide a step only the user can do until later. */
  "tasks.snoozeStep": {
    input: z
      .object({
        slug,
        task: z.string(),
        hours: z
          .number()
          .int()
          .min(1)
          .max(24 * 14),
      })
      .strict(),
    output: ok,
  },
  "routes.list": {
    input: z.object({ slug }).strict(),
    output: z.object({
      routes: z.array(
        z.object({
          key: z.string(),
          title: z.string(),
          keys: z.array(z.string()),
          count: z.number(),
          lastAt: z.string(),
        }),
      ),
    }),
    tags: ({ slug }) => [`routes:${slug}`],
  },
  "routes.remove": { input: z.object({ slug, key: z.string() }).strict(), output: ok },
  // The agent's Routines screen.
  "routines.list": {
    input: z.object({ slug }).strict(),
    output: z.object({
      zone: z.string(),
      now: z.string(),
      agent: budget,
      all: budget,
      routines: z.array(routineView),
    }),
    tags: ({ slug }) => [`routines:${slug}`, `tasks:${slug}`, "routines"],
  },
  // B-171: routines never turned on, all agents, one block; one click turns the selected on.
  "routines.pending": {
    // B-185: with a slug, only that agent's (its own Routines tab).
    input: z.object({ slug: slug.optional() }).strict(),
    output: z.object({
      items: z.array(
        z.object({
          slug: z.string(),
          agent: z.string(),
          id: z.string(),
          title: z.string(),
          label: z.string(),
          frequent: z.boolean(),
          ...sendRules,
        }),
      ),
    }),
    tags: () => ["routines"],
  },
  // B-185: every agent's routines, grouped by agent (Settings → Agents, Overview).
  "routines.all": {
    input: z.object({}).strict(),
    output: z.object({
      zone: z.string(),
      all: budget,
      groups: z.array(
        z.object({
          slug: z.string(),
          name: z.string(),
          archived: z.boolean(),
          avatar: z
            .union([
              z.object({ kind: z.literal("image"), file: z.string(), v: z.number() }),
              z.object({ kind: z.literal("emoji"), value: z.string() }),
            ])
            .nullable(),
          routines: z.array(routineView),
        }),
      ),
    }),
    tags: () => ["routines"],
  },
  // B-185: the footer of an agent's Routines tab.
  "routines.others": {
    input: z.object({ slug }).strict(),
    output: z.object({ others: z.number().int(), waiting: z.number().int() }),
    tags: () => ["routines"],
  },
  // B-185: a routine of an archived agent moves to a live one, off and unapproved.
  "routines.move": {
    input: z.object({ slug, id: z.string().regex(/^rt_[a-z0-9]{8}$/), to: slug }).strict(),
    output: z.object({ ok: z.boolean(), text: z.string() }),
  },
  // B-171: Apply / Discard on a proposed routine fix.
  "routines.edit": {
    input: z
      .object({
        slug,
        id: z.string().regex(/^rt_[a-z0-9]{8}$/),
        at: z.string().max(40),
        apply: z.boolean(),
      })
      .strict(),
    output: z.object({ ok: z.boolean(), text: z.string() }),
  },
  "routines.turnOnMany": {
    input: z
      .object({
        items: z
          .array(z.object({ slug, id: z.string().regex(/^rt_[a-z0-9]{8}$/) }).strict())
          .min(1)
          .max(50),
      })
      .strict(),
    output: z.object({
      results: z.array(
        z.object({ slug: z.string(), id: z.string(), ok: z.boolean(), text: z.string() }),
      ),
    }),
  },
  // AGT-492 (D-096): Save in a routine row's Edit form; only the changed fields.
  "routines.save": {
    input: z
      .object({
        slug,
        id: z.string().regex(/^rt_[a-z0-9]{8}$/),
        title: z.string().trim().min(1).max(TITLE_MAX).optional(),
        brief: z.string().trim().min(1).max(BRIEF_MAX).optional(),
        when: z
          .discriminatedUnion("type", [
            z
              .object({
                type: z.literal("cron"),
                cron: z.string().min(9).max(120),
                timezone: z.string().min(1).max(64),
              })
              .strict(),
            z
              .object({
                type: z.literal("interval"),
                everyMinutes: z.number().int().min(EVERY_MIN).max(EVERY_MAX),
              })
              .strict(),
            z
              .object({
                type: z.literal("once"),
                at: z.string().min(1).max(40),
                timezone: z.string().min(1).max(64),
              })
              .strict(),
          ])
          .optional(),
      })
      .strict()
      .refine((x) => x.title !== undefined || x.brief !== undefined || x.when !== undefined, {
        message: "Nothing to save.",
      }),
    output: z.discriminatedUnion("ok", [
      z.object({
        ok: z.literal(true),
        next: z.array(z.string()),
        timezone: z.string(),
        changed: z.array(z.string()),
      }),
      z.object({ ok: z.literal(false), code: z.string(), text: z.string() }),
    ]),
  },
  "routines.do": {
    input: z
      .object({
        slug,
        id: z.string().regex(/^rt_[a-z0-9]{8}$/),
        action: z.enum(["pause", "resume", "delete", "run"]),
      })
      .strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), state: z.string(), note: z.string().nullable() }),
      z.object({ ok: z.literal(false), code: z.string(), text: z.string() }),
    ]),
  },
  "files.read": {
    input: z.object({ slug, file }).strict(),
    output: z.object({ content: z.string(), sha256: z.string() }),
    tags: ({ slug }) => [`chat:${slug}`],
  },
  "files.write": {
    input: z
      .object({
        slug,
        file: writableFile,
        content: z.string().max(FILE_LIMITS.identity),
        expectedSha256: z.string(),
      })
      .strict(),
    output: z.union([
      z.object({ sha256: z.string() }),
      z.object({ conflict: z.literal(true), currentSha256: z.string() }),
    ]),
  },
  "agent.reset": {
    input: z.object({ slug }).strict(),
    output: z.object({ cleared: z.boolean(), reason: z.string().optional() }),
  },
  "frontdesk.retry": {
    // B-013 L1: the notice whose Retry was pressed; its turn's message is resent.
    input: z.object({ slug, notice: z.string().min(1).max(80).optional() }).strict(),
    output: ok,
  },
  "frontdesk.thread": {
    input: z.object({ slug, purpose: z.enum(["diagnostics", "interaction"]) }).strict(),
    output: z.object({ threadId: z.string().nullable() }),
  },
  // AGT-344: a folder chip opens in Finder on the plugin's host (path from the stored entry).
  "files.openFolder": {
    input: z
      .object({ slug, entry: z.string().regex(/^c_\d{6}$/), path: z.string().min(1).max(4096) })
      .strict(),
    output: z.object({ opened: z.boolean(), why: z.string().optional() }),
  },
  "stars.set": {
    input: z.object({ slug, key: z.string().regex(/^e:c_\d{6}$/), starred: z.boolean() }).strict(),
    output: ok,
  },
  // Thread and project bindings.
  "bindings.forThreads": {
    input: z.object({ keys: z.array(z.string()).max(500) }).strict(),
    output: z.record(z.string(), json<Awaited<ReturnType<typeof forThreads>>[string]>()),
    keyTags: () => ["agents"],
  },
  "bindings.setThread": {
    input: z.object({ threadId: z.string(), agent: slug.nullable() }).strict(),
    output: ok,
  },
  "bindings.listForAgent": {
    input: z.object({ slug }).strict(),
    output: json<Awaited<ReturnType<typeof listForAgent>>>(),
    tags: () => ["agents"],
  },
  /** AGT-627: all agents' threads; `at` buckets time, BB's thread updates send no signal. */
  "threads.all": {
    input: z.object({ at: z.number().int() }).strict(),
    output: json<Awaited<ReturnType<typeof listAllThreads>>>(),
    tags: () => ["agents"],
  },
  "workers.setShown": {
    input: z.object({ on: z.boolean() }).strict(),
    output: json<{ on: boolean }>(),
    tags: () => ["agents"],
  },
  "bindings.setProject": {
    input: z
      .object({
        projectId: z.string(),
        agent: slug.nullable(),
        bindExisting: z.boolean().optional(),
      })
      .strict(),
    output: z.object({ ok: z.literal(true), bound: z.number() }),
  },
  "threads.searchBindable": {
    input: z.object({ query: z.string().trim().min(1).max(200) }).strict(),
    output: z.object({
      threads: z.array(
        z.object({
          threadId: z.string(),
          title: z.string(),
          project: z.string(),
          boundTo: z.string().nullable(),
        }),
      ),
    }),
  },
  "stars.list": {
    input: z.object({ slug }).strict(),
    output: z.object({ items: z.array(json<ReturnType<typeof starsList>[number]>()) }),
    tags: ({ slug }) => [`stars:${slug}`, `chat:${slug}`],
  },
  /** AGT-627: all agents' stars. */
  "stars.all": {
    input: z.null(),
    output: json<ReturnType<typeof allStars>>(),
    tags: () => ["agents"],
  },
  "artifacts.list": {
    input: z.object({ slug }).strict(),
    output: z.object({ items: z.array(json<ReturnType<typeof artifactsList>[number]>()) }),
    tags: ({ slug }) => [`artifacts:${slug}`, `chat:${slug}`],
  },
  "artifacts.pin": {
    input: z.object({ slug, id: z.string(), pinned: z.boolean() }).strict(),
    output: z.object({ copied: z.boolean().optional(), reason: z.string().optional() }),
  },
  "memory.status": {
    input: z.null(),
    output: z.object({
      state: z.enum(["off", "ok", "down"]),
      downSince: z.string().nullable(),
      reason: z.string().nullable(),
      pending: z.number(),
      failed: z.number(),
    }),
    tags: () => ["memory"],
  },
  "memory.flush": {
    input: z.null(),
    output: z.object({
      state: z.enum(["off", "ok", "down"]),
      sent: z.number(),
      pending: z.number(),
    }),
  },
  "notes.list": {
    input: z.object({ slug }).strict(),
    output: json<NotesView>(),
    tags: ({ slug }) => [`notes:${slug}`],
  },
  "notes.save": {
    input: z
      .object({
        slug,
        id: z.string().optional(),
        text: z.string().trim().min(1).max(500),
        kind: z.enum(["preference", "decision", "state", "method"]).optional(),
      })
      .strict(),
    output: json<Note>(),
  },
  "notes.remove": { input: z.object({ slug, id: z.string() }).strict(), output: ok },
  "notes.clearWorking": { input: z.object({ slug }).strict(), output: ok },
  "boardCard.preview": {
    input: z.object({ key: z.string().regex(CARD_KEY) }).strict(),
    output: z.object({
      card: z
        .object({
          key: z.string(),
          title: z.string(),
          description: z.string(),
          decision: z.string().nullable(),
          status: z.string(),
          priority: z.string(),
          labels: z.array(z.string()),
          version: z.string().nullable(),
          size: z.string().nullable(),
          done: z.number(),
          total: z.number(),
        })
        .nullable(),
    }),
  },
  "vis.source": {
    input: z.object({ slug, id: z.string().regex(VIS_ID) }).strict(),
    output: z.object({ html: z.string() }),
  },
  "workerDefault.get": {
    input: z.null(),
    output: workerDefault.extend({
      primaryHostId: z.string().nullable(),
      shipped: workerDefault,
      summary: z.string(),
      /** What a task with no pick would run on now; null when nothing resolves. */
      effective: z
        .object({
          provider: z.string(),
          model: z.string(),
          label: z.string(),
          reasoning: z.string(),
        })
        .nullable(),
      /** Why the saved default does not resolve now; the picker then shows BB's pick. */
      effectiveError: z.string().nullable(),
    }),
    tags: () => ["workerDefault"],
  },
  "workerDefault.set": {
    input: workerDefault.partial().strict(),
    output: workerDefault,
  },
  doctor: {
    input: z.null(),
    output: z.object({
      agents: z.array(
        z.object({ slug: z.string(), frontDesk: z.string(), notes: z.array(z.string()) }),
      ),
    }),
  },
});

export type RpcContract = typeof rpcContract;
