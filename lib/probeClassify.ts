// AGT-353 (D-043): the classifier between a probe's settled batch and its run
// (lib/classifier.ts has the prompt and the strict parser). Replaces the
// AGT-27 scout: no agents, no works, no routing; one call per routine and
// batch; the answer is run or skip for the probe's own routine only. Message
// text is read here for the call and never stored.

import {
  type BatchItem,
  batchKey,
  CLASSIFIER_PROVIDERS,
  classifierPrompt,
  type Decision,
  type EventTrigger,
  parseDecision,
  splitBatch,
  splitModel,
  triggerZ,
} from "./classifier.ts";
import type { ProbeSource } from "./probe-sources.ts";
import {
  adapterOf,
  GMAIL_TEXT_MAX,
  type GwsRunner,
  type SourceText,
  type SqlRunner,
  sourceName,
} from "./probe-sources.ts";
import type { ClassRecord, Probe, ProbesJson } from "./probes.ts";
import type { Runtime } from "./runtime.ts";
import { errMessage } from "./runtime.ts";
import type { PromptOutcome } from "./verify.ts";

export type Classify = (
  rt: Runtime,
  prompt: string,
  pick: { provider: string; model: string },
) => Promise<PromptOutcome>;

const DAY_MS = 24 * 3_600_000;
/** How long a batch may wait for the classifier before it runs without it (D-043 item 4). */
export const CLASS_MAX_WAIT_MS = 30 * 60_000;
/** Backoff between classifier tries, minutes. */
const RETRY_MIN = [1, 2, 4, 8, 15];
const DECISIONS_MAX = 200;
const SKIPPED_MAX = 100;

/** The source a message came from, as approvedScopes names it (account-level). */
export function sourceScope(s: ProbeSource): string {
  return adapterOf(s).scope(s);
}

/** The source of one fresh key. */
export function sourceOfKey(p: Probe, key: string): ProbeSource | null {
  for (const s of p.sources) {
    if (s.kind === "gmail" && key === "gmail:me") return s;
    if (s.kind === "wa-db" && key.startsWith("wa:")) return s;
    if (s.kind === "tg-archive" && key.startsWith(`tg:${s.path}:`)) return s;
    if (s.kind === "inbox" && key === `inbox:${s.name}`) return s;
  }
  return null;
}

export function classifierModeOf(rt: Runtime, t: EventTrigger): "off" | "shadow" | "on" {
  return t.classifier.mode ?? rt.settings.classifierMode;
}

export function classifierModelOf(rt: Runtime, t: EventTrigger): string {
  return (t.classifier.model?.trim() || rt.settings.classifierModel).trim();
}

/** Classifier calls of this agent in the last 24 h, from its probes file (survives a reload). */
export function classCallsToday(file: ProbesJson, now: number): number {
  return file.probes.reduce(
    (n, x) => n + (x.classCharges ?? []).filter((c) => now - Date.parse(c) < DAY_MS).length,
    0,
  );
}

export type ClassOutcome =
  | { state: "decided"; decision: Decision; items: BatchItem[]; model: string; key: string }
  | { state: "off"; why: string; key: string }
  | { state: "stopped" }
  | { state: "archive"; retryAt: number }
  | { state: "wait"; why: string; key: string; retryAt: number }
  | { state: "unavailable"; why: string; key: string; model: string; archive?: true };

/** One fresh message of the probe: chat key and message id. */
interface Fresh {
  key: string;
  id: string;
  at?: number;
  live?: true;
}

/**
 * Asks the classifier about one settled batch. Inside the agent's queue; the
 * model call lets it go (store.outside), so the caller checks again after.
 * Never throws: a failure is «wait» (inside the batch's 30 min) or «unavailable».
 */
