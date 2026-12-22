// AGT-260: `bb agents doctor`, a setup check a user runs and pastes back to the
// plugin's author when an agent does not answer. It prints facts about the
// install only: versions, providers and models, settings that decide the
// front desk, folders, each agent's front-desk state and the plugin's recent
// warnings. Never message text, agent names, notes or ids of the user's
// threads; the home folder is written as ~ and long ids are masked.

import { constants } from "node:fs";
import { access, cp, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { accessView, bookOf, syncAccess } from "./accessRuntime.ts";
import { saveBindingsQueued } from "./bindings.ts";
import { DESK_START_MS, deadSession } from "./deskWatch.ts";
import { hookLeftovers, removeCommand, removeHookEntry } from "./hookCleanup.ts";
import { pushState } from "./notifyLevel.ts";
import { availablePluginSkills } from "./pluginSkills.ts";
import { probeJams } from "./probes.ts";
import { ALL_PLUGIN_SKILLS, httpStatus, type Runtime } from "./runtime.ts";

export interface DoctorProvider {
  id: string;
  available: boolean;
  models: number | null;
  defaultModel: string | null;
  permissionModes: readonly string[] | null;
}

export interface DoctorAgent {
  /** A1, A2…: position only, never the name. */
  label: string;
  archived: boolean;
  preset: boolean;
  deskProvider: string | null;
  hasDesk: boolean;
  deskStatus: string | null;
  turn: { delivery: string; ageMin: number } | null;
  held: number;
  running: number;
  lastError: string | null;
  /** The desk's thread is gone from BB (404, archived or deleted). */
  deskMissing: boolean;
  /** Chat record numbers used by more than one line in chat.jsonl. */
  duplicateIds: number;
  /** chat.jsonl lines that did not parse at load. */
  brokenLines: number;
  /** Running work whose thread is gone or failed. */
  stalled: number;
  /** The last front-desk error says the provider is not signed in. */
  signedOut: boolean;
}

export interface DoctorFacts {
  pluginVersion: string | null;
  platform: string;
  runtime: string;
  personalProject: boolean;
  primaryHost: boolean;
  /** AGT-406: BB refused the plugin's push level on its threads (last error). */
  pushLevelError?: string | null;
  /** AGT-529: declared plugin skills missing on disk (skills/<id>/SKILL.md). */
  missingPluginSkills?: string[];
  providers: DoctorProvider[] | { error: string };
  desk: {
    provider: string;
    model: string;
    reasoning: string;
    permissionMode: string;
    fromSettings: boolean;
    error: string | null;
  };
  worker: { provider: string; model: string; permissionMode: string };
  memory: string;
  agentsRoot: { path: string; exists: boolean; writable: boolean };
  agents: DoctorAgent[];
  bindings: { threads: number; missing: number };
  /** AGT-568: probes whose new messages have waited over 10 minutes for a run that cannot start. */
  probeJams?: number;
  /** AGT-324: leftovers of the removed protect hook in ~/.claude (0.5.13–0.5.18). */
  /** AGT-334: the removed protect hook: its settings entry, and its files (reported, never removed). */
  hookLeftovers: {
    found: boolean;
    unreadable: boolean;
    files?: Array<{ path: string; type: string; note: string; command: string }>;
  };
  /** AGT-331: per-agent access files (counts only: no names or paths). */
  access?: {
    ok: number;
    missing: number;
    invalid: number;
    noFolder: number;
    /** AGT-331 v3.3: files there but not readable (path redacted, error code). */
    unreadable?: number;
    unreadableFiles?: { path: string; why: string }[];
    /** AGT-338: agents whose last folder move used the snapshot or was held. */
    moves?: { agent: string; how: "snapshot" | "held"; from: string; why?: string }[];
  };
  logTail: string[];
}

/** Home folder → ~, BB ids and long tokens masked, so the report can be pasted anywhere. */
export function redact(text: string, home = homedir()): string {
  let s = text;
  if (home && home.length > 1) s = s.split(home).join("~");
  return s
    .replace(/\/Users\/[^/\s"']+/g, "~")
    .replace(/\/home\/[^/\s"']+/g, "~")
    .replace(/C:\\Users\\[^\\\s"']+/gi, "~")
    .replace(/\b(thr|proj|env|host|msg|pint|t|att|n|rt)_[a-z0-9]{6,}\b/gi, "$1_…")
    .replace(/\/Volumes\/[^/\s"']+/g, "/Volumes/…")
    .replace(/\b(token|key|secret|password|auth)=[^&\s"']+/gi, "$1=…")
    .replace(/[A-Za-z0-9_-]{32,}/g, "…")
    .replace(/\b(sk|pk|ghp|gho|xox[abp])[-_][A-Za-z0-9_-]{8,}/g, "…")
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<email>")
    .replace(/\+?\d[\d ()-]{8,}\d/g, "<number>");
}

/**
 * AGT-260 (Security, medium): agent slugs and names may be clients' names.
 * Each one known to the store becomes its label (A1, A2…) in the report.
 */
export function redactNames(text: string, names: ReadonlyArray<[string, string]>): string {
  let s = text;
  // Longest first, so a name never leaves part of a longer one behind.
  for (const [name, label] of [...names].sort((a, b) => b[0].length - a[0].length)) {
    if (name.trim().length < 2) continue;
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    s = s.replace(new RegExp(`(?<![\\p{L}\\p{N}_-])${esc}(?![\\p{L}\\p{N}_-])`, "giu"), label);
  }
  return s;
}

const yes = (b: boolean) => (b ? "yes" : "NO");

export function doctorText(f: DoctorFacts): string {
  const out: string[] = [];
  const problems: string[] = [];
  out.push("Agents plugin doctor (no message text, names or personal paths)");
  out.push(`plugin ${f.pluginVersion ?? "unknown"} · ${f.platform} · ${f.runtime}`);
  out.push(`personal project: ${yes(f.personalProject)} · primary host: ${yes(f.primaryHost)}`);
  if (!f.personalProject) problems.push("BB has no Personal project: agents cannot start.");
  if (!f.primaryHost) problems.push("BB reports no primary host: agents cannot start.");
  if (f.pushLevelError)
    problems.push(
      `BB refused the push level of an agent thread (${f.pushLevelError}): BB may push every finished turn of it.`,
    );
  if (f.missingPluginSkills?.length)
    problems.push(
      `Plugin skills missing on disk (${f.missingPluginSkills.join(", ")}): reload or reinstall the plugin.`,
    );
  out.push("");
  out.push("Providers:");
  if ("error" in f.providers) {
    out.push(`  could not be read: ${f.providers.error}`);
    problems.push("The provider list could not be read.");
  } else {
    if (!f.providers.length) problems.push("No model provider is installed.");
    for (const p of f.providers)
      out.push(
        `  ${p.id}: ${p.available ? "available" : "NOT available"}${p.models !== null ? ` · ${p.models} models` : ""}${p.defaultModel ? ` · default ${p.defaultModel}` : ""}${p.permissionModes ? ` · modes ${p.permissionModes.join("/")}` : ""}`,
      );
    const desk = f.providers.find((p) => p.id === f.desk.provider);
    if (f.desk.provider && !desk)
      problems.push(`The front-desk provider "${f.desk.provider}" is not installed.`);
    else if (desk && !desk.available)
      problems.push(`The front-desk provider "${f.desk.provider}" is not available (signed out?).`);
  }
  out.push("");
  out.push(
    `Front desk: ${f.desk.provider || "(none)"} / ${f.desk.model || "(none)"} / ${f.desk.reasoning || "default"} · ${f.desk.permissionMode} · ${f.desk.fromSettings ? "set in settings" : "picked by BB"}`,
  );
  if (f.desk.error) {
    out.push(`  error: ${f.desk.error}`);
    problems.push(`Front-desk model: ${f.desk.error}`);
  }
  out.push(
    `Workers: ${f.worker.provider || "BB picks"} / ${f.worker.model || "default"} · ${f.worker.permissionMode}`,
  );
  out.push(`Shared memory: ${f.memory}`);
  out.push(
    `Agents folder: ${f.agentsRoot.path} · exists ${yes(f.agentsRoot.exists)} · writable ${yes(f.agentsRoot.writable)}`,
  );
  if (!f.agentsRoot.exists || !f.agentsRoot.writable)
    problems.push("The agents folder is missing or not writable.");
  out.push("");
  out.push(`Agents: ${f.agents.length}`);
  for (const a of f.agents) {
    const turn = a.turn ? ` · open turn: ${a.turn.delivery}, ${a.turn.ageMin} min` : "";
    out.push(
      `  ${a.label}${a.preset ? " (first agent)" : ""}${a.archived ? " archived" : ""}: desk ${a.hasDesk ? (a.deskStatus ?? "unknown") : "not started"}${a.deskProvider ? ` on ${a.deskProvider}` : ""}${turn} · held ${a.held} · work running ${a.running}`,
    );
    if (a.lastError) out.push(`    last error: ${a.lastError}`);
    if (a.deskMissing)
      problems.push(
        `${a.label}: its front-desk session is gone; \`bb agents doctor --fix\` starts a new one with the next message.`,
      );
    if (a.duplicateIds)
      problems.push(
        `${a.label}: ${a.duplicateIds} chat record number(s) used twice (two plugin copies wrote at once).`,
      );
    if (a.brokenLines)
      problems.push(`${a.label}: ${a.brokenLines} chat line(s) could not be read.`);
    if (a.stalled)
      problems.push(
        `${a.label}: ${a.stalled} running work item(s) whose thread is gone or failed.`,
      );
    if (a.signedOut)
      problems.push(
        `${a.label}: the provider is not signed in. Sign in from BB Settings → Providers, then press Retry in the chat.`,
      );
    if (a.turn && a.turn.ageMin * 60_000 >= DESK_START_MS && a.turn.delivery !== "sent")
      problems.push(
        `${a.label}: a message was handed over ${a.turn.ageMin} min ago and no turn started.`,
      );
  }
  out.push(
    `Thread bindings: ${f.bindings.threads} · to threads that are gone: ${f.bindings.missing}`,
  );
  if (f.probeJams !== undefined) {
    out.push(`Probes that cannot start a run for over 10 min: ${f.probeJams}`);
    if (f.probeJams)
      problems.push(
        `${f.probeJams} probe(s) cannot start their run; the reason is in the agent's chat and on its Routines screen. They try again every 15 min.`,
      );
  }
  out.push(
    `protect hook leftovers in ~/.claude: ${f.hookLeftovers.found ? "settings entry found (fix: doctor --fix removes the entry only)" : "no settings entry"}${f.hookLeftovers.unreadable ? " · settings.json skipped (not JSON, a link that leads nowhere or not a plain file; left untouched)" : ""}`,
  );
  // AGT-334: files are reported with the command to remove them; the plugin never does.
  for (const l of f.hookLeftovers.files ?? [])
    out.push(`  left in place: ${l.path} (${l.type}): ${l.note}. To remove: ${l.command}`);
  if (f.access) {
    out.push(
      `access files: ${f.access.ok} ok · ${f.access.missing} missing${f.access.missing ? " (fix: doctor --fix)" : ""} · ${f.access.invalid} not JSON${f.access.invalid ? " (left as is; `bb agents access <slug> list` names the file)" : ""} · ${f.access.unreadable ?? 0} unreadable · ${f.access.noFolder} without a folder yet`,
    );
    for (const u of f.access.unreadableFiles ?? [])
      out.push(`  unreadable: ${u.path} (${u.why}); left as is, never replaced`);
    // AGT-338 (D-031): how the last folder move carried the file.
    for (const m of f.access.moves ?? [])
      out.push(
        m.how === "snapshot"
          ? `  ${m.agent} access restored from the plugin's last copy; hand edits to ${m.from} after that copy are not in it; ${m.from} left as is`
          : heldLine(m),
      );
  }
  out.push("");
  out.push(`Recent plugin warnings (${f.logTail.length}):`);
  for (const l of f.logTail) out.push(`  ${l}`);
  out.push("");
  out.push(problems.length ? "Problems found:" : "No problem found in the setup.");
  for (const p of problems) out.push(`  - ${p}`);
  return redact(out.join("\n"));
}

/**
 * AGT-340 (Security, 0.5.20 low): the held line shows the recorded reason and never
 * tells the user to delete A: A holds the agent's rules. Only an unreadable A gets
 * a fix, and the fix is to make it readable.
 */
export function heldLine(m: {
  agent: string;
  from: string;
  why?: string | null | undefined;
}): string {
  const why = m.why?.trim() || null;
  const unreadable = !!why && !/^(copy failed|no plan)\b/.test(why);
  return `  ${m.agent} access held${why ? ` (${why})` : ""}: new folders run without this file; ${m.from} is left as is and keeps the agent's rules, do not delete it${unreadable ? `; fix: make ${m.from} readable` : ""}`;
}

export async function pluginVersion(): Promise<string | null> {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const p of [join(here, "..", "package.json"), join(here, "package.json")]) {
    try {
      const j = JSON.parse(await readFile(p, "utf8")) as { name?: string; version?: string };
      if (j.name === "bb-plugin-agents" && j.version) return j.version;
    } catch {}
  }
  return null;
}

/** Warning and error lines of the plugin's own log, newest last, redacted. */
export async function logTail(file: string, n = 15): Promise<string[]> {
  let text: string;
  try {
    const st = await stat(file);
    const fh = await readFile(file);
    text = fh.subarray(Math.max(0, st.size - 400_000)).toString("utf8");
  } catch {
    return [];
  }
  const rows: string[] = [];
  for (const line of text.split("\n")) {
    try {
      const r = JSON.parse(line) as { ts?: number; level?: string; message?: string };
      if (r.level !== "warn" && r.level !== "error") continue;
      const when = typeof r.ts === "number" ? new Date(r.ts).toISOString().slice(0, 16) : "";
      rows.push(`${when} ${r.level} ${redact(String(r.message ?? "")).slice(0, 240)}`);
    } catch {}
  }
  return rows.slice(-n);
}

export async function doctorFacts(
  rt: Runtime,
  logFile?: string,
  home = homedir(),
): Promise<DoctorFacts> {
  await rt.ensureContext().catch(() => undefined);
  let providers: DoctorFacts["providers"];
  try {
    const list = await rt.sdk.providers.list();
    providers = [];
    for (const p of list) {
      let models: number | null = null;
      let def: string | null = null;
      if (p.available && rt.primaryHostId) {
        const cat = await rt.sdk.providers
          .models({ hostId: rt.primaryHostId, providerId: p.id, preferCached: true })
          .catch(() => null);
        if (cat) {
          models = cat.models.length;
          def = (cat.models.find((m) => m.isDefault) ?? cat.models[0])?.model ?? null;
        }
      }
      providers.push({
        id: p.id,
        available: !!p.available,
        models,
        defaultModel: def,
        permissionModes: p.capabilities?.permissionModes ?? null,
      });
    }
  } catch (err) {
    providers = { error: redact(err instanceof Error ? err.message : String(err)) };
  }
  const s = rt.settings;
  const root = rt.store.root;
  const exists = await stat(root).then(
    (x) => x.isDirectory(),
    () => false,
  );
  const writable = exists
    ? await access(root, constants.W_OK).then(
        () => true,
        () => false,
      )
    : false;
  const agents: DoctorAgent[] = [];
  // Slugs and names → A1, A2… in every line taken from logs or notices.
  const names: Array<[string, string]> = [];
  rt.store.slugs().forEach((slug, k) => {
    names.push([slug, `A${k + 1}`]);
    const n = rt.store.get(slug)?.agent.name;
    if (n) names.push([n, `A${k + 1}`]);
  });
  let i = 0;
  for (const slug of rt.store.slugs()) {
    i += 1;
    const rec = rt.store.require(slug);
    const fd = rec.agent.frontDesk;
    const deskStatus = fd.threadId ? await threadState(rt, fd.threadId) : null;
    const view = rt.store.view(slug);
    const turnEntry = fd.turnEntryId ? rt.store.entry(slug, fd.turnEntryId) : undefined;
    const turn =
      turnEntry?.kind === "user"
        ? {
            delivery: turnEntry.delivery,
            ageMin: Math.floor(
              (Date.now() - Date.parse(turnEntry.sentAt ?? turnEntry.ts)) / 60_000,
            ),
          }
        : null;
    const lastErr = [...view].reverse().find((e) => e.kind === "notice" && e.level === "error");
    let stalled = 0;
    for (const t of rec.tasks.tasks) {
      if ((t.state !== "running" && t.state !== "starting") || !t.threadId) continue;
      const st = await threadState(rt, t.threadId);
      if (st === "gone" || st === "error") stalled += 1;
    }
    agents.push({
      label: `A${i}`,
      archived: !!rec.agent.archivedAt,
      preset: rec.agent.name === "Floquet",
      deskProvider: fd.threadId ? fd.provider || null : null,
      hasDesk: !!fd.threadId,
      deskStatus,
      turn,
      held: view.filter((e) => e.kind === "user" && e.held === true && e.delivery === "queued")
        .length,
      running: rec.tasks.tasks.filter((t) => t.state === "running" || t.state === "starting")
        .length,
      // Notices are the plugin's own sentences; an error inside one is redacted.
      lastError:
        lastErr?.kind === "notice" ? redactNames(redact(lastErr.text), names).slice(0, 200) : null,
      deskMissing: deskStatus === "gone",
      duplicateIds: await duplicateIds(join(rt.store.dir(slug), "chat.jsonl")),
      brokenLines: rt.store.skippedBySlug.get(slug) ?? 0,
      stalled,
      signedOut: lastErr?.kind === "notice" && deadSession(lastErr.text) === "login",
    });
  }
  const bbRoot = join(
    homedir(),
    ".bb",
    "plugins",
    rt.bb.pluginId || "agents",
    "logs",
    "plugin.log",
  );
  let missing = 0;
  const bound = Object.keys(rt.store.bindings.threads);
  for (const id of bound) if ((await threadState(rt, id)) === "gone") missing += 1;
  const left = hookLeftovers(home);
  const accessCounts = {
    ok: 0,
    missing: 0,
    invalid: 0,
    noFolder: 0,
    unreadable: 0,
    unreadableFiles: [] as { path: string; why: string }[],
    moves: [] as { agent: string; how: "snapshot" | "held"; from: string; why?: string }[],
  };
  for (const slug of rt.store.slugs()) {
    const a = rt.store.get(slug)?.agent;
    if (!a || a.archivedAt || a.deletedAt) continue;
    const v = accessView(rt, slug);
    const mv = bookOf(rt, slug).book.lastMove;
    if (mv && (mv.how === "snapshot" || mv.how === "held"))
      accessCounts.moves.push({
        agent: `A${accessCounts.moves.length + 1}`,
        how: mv.how,
        from: redact(mv.from, home),
        ...(mv.why ? { why: mv.why } : {}),
      });
    if (v.state === "ok") accessCounts.ok += 1;
    else if (v.state === "missing") accessCounts.missing += 1;
    else if (v.state === "invalid") accessCounts.invalid += 1;
    else if (v.state === "unreadable") {
      accessCounts.unreadable += 1;
      accessCounts.unreadableFiles.push({
        path: redact(v.file ?? "", home),
        why: v.why ?? "error",
      });
    } else accessCounts.noFolder += 1;
  }
  return {
    pluginVersion: await pluginVersion(),
    platform: `${process.platform}-${process.arch}`,
    runtime: typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`,
    personalProject: !!rt.personalProjectId,
    primaryHost: !!rt.primaryHostId,
    pushLevelError: pushState(rt).error ? redact(pushState(rt).error as string) : null,
    missingPluginSkills: availablePluginSkills(ALL_PLUGIN_SKILLS, rt.resolveSkillsDir()).missing,
    providers,
    desk: {
      provider: s.frontDeskProvider,
      model: s.frontDeskModel,
      reasoning: s.frontDeskReasoning,
      permissionMode: s.frontDeskPermissionMode,
      fromSettings: rt.deskFromSettings,
      error: rt.deskError ? redact(rt.deskError) : null,
    },
    worker: {
      provider: s.defaultWorkerProvider,
      model: s.defaultWorkerModel,
      permissionMode: s.workerPermissionMode,
    },
    memory: rt.memory?.status().state ?? "off",
    agentsRoot: { path: redact(root), exists, writable },
    agents,
    bindings: { threads: bound.length, missing },
    probeJams: probeJams(rt),
    hookLeftovers: {
      found: left.entry,
      unreadable: left.skip !== null,
      files: left.leftovers.map((l) => ({
        path: redact(l.path, home),
        type: l.type,
        note: l.note,
        command: redact(removeCommand(l), home),
      })),
    },
    access: accessCounts,
    logTail: (await logTail(logFile ?? bbRoot)).map((l) => redactNames(l, names)),
  };
}

/** BB's status of a thread, or "gone" (404, archived, deleted), or "unreadable". */
async function threadState(rt: Runtime, threadId: string): Promise<string> {
  try {
    const t = await rt.sdk.threads.get({ threadId });
    if (t.archivedAt || t.deletedAt) return "gone";
    return String(t.status);
  } catch (err) {
    // Only a 404 is proof (Security, low): an outage must not drop a live desk.
    return httpStatus(err) === 404 ? "gone" : "unreadable";
  }
}

/** Record numbers used by more than one line of a chat log. */
export async function duplicateIds(file: string): Promise<number> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return 0;
  }
  const seen = new Map<string, number>();
  for (const line of text.split("\n")) {
    const m = /"id":"(c_\d+)"/.exec(line);
    if (m?.[1]) seen.set(m[1], (seen.get(m[1]) ?? 0) + 1);
  }
  let n = 0;
  for (const c of seen.values()) if (c > 1) n += 1;
  return n;
}

/**
 * `bb agents doctor --fix`: what can be repaired safely while the plugin runs.
 * A front desk whose thread is gone is dropped (a new one starts with the next
 * message), and every agent's files are written again from the running
 * plugin's memory, which wins over a disk another process changed (AGT-260).
 * Chat logs are append-only and left as they are.
 */
export async function doctorFix(rt: Runtime, home = homedir()): Promise<string[]> {
  const done: string[] = [];
  // A copy of every file --fix may write, first (Security, low).
  const backup = join(
    rt.store.root,
    `.doctor-backup-${new Date().toISOString().replace(/[:.]/g, "-")}`,
  );
  for (const slug of rt.store.slugs())
    for (const f of ["agent.json", "tasks.json", "exchanges.json", "routes.json"])
      await cp(join(rt.store.dir(slug), f), join(backup, slug, f)).catch(() => undefined);
  await cp(join(rt.store.root, "bindings.json"), join(backup, "bindings.json")).catch(
    () => undefined,
  );
  done.push(`copied the files it writes to ${redact(backup)}`);
  let i = 0;
  for (const slug of rt.store.slugs()) {
    i += 1;
    const label = `A${i}`;
    await rt.store.run(slug, async () => {
      const fd = rt.store.require(slug).agent.frontDesk;
      if (fd.threadId && (await threadState(rt, fd.threadId)) === "gone") {
        await rt.forgetFrontDesk(slug);
        done.push(`${label}: dropped a front desk whose session is gone`);
      }
      await rt.store.saveAgent(slug);
      await rt.store.saveTasks(slug);
      // AGT-272: records that reused a number (two plugin copies at once) get new ones.
      const renumbered = await rt.store.repairDuplicateIds(slug);
      if (renumbered) done.push(`${label}: gave ${renumbered} chat record(s) a new number`);
      await rt.store.saveExchanges(slug);
      await rt.store.saveRoutes(slug);
    });
  }
  await saveBindingsQueued(rt);
  done.push(`wrote ${i} agent(s) and the thread bindings from memory`);
  // AGT-334 (D-028): only the old hook's settings entry goes, on the user's request even
  // after the one-shot; no file is deleted.
  const h = removeHookEntry(home, rt.store.root, {
    force: true,
    version: (await pluginVersion()) ?? undefined,
  });
  if (h.status === "removed" || h.status === "skipped" || h.status === "retry") done.push(h.text);
  // AGT-331: the add-only merge (never a rewrite) for every agent with a folder.
  let merged = 0;
  for (const slug of rt.store.slugs()) {
    const a = rt.store.get(slug)?.agent;
    if (!a || a.archivedAt || a.deletedAt) continue;
    const r = syncAccess(rt, slug);
    if (r && (r.status === "created" || r.status === "changed")) merged += 1;
  }
  if (merged) done.push(`access files: created or completed ${merged}`);
  return done;
}
