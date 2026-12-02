// AGT-260: `bb agents doctor`, a setup check a user runs and pastes back to the
// plugin's author when an agent does not answer. It prints facts about the
// install only: versions, providers and models, settings that decide the
// front desk, folders, each agent's front-desk state and the plugin's recent
// warnings. Never message text, agent names, notes or ids of the user's
// threads; the home folder is written as ~ and long ids are masked.

import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DESK_START_MS } from "./deskWatch.ts";
import type { Runtime } from "./runtime.ts";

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
}

export interface DoctorFacts {
  pluginVersion: string | null;
  platform: string;
  runtime: string;
  personalProject: boolean;
  primaryHost: boolean;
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
    .replace(/[A-Za-z0-9_-]{32,}/g, "…")
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<email>");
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
    if (a.turn && a.turn.ageMin * 60_000 >= DESK_START_MS && a.turn.delivery !== "sent")
      problems.push(
        `${a.label}: a message was handed over ${a.turn.ageMin} min ago and no turn started.`,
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

async function pluginVersion(): Promise<string | null> {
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

export async function doctorFacts(rt: Runtime, logFile?: string): Promise<DoctorFacts> {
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
  let i = 0;
  for (const slug of rt.store.slugs()) {
    i += 1;
    const rec = rt.store.require(slug);
    const fd = rec.agent.frontDesk;
    let deskStatus: string | null = null;
    if (fd.threadId)
      try {
        deskStatus = (await rt.sdk.threads.get({ threadId: fd.threadId })).status as string;
      } catch {
        deskStatus = "unreadable";
      }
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
      lastError: lastErr?.kind === "notice" ? redact(lastErr.text).slice(0, 200) : null,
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
  return {
    pluginVersion: await pluginVersion(),
    platform: `${process.platform}-${process.arch}`,
    runtime: typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`,
    personalProject: !!rt.personalProjectId,
    primaryHost: !!rt.primaryHostId,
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
    logTail: await logTail(logFile ?? bbRoot),
  };
}