export async function classifyBatch(
  rt: Runtime,
  slug: string,
  file: ProbesJson,
  p: Probe,
  title: string,
  t: EventTrigger,
  fresh: readonly Fresh[],
  io: { sql: SqlRunner; gws: GwsRunner },
  now: number,
  active: () => boolean,
): Promise<ClassOutcome> {
  // AGT-354: a message is its chat key (which carries the account) and its id:
  // two Telegram accounts can hold the same «chat|message».
  const key = batchKey(
    p.routineId,
    t.rev,
    fresh.map((f) => `${f.key}#${f.id}`),
  );
  const classify = rt.classify;
  if (!classify)
    return {
      state: "off",
      why: "BB cannot yet run the classifier with tools and disk writes disabled",
      key,
    };
  // A decision already made for this exact batch (a reload, or a crash before the run started).
  const done = (p.decisions ?? []).find((d) => d.k === key && (d.d === "run" || d.d === "skip"));
  if (done?.d === "skip")
    return {
      state: "decided",
      decision: { decision: "skip", evidence: [], why: "decided before" },
      items: [],
      model: done.model ?? "",
      key,
    };
  const model = classifierModelOf(rt, t);
  const pick = splitModel(model);
  if (!pick || !(CLASSIFIER_PROVIDERS as readonly string[]).includes(pick[0]))
    return { state: "off", why: `the classifier model «${model}» is not allowed`, key };
  if (claudeOnly(rt, slug) && pick[0] !== "claude-code")
    return { state: "off", why: "this agent's text goes to Anthropic models only", key };
  // Only sources the user approved for this model's vendor.
  const approved = new Set(t.classifier.approvedScopes);
  const bySource = new Map<ProbeSource, Fresh[]>();
  for (const f of fresh) {
    const s = sourceOfKey(p, f.key);
    if (!s) return { state: "off", why: "a message of an unknown source", key };
    if (!approved.has(sourceScope(s)))
      return { state: "off", why: `${sourceName(s)} is not approved for the classifier`, key };
    bySource.set(s, [...(bySource.get(s) ?? []), f]);
  }
  if (fresh.some((f) => f.live)) {
    const oldest = Math.min(now, ...fresh.map((f) => f.at ?? now));
    const deadline = oldest + CLASS_MAX_WAIT_MS;
    if (now < deadline) return { state: "archive", retryAt: Math.min(now + 60_000, deadline) };
    return {
      state: "unavailable",
      why: "Telegram messages did not reach the archive within 30 min",
      key,
      model,
      archive: true,
    };
  }
  const mails = [...bySource].find(([s]) => s.kind === "gmail")?.[1].length ?? 0;
  if (mails > GMAIL_TEXT_MAX)
    return { state: "off", why: `more than ${GMAIL_TEXT_MAX} mails in one batch`, key };
  if (classCallsToday(file, now) >= rt.settings.classifierCallsPerAgentDay)
    return { state: "off", why: "the classifier's daily cap is reached", key };
  const items: BatchItem[] = [];
  try {
    for (const [s, list] of bySource) {
      const ids = list.map((f) => f.id);
      // Outside the agent's queue: up to 10 gws calls may take a while (the caller checks again after).
      const rows: SourceText[] | null = await rt.store.outside(slug, async () =>
        active() ? adapterOf(s).texts(s, ids, io) : null,
      );
      if (!rows || !active()) return { state: "stopped" };
      const byId = new Map(list.map((f) => [f.id, f]));
      for (const r of rows) {
        const f = byId.get(r.id);
        if (!f) continue;
        byId.delete(r.id);
        // A Telegram chat keeps the name read at save; a WhatsApp one never shows its JID.
        const saved = s.kind === "tg-archive" ? p.names[f.key] : undefined;
        items.push({
          key: `${f.key}#${f.id}`,
          ref: f.id,
          source: sourceName(s),
          chat: saved ?? r.chat,
          sender: r.from,
          at: r.at,
          text: r.text,
          ...(r.out ? { fromOwner: true } : {}),
        });
      }
    }
  } catch (err) {
    if (!active()) return { state: "stopped" };
    return failed(p, key, `could not read the messages: ${errMessage(err)}`, model, now);
  }
  if (items.length < fresh.length)
    return failed(p, key, "could not read every message in the batch", model, now);
  const runs: Decision[] = [];
  const why: string[] = [];
  for (const part of splitBatch(items)) {
    const { prompt, ids } = classifierPrompt({
      title,
      trigger: t,
      items: part,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    });
    p.classCharges = [
      ...(p.classCharges ?? []).filter((c) => now - Date.parse(c) < DAY_MS),
      new Date(now).toISOString(),
    ];
    const o = await ask(rt, slug, classify, prompt, pick, active);
    if (!o || !active()) return { state: "stopped" };
    rt.bb.log.info(
      `classifier ${slug}/${p.id}: ${"text" in o ? "answered" : "outage" in o ? `outage (${o.outage})` : `used a tool (${o.tool})`} for ${part.length} message(s) (${o.model}, ${o.ms} ms)`,
    );
    if (!("text" in o))
      return failed(
        p,
        key,
        "outage" in o ? `no answer: ${o.outage}` : `it used a tool (${o.tool})`,
        model,
        now,
      );
    const d = parseDecision(
      o.text,
      ids,
      part.map((i) => i.key),
      t.rules.length,
    );
    if (!d) return failed(p, key, "its answer could not be read", model, now);
    why.push(d.why);
    if (d.decision === "run") runs.push(d);
  }
  return {
    state: "decided",
    decision: runs[0]
      ? {
          decision: "run",
          evidence: runs.flatMap((x) => x.evidence).slice(0, 20),
          why: runs[0].why,
        }
      : { decision: "skip", evidence: [], why: why.join(" ").slice(0, 240) },
    items,
    model,
    key,
  };
}

