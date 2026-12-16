// Migration to schema 2. Runs on plugin start, per agent folder,
// inside the agent's queue. Each step is skipped when its target exists, so a
// second run changes nothing. IDENTITY.md and MEMORY.md are only read.

import { addArtifactsFromEntry } from "./artifacts.ts";
import { notesFromMemory } from "./notes.ts";
import { emptyFrontDesk, type Store } from "./store.ts";
import type { AgentJson, WorkerModel } from "./types.ts";

export interface MigrationOptions {
  /** Hindsight configured (address on the tailnet). */
  hindsightConfigured: boolean;
  /** AGT-310: the plugin's front-desk provider, for a desk model stored without one. */
  frontDeskProvider?: string;
  /** AGT-308: the old per-agent limits setting ("slug=n, …"), copied once. */
  maxWorkersByAgent?: string;
}

/**
 * AGT-310: the agent's worker model, once, from its front-desk model. undefined
 * when no provider is known (left unset: retried at the next start). Pure.
 */
export function workerModelFrom(
  a: Pick<AgentJson, "model" | "frontDesk">,
  frontDeskProvider: string,
): WorkerModel | null | undefined {
  if (!a.model) return null;
  const provider =
    a.model.provider?.trim() || frontDeskProvider.trim() || a.frontDesk.provider?.trim() || "";
  if (!provider) return undefined;
  return { provider, model: a.model.model, reasoning: a.model.reasoning };
}

export async function migrateAll(store: Store, opts: MigrationOptions): Promise<string[]> {
  const notes: string[] = [];
  if (!(await store.sectionsFileExists())) {
    store.sections = { schema: 1, sections: [] };
    await store.saveSections();
    notes.push("created sections.json");
  }
  // order: rank by createdAt among all agents (step 1).
  const ranked = store
    .slugs()
    .map((s) => store.require(s).agent)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .map((a) => a.slug);
  for (const slug of store.slugs()) {
    const done = await store.run(slug, () =>
      migrateAgent(store, slug, ranked.indexOf(slug) + 1, opts),
    );
    if (done.length) notes.push(`${slug}: ${done.join(", ")}`);
  }
  // R10: an agent whose files cannot be read is skipped, never guessed.
  for (const slug of store.unreadable) notes.push(`${slug}: skipped (agent files unreadable)`);
  return notes;
}