/** One call; the configured fallback only when it is the same vendor (the approval is per vendor). */
async function ask(
  rt: Runtime,
  slug: string,
  classify: Classify,
  prompt: string,
  pick: [string, string],
  active: () => boolean,
): Promise<PromptOutcome | null> {
  const o = await rt.store.outside(slug, async () =>
    active() ? classify(rt, prompt, { provider: pick[0], model: pick[1] }) : null,
  );
  if (!o || !active()) return null;
  if (!("outage" in o)) return o;
  const fb = splitModel(rt.settings.classifierFallback.trim());
  if (!fb || fb[0] !== pick[0] || fb[1] === pick[1]) return o;
  rt.bb.log.info(
    `classifier ${slug}: ${pick.join("/")} failed; trying the fallback ${fb.join("/")}`,
  );
  return rt.store.outside(slug, async () =>
    active() ? classify(rt, prompt, { provider: fb[0], model: fb[1] }) : null,
  );
}

/** A failed try: wait inside the batch's 30 minutes, then run without the classifier. */
function failed(p: Probe, key: string, why: string, model: string, now: number): ClassOutcome {
  const w = p.classWait ?? { since: new Date(now).toISOString(), tries: 0, why };
  w.tries += 1;
  w.why = why.slice(0, 160);
  p.classWait = w;
  if (now - Date.parse(w.since) >= CLASS_MAX_WAIT_MS)
    return { state: "unavailable", why: w.why, key, model };
  const mins = RETRY_MIN[Math.min(w.tries - 1, RETRY_MIN.length - 1)] ?? 15;
  const at = Math.min(now + mins * 60_000, Date.parse(w.since) + CLASS_MAX_WAIT_MS);
  return { state: "wait", why: w.why, key, retryAt: at };
}

/** Agents whose message text goes to Anthropic models only (plugin setting, owner's). */
export function claudeOnly(rt: Runtime, slug: string): boolean {
  return rt.settings.classifierClaudeOnly
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .includes(slug);
}

/** Records one batch's outcome (ids and codes only). */
export function recordDecision(p: Probe, rec: ClassRecord): void {
  const rest = (p.decisions ?? []).filter((d) => d.k !== rec.k);
  p.decisions = [...rest, rec].slice(-DECISIONS_MAX);
}

export function addSkipped(p: Probe, ids: readonly string[]): void {
  p.skipped = [...new Set([...(p.skipped ?? []), ...ids])].slice(-SKIPPED_MAX);
}

// ----- config at save ------------------------------------------------------------------

export interface TriggerArgs {
  rules: string[];
  ignore?: string[] | undefined;
  mode?: "off" | "shadow" | "on" | undefined;
  model?: string | undefined;
  skill?: string | undefined;
}