export async function migrateAgent(
  store: Store,
  slug: string,
  rank: number,
  opts: MigrationOptions,
): Promise<string[]> {
  const record = store.require(slug);
  const a = record.agent;
  const done: string[] = [];
  // R13: only an older file is migrated; a newer one is never downgraded (Store.load skips it).
  if (typeof a.schema !== "number" || a.schema < 2) {
    const sync = a.archivedAt === null && !slug.startsWith("sandbox");
    a.sectionId = a.sectionId ?? null;
    a.order = typeof a.order === "number" ? a.order : rank;
    a.avatar = a.avatar ?? null;
    a.model = a.model ?? null;
    a.hindsightTags = Array.isArray(a.hindsightTags) ? a.hindsightTags : [];
    a.hindsightSync = typeof a.hindsightSync === "boolean" ? a.hindsightSync : sync;
    // A live dispatcher session still advertises the old agents_remember
    // shape; rebuild it before its next message (implementation note).
    a.seedDirty = a.frontDesk.threadId !== null;
    a.frontDesk = { ...emptyFrontDesk(), ...a.frontDesk, turnEntryId: null, turnPick: null };
    a.schema = 2;
    await store.saveAgent(slug);
    done.push("agent.json schema 2");
  }
  // AGT-310: the worker model starts as the agent's desk model; never overwritten.
  if (a.workerModel === undefined) {
    const wm = workerModelFrom(a, opts.frontDeskProvider ?? "");
    if (wm === undefined) done.push("workerModel left unset (no provider known)");
    else {
      a.workerModel = wm;
      await store.saveAgent(slug);
      done.push(`workerModel ${wm ? `${wm.provider}/${wm.model}` : "plugin default"}`);
    }
  }
  // AGT-308: the per-agent worker limit moves from the plugin setting into the
  // agent, once; a value already set is never overwritten.
  if (a.maxWorkers === undefined) {
    a.maxWorkers = limitFromSetting(opts.maxWorkersByAgent ?? "", slug);
    await store.saveAgent(slug);
    done.push(`maxWorkers ${a.maxWorkers ?? "plugin default"}`);
  }
  if (!(await store.exists(slug, "notes.json"))) {
    const memory = await store.readFileText(slug, "memory");
    const sending = opts.hindsightConfigured && a.hindsightSync;
    record.notes = {
      schema: 1,
      notes: notesFromMemory(memory, sending, a.createdAt),
      retractions: [],
    };
    await store.saveNotes(slug);
    done.push(`notes.json (${record.notes.notes.length} notes)`);
  }
  if (!(await store.exists(slug, "artifacts.json"))) {
    record.artifacts = { schema: 1, items: [] };
    for (const e of store.view(slug)) {
      if (e.kind === "task" && (e.event === "result" || e.event === "review"))
        addArtifactsFromEntry(record.artifacts, e);
    }
    await store.saveArtifacts(slug);
    done.push(`artifacts.json (${record.artifacts.items.length} items)`);
  }
  // Added after schema 2 shipped, so checked on its own.
  if (a.pendingRoute === undefined) {
    a.pendingRoute = null;
    await store.saveAgent(slug);
    done.push("pendingRoute");
  }
  // Preserve any nonempty legacy data in other installations, without using it for routing.
  const legacy = a as typeof a & { areas?: unknown; board?: unknown };
  if (Object.hasOwn(legacy, "board")) {
    delete legacy.board;
    await store.saveAgent(slug);
    done.push("retired board setting");
  }
  // AGT-437: the composer no longer overrides the front desk; erase a kept pick, copy nothing.
  const kept = a as typeof a & { pick?: unknown };
  if (Object.hasOwn(kept, "pick")) {
    delete kept.pick;
    await store.saveAgent(slug);
    done.push("retired composer pick");
  }
  // AGT-558 (D-124): an "explicit" without a recorded choice. Continuations used to relabel
  // inherited models; work that never finished a turn was really started on that model.
  let relabelled = 0;
  for (const t of record.tasks.tasks) {
    if (t.modelSource !== "explicit" || t.pick || t.workerModelPin || t.strictModel) continue;
    if (t.workingModel) t.modelSource = "agent";
    else t.workerModelPin = { provider: t.provider, model: t.model, reasoning: t.reasoning ?? "" };
    relabelled += 1;
  }
  if (relabelled) {
    await store.saveTasks(slug);
    done.push(`model source of ${relabelled} task(s)`);
  }
  if (Array.isArray(legacy.areas) && legacy.areas.length === 0) {
    delete legacy.areas;
    await store.saveAgent(slug);
    done.push("retired empty topic keys");
  }
  // Talk switches, on by default.
  if (a.mayAsk === undefined || a.mayBeAsked === undefined) {
    a.mayAsk = a.mayAsk ?? true;
    a.mayBeAsked = a.mayBeAsked ?? true;
    await store.saveAgent(slug);
    done.push("talk switches");
  }
  if (!(await store.exists(slug, "routes.json"))) {
    record.routes = { schema: 1, routes: [] };
    await store.saveRoutes(slug);
    done.push("routes.json");
  }
  if (!(await store.exists(slug, "starred.json"))) {
    record.starred = { schema: 1, items: [] };
    await store.saveStarred(slug);
    done.push("starred.json");
  }
  // State files that did not parse were moved aside while loading; say so where the user looks.
  for (const aside of store.quarantined) {
    if (!aside.startsWith(`${store.dir(slug)}/`)) continue;
    const name = aside.split("/").pop() ?? aside;
    await store.append(slug, {
      kind: "notice",
      level: "error",
      text: `A file of this agent could not be read and was kept aside as ${name}; it started empty. \`bb agents doctor\` lists such files.`,
      eventKey: `state-quarantine:${aside}`,
    });
  }
  // Routines: a new optional file. A live front desk
  // is rebuilt once before its next message so it gets the routine tools.
  if (!(await store.exists(slug, "routines.json"))) {
    const aside = record.routinesQuarantined ?? null;
    await store.saveRoutines(slug);
    if (aside) {
      record.routinesQuarantined = null;
      await store.append(slug, {
        kind: "notice",
        level: "error",
        text: `The routines file could not be read and was kept aside (${aside.split("/").pop()}); no routine runs until they are made again.`,
        eventKey: `routines-quarantine:${aside}`,
      });
      done.push("routines.json quarantined");
    } else {
      if (a.frontDesk.threadId !== null && !a.seedDirty) {
        a.seedDirty = true;
        await store.saveAgent(slug);
      }
      done.push("routines.json");
    }
  }
  return done;
}

/** AGT-308: an agent's entry in the old "slug=n, …" setting (1–10), else null. Pure. */
export function limitFromSetting(setting: string, slug: string): number | null {
  for (const part of setting.split(",")) {
    const m = /^\s*([\w.-]+)\s*=\s*(\d+)\s*$/.exec(part);
    if (!m || m[1] !== slug) continue;
    const n = Number(m[2]);
    if (n >= 1 && n <= 10) return n;
  }
  return null;
}