/**
 * A trigger as asked, checked: rules, the model (an allowed provider, in BB's
 * catalog, Anthropic only for the agents the owner listed) and the skill (one
 * of this agent's skills). Approved scopes carry over only while the model's
 * vendor stays; the revision grows on every change. Throws a refusal.
 */
export async function checkTrigger(
  rt: Runtime,
  slug: string,
  args: TriggerArgs,
  prev: EventTrigger | undefined,
): Promise<EventTrigger> {
  const model = args.model?.trim() || "";
  const shaped = triggerZ.safeParse({
    rules: args.rules,
    ignore: args.ignore ?? [],
    classifier: {
      ...(args.mode ? { mode: args.mode } : {}),
      ...(model ? { model } : {}),
      approvedScopes: [],
    },
    ...(args.skill?.trim() ? { skill: args.skill.trim() } : {}),
    rev: (prev?.rev ?? 0) + 1,
  });
  if (!shaped.success)
    throw new Error(
      `The trigger is not valid: 1–8 rules of 3–300 characters, up to 8 «ignore» lines. (${shaped.error.issues[0]?.message ?? "bad shape"})`,
    );
  const t = shaped.data;
  const effective = model || rt.settings.classifierModel;
  const pick = splitModel(effective);
  if (!pick) throw new Error(`The classifier model is provider/model; got «${effective}».`);
  if (!(CLASSIFIER_PROVIDERS as readonly string[]).includes(pick[0]))
    throw new Error(
      `The classifier runs only on ${CLASSIFIER_PROVIDERS.join(" or ")} (the plugin can see a tool call there and throw the answer away); got «${pick[0]}».`,
    );
  if (claudeOnly(rt, slug) && pick[0] !== "claude-code")
    throw new Error(
      `This agent's messages go to Anthropic models only (setting classifierClaudeOnly); pick a claude-code model.`,
    );
  if (!(await inCatalog(rt, pick[0], pick[1])))
    throw new Error(`«${effective}» is not in BB's model list for ${pick[0]}.`);
  if (t.skill) {
    const skills = rt.store.require(slug).agent.skills ?? [];
    if (!skills.some((s) => s.name === t.skill))
      throw new Error(
        `«${t.skill}» is not a skill of this agent${skills.length ? ` (it has: ${skills.map((s) => s.name).join(", ")})` : ""}.`,
      );
  }
  // The user's approval is for one vendor: kept while the provider stays the same.
  const prevPick = prev
    ? splitModel(prev.classifier.model?.trim() || rt.settings.classifierModel)
    : null;
  if (prev && prevPick && prevPick[0] === pick[0])
    t.classifier.approvedScopes = [...prev.classifier.approvedScopes];
  return t;
}

async function inCatalog(rt: Runtime, provider: string, model: string): Promise<boolean> {
  try {
    const catalog = await rt.sdk.providers.models(
      rt.primaryHostId
        ? { hostId: rt.primaryHostId, providerId: provider }
        : { providerId: provider },
    );
    const models = catalog.models as ReadonlyArray<{ id: string; model: string }>;
    // An empty or unreadable list does not block a save (BB may not have listed it yet).
    return !models.length || models.some((m) => m.model === model || m.id === model);
  } catch {
    return true;
  }
}

/**
 * «Not relevant» on a probe run's card: the batch's classifier decision is
 * marked as the user's no. It counts in the classifier's numbers (the shadow
 * review compares them); it teaches no model. Inside the agent's queue.
 */
export async function markNotRelevant(
  rt: Runtime,
  slug: string,
  ref: string,
  now = Date.now(),
): Promise<number> {
  const { loadProbes, saveProbes } = await import("./probes.ts");
  const file = await loadProbes(rt, slug);
  let n = 0;
  for (const p of file.probes)
    for (const d of p.decisions ?? [])
      if (d.r === ref && !d.u) {
        d.u = true;
        n += 1;
      }
  if (!n) throw new Error("This run has no classifier decision to mark.");
  await saveProbes(rt, slug, now);
  return n;
}

/** Whether a run came from a batch the classifier decided (its card offers «Not relevant»). */
export function hasDecision(file: ProbesJson | null, ref: string): boolean {
  return !!file?.probes.some((p) => p.decisions?.some((d) => d.r === ref));
}
