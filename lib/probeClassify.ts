import { GmailProbeError, gmailErrorDetail } from "./gmail-gateway.ts";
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
import { type DecisionBackend, decideSystemOne, decisionTargets } from "./decisionMaker.ts";
import { sha256 } from "./ids.ts";
import type { ProbeSource } from "./probe-sources.ts";
import {
  adapterOf,
  GMAIL_TEXT_MAX,
  type GwsRunner,
  type SourceText,
  type SqlRunner,
  sourceName,
  TEXT_MAX_ROWS,
  watchedTgChats,
} from "./probe-sources.ts";
import type { ClassRecord, Probe, ProbesJson } from "./probes.ts";
import type { Runtime } from "./runtime.ts";
import { errMessage } from "./runtime.ts";
import { readTgLiveTexts, tgText } from "./tgLive.ts";
import type { PromptOutcome } from "./verify.ts";

export type Classify = (
  rt: Runtime,
  prompt: string,
  pick: { provider: string; model: string },
) => Promise<PromptOutcome>;

import { type ProbeMessage, queueKey } from "./probe-queue.ts";

const DAY_MS = 24 * 3_600_000;
/** When a pending classifier failure becomes visible as unavailable. */
export const CLASS_MAX_WAIT_MS = 30 * 60_000;
export const DECISION_TTL_MS = 30 * 60_000;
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
  const explicit = t.decisionMaker?.model?.trim() || t.classifier.model?.trim();
  const target = decisionTargets(rt.settings, explicit, t.decisionMaker?.backend)[0];
  return target?.model || (rt.classify ? explicit || rt.settings.classifierModel : "auto");
}

export type DecisionVendor = "openai" | "anthropic" | "typesafe";

export function approvalMap(
  rt: Runtime,
  t: EventTrigger,
): NonNullable<EventTrigger["classifier"]["approved"]> {
  const prior = t.classifier.approved;
  if (prior) return prior;
  const legacy = splitModel(t.classifier.model?.trim() || rt.settings.classifierModel);
  return { [legacy?.[0] === "claude-code" ? "anthropic" : "openai"]: t.classifier.approvedScopes };
}

export function selectedVendor(rt: Runtime, slug: string, t: EventTrigger): DecisionVendor {
  if (claudeOnly(rt, slug)) return "anthropic";
  const explicit = t.decisionMaker?.model?.trim() || t.classifier.model?.trim();
  const backend = t.decisionMaker?.backend ?? rt.settings.decisionMakerBackend;
  if (backend === "openai-decisions") return "openai";
  if (backend === "jev") return "typesafe";
  const first = decisionTargets(rt.settings, explicit, t.decisionMaker?.backend)[0];
  const model = classifierModelOf(rt, t);
  if (first?.backend === "openai-decisions") return "openai";
  if (first || /^(typesafe-ai\/|jev-)/.test(model)) return "typesafe";
  return splitModel(model)?.[0] === "claude-code" ? "anthropic" : "openai";
}

/** Classifier calls of this agent in the last 24 h, from its probes file (survives a reload). */
export function classCallsToday(file: ProbesJson, now: number): number {
  return file.probes.reduce(
    (n, x) => n + (x.classCharges ?? []).filter((c) => now - Date.parse(c) < DAY_MS).length,
    0,
  );
}

export function decisionRevision(
  rt: Runtime,
  slug: string,
  p: Probe,
  title: string,
  trigger: EventTrigger,
): string {
  const routineRev = rt.store.get(slug)?.routines.routines.find((r) => r.id === p.routineId)?.rev;
  const targets = decisionTargets(
    rt.settings,
    trigger.decisionMaker?.model || trigger.classifier.model,
    trigger.decisionMaker?.backend,
  ).map(({ backend, endpoint, model, threshold }) => [backend, endpoint, model, threshold]);
  return sha256(
    JSON.stringify([
      "probe-decision-v1",
      slug,
      p.id,
      p.routineId,
      routineRev,
      title,
      p.sources,
      p.gmailConnection,
      p.decisionEpoch ?? 0,
      trigger,
      classifierModeOf(rt, trigger),
      classifierModelOf(rt, trigger),
      claudeOnly(rt, slug),
      approvalMap(rt, trigger),
      !!rt.classify,
      targets,
    ]),
  );
}

export type ClassOutcome =
  | {
      state: "decided";
      decision: Decision;
      items: BatchItem[];
      runKeys: string[];
      skipKeys: string[];
      retryAt?: number;
      model: string;
      backend?: string;
      key: string;
      decisionAt: number;
      probability?: number;
      inputTokens?: number;
      ms?: number;
      fallback?: boolean;
      eventToCallMs?: number;
    }
  | { state: "off"; why: string; key: string }
  | { state: "empty" }
  | { state: "stopped" }
  | { state: "archive"; retryAt: number }
  | { state: "source-wait"; retryAt: number; why: string }
  | { state: "cap"; retryAt: number; why: string }
  | { state: "wait"; why: string; key: string; retryAt: number }
  | { state: "unavailable"; why: string; key: string; model: string; archive?: true };

/** One fresh message of the probe: chat key and message id. */
type Fresh = ProbeMessage;

const decisionText = new WeakMap<Runtime, Map<string, Promise<SourceText | undefined>>>();

/** Coalesce reads of the same version; a subscriber must pass its own filter and grant first. */
async function readDecisionTexts(
  rt: Runtime,
  source: ProbeSource,
  messages: readonly Fresh[],
  io: { sql: SqlRunner; gws: GwsRunner; agentDir: string },
  mailbox: string | undefined,
): Promise<SourceText[]> {
  const validMessages =
    source.kind === "tg-archive" && source.chats
      ? new Set(await watchedTgChats(source, io.agentDir, io.sql))
      : null;
  let cache = decisionText.get(rt);
  if (!cache) {
    cache = new Map();
    decisionText.set(rt, cache);
  }
  const access = cache;
  const keys = new Map(
    messages
      .filter((item) => !validMessages || validMessages.has(item.id.split("|")[0] ?? ""))
      .map((item) => [item.id, JSON.stringify([sourceScope(source), mailbox, queueKey(item)])]),
  );
  const missing = [...keys].filter(([, key]) => !access.has(key));
  if (missing.length) {
    const rows = adapterOf(source)
      .texts(
        source,
        missing.map(([id]) => id),
        io,
      )
      .then((rows) => new Map(rows.map((row) => [row.id, row])));
    for (const [id, key] of missing) {
      const reading = rows.then((items) => items.get(id));
      access.set(key, reading);
      void reading.finally(() => access.delete(key)).catch(() => {});
    }
  }
  const rows = await Promise.all([...keys.values()].map((key) => access.get(key)));
  return rows.filter((row): row is SourceText => row !== undefined);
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
  eventAt?: number,
  durable?: {
    charge: () => Promise<number | null>;
    save: () => Promise<void>;
    splitGmail?: (missing: Set<string>, waiting: Set<string>) => Promise<boolean>;
  },
): Promise<ClassOutcome> {
  const revision = decisionRevision(rt, slug, p, title, t);
  let key = batchKey(p.routineId, t.rev, [revision, ...fresh.map(queueKey)]);
  const classify = rt.classify;
  const override = t.decisionMaker?.model?.trim() || t.classifier.model?.trim();
  const cfg = approvalMap(rt, t);
  const scopes = new Set(
    fresh.flatMap((f) => {
      const source = sourceOfKey(p, f.key);
      return source ? [sourceScope(source)] : [];
    }),
  );
  const backend = t.decisionMaker?.backend ?? rt.settings.decisionMakerBackend;
  const candidates = claudeOnly(rt, slug)
    ? []
    : decisionTargets(rt.settings, override, t.decisionMaker?.backend);
  const targets = candidates.filter((candidate) =>
    [...scopes].every((scope) =>
      cfg[candidate.backend === "openai-decisions" ? "openai" : "typesafe"]?.includes(scope),
    ),
  );
  const typed = targets[0];
  let model = typed?.model ?? classifierModelOf(rt, t);
  if (!typed && !classify) {
    if (!durable && Object.values(cfg).some((scopes) => scopes.length > 0))
      return failed(p, key, "no decision maker: key or approved vendor scope missing", model, now);
    return {
      state: "off",
      why: "no decision maker: configure a key and approve its scope",
      key,
    };
  }
  const pick = splitModel(model);
  if (!typed && (!pick || !(CLASSIFIER_PROVIDERS as readonly string[]).includes(pick[0])))
    return { state: "off", why: "no decision maker for this model", key };
  if (!typed && claudeOnly(rt, slug) && pick?.[0] !== "claude-code")
    return { state: "off", why: "this agent's text goes to Anthropic models only", key };
  const vendor = typed
    ? typed.backend === "openai-decisions"
      ? "openai"
      : "typesafe"
    : pick?.[0] === "claude-code"
      ? "anthropic"
      : "openai";
  const approved = new Set(approvalMap(rt, t)[vendor] ?? []);
  const bySource = new Map<ProbeSource, Fresh[]>();
  for (const f of fresh) {
    const s = sourceOfKey(p, f.key);
    if (!s) return { state: "off", why: "a message of an unknown source", key };
    if (s.kind === "gmail" && !p.gmailConnection?.confirmed)
      return { state: "off", why: "Gmail mailbox is unconfirmed", key };
    if (!approved.has(sourceScope(s)))
      return { state: "off", why: `${sourceName(s)} is not approved for the classifier`, key };
    bySource.set(s, [...(bySource.get(s) ?? []), f]);
  }
  const liveTexts = new Map<string, SourceText>();
  const agentDir = rt.store.dir(slug);
  for (const [s, list] of bySource) {
    if (s.kind !== "tg-archive" || !list.some((f) => f.live)) continue;
    const requested = new Map(
      list.flatMap((f) => (f.live && f.at !== undefined ? [[f.id, f.at] as const] : [])),
    );
    const rows = await rt.store
      .outside(slug, async () => {
        if (!active()) return null;
        const watched = new Set(await watchedTgChats(s, agentDir, io.sql));
        for (const id of requested.keys())
          if (!watched.has(id.split("|")[0] ?? "")) requested.delete(id);
        return active() ? readTgLiveTexts(s.path, requested) : null;
      })
      .catch(() => (active() ? new Map() : null));
    if (!rows || !active()) return { state: "stopped" };
    for (const item of list) {
      if (!item.live) continue;
      const row = rows.get(item.id);
      if (row && (!row.out || s.includeOwner))
        liveTexts.set(`${item.key}#${item.id}`, {
          id: item.id,
          chat: row.chat,
          from: row.from,
          at: row.at,
          text: tgText(row.media, row.text),
          out: row.out,
        });
    }
  }
  if (!durable && fresh.some((f) => f.live && !liveTexts.has(`${f.key}#${f.id}`))) {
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
  if (!durable && mails > GMAIL_TEXT_MAX)
    return { state: "off", why: `more than ${GMAIL_TEXT_MAX} mails in one batch`, key };
  if (!durable && classCallsToday(file, now) >= rt.settings.classifierCallsPerAgentDay) {
    if (typed) {
      const cut = now - DAY_MS;
      const earliest = file.probes
        .flatMap((p) => p.classCharges ?? [])
        .map(Date.parse)
        .filter((at) => at > cut)
        .sort((a, b) => a - b)[0];
      return {
        state: "cap",
        retryAt: earliest === undefined ? now + 60_000 : earliest + DAY_MS + 1,
        why: "daily decision cap reached; messages wait",
      };
    }
    return { state: "off", why: "the classifier's daily cap is reached", key };
  }
  const items: BatchItem[] = [];
  const missingMail = new Set<string>();
  const waitingMail = new Set<string>();
  let mailRetry: number | undefined;
  try {
    for (const [s, list] of bySource) {
      const archived = list.filter(
        (f) => !f.live || (durable && !liveTexts.has(`${f.key}#${f.id}`)),
      );
      const streamed = list.flatMap((f) => {
        const row = liveTexts.get(`${f.key}#${f.id}`);
        return row ? [row] : [];
      });
      // Outside the agent's queue: up to 10 gws calls may take a while (the caller checks again after).
      const rows: SourceText[] | null = await rt.store.outside(slug, async () => {
        if (!active()) return null;
        const out: SourceText[] = [];
        const limit =
          s.kind === "gmail" ? (durable?.splitGmail ? 1 : GMAIL_TEXT_MAX) : TEXT_MAX_ROWS;
        for (let i = 0; i < archived.length; i += limit) {
          if (!active()) return null;
          try {
            out.push(
              ...(await readDecisionTexts(
                rt,
                s,
                archived.slice(i, i + limit),
                { ...io, agentDir },
                p.gmailConnection?.id,
              )),
            );
          } catch (error) {
            const item = archived[i];
            if (
              s.kind !== "gmail" ||
              !durable?.splitGmail ||
              !item ||
              !(error instanceof GmailProbeError)
            )
              throw error;
            if (error.missingMessage) {
              missingMail.add(queueKey(item));
              continue;
            }
            // A cold mailbox can exceed the gateway's minute budget. Keep
            // unread rows queued, without discarding already verified metadata.
            if (error.kind !== "rate" || (!out.length && !missingMail.size)) throw error;
            mailRetry = Math.max(now + 60_000, error.retryAt ?? 0);
            for (const unread of archived.slice(i)) waitingMail.add(queueKey(unread));
            break;
          }
        }
        return out;
      });
      if (!rows || !active()) return { state: "stopped" };
      const byId = new Map(list.map((f) => [f.id, f]));
      for (const r of [...rows, ...streamed]) {
        const f = byId.get(r.id);
        if (!f) continue;
        if (s.kind === "tg-archive" && r.out && !s.includeOwner) continue;
        byId.delete(r.id);
        // A Telegram chat keeps the name read at save; a WhatsApp one never shows its JID.
        const saved = s.kind === "tg-archive" ? p.names[f.key] : undefined;
        items.push({
          key: `${f.key}#${f.id}`,
          ref: f.id,
          ...(f.editOf ? { editOf: f.editOf } : {}),
          source: sourceName(s),
          chat: saved ?? r.chat,
          sender: r.from,
          at: r.at,
          text: r.text,
          ...(r.out ? { fromOwner: true } : {}),
        });
      }
    }
    if ((missingMail.size || waitingMail.size) && durable?.splitGmail) {
      if (!active() || !(await durable.splitGmail(missingMail, waitingMail)) || !active())
        return { state: "stopped" };
      fresh = fresh.filter(
        (item) => !missingMail.has(queueKey(item)) && !waitingMail.has(queueKey(item)),
      );
      if (!fresh.length)
        return mailRetry
          ? { state: "source-wait", retryAt: mailRetry, why: "Gmail quota wait" }
          : { state: "empty" };
      key = batchKey(p.routineId, t.rev, [revision, ...fresh.map(queueKey)]);
    }
  } catch (err) {
    if (!active()) return { state: "stopped" };
    if (err instanceof GmailProbeError && err.kind === "rate")
      return {
        state: "source-wait",
        retryAt: Math.max(now + 1000, err.retryAt ?? 0),
        why: gmailErrorDetail(err, now),
      };
    return failed(p, key, `could not read the messages: ${errMessage(err)}`, model, now);
  }
  if (items.length < fresh.length)
    return failed(p, key, "could not read every message in the batch", model, now);
  // The text can change even when a source has not yet exposed an edit watermark.
  key = sha256(JSON.stringify([key, items]));
  const runKeys: string[] = [];
  const skipKeys: string[] = [];
  let retryAt: number | undefined = mailRetry;
  const runs: Decision[] = [];
  const why: string[] = [];
  let probability: number | undefined;
  let inputTokens = 0;
  let ms = 0;
  let fallback = false;
  let eventToCallMs: number | undefined;
  let api: string | undefined;
  let decisionAt = now;
  const groups = new Map<string, BatchItem[]>();
  for (const item of items) {
    const key = item.key.slice(0, item.key.lastIndexOf("#"));
    const source = sourceOfKey(p, key);
    const isolated =
      (typed && !durable) ||
      (source?.kind === "tg-archive" && source.chats && "privateOnly" in source.chats);
    const groupKey = isolated ? key : "";
    const group = groups.get(groupKey) ?? [];
    group.push(item);
    groups.set(groupKey, group);
  }
  const parts = [...groups.values()].flatMap(splitBatch);
  partsLoop: for (const part of parts) {
    if (typed) {
      const partKey = durable ? `${key}:part:${sha256(JSON.stringify(part))}` : null;
      const previous = partKey
        ? p.decisions?.find(
            (d) =>
              d.k === partKey &&
              d.mode === "on" &&
              Date.parse(d.at) + DECISION_TTL_MS > now &&
              targets.some((target) => target.backend === d.backend && target.model === d.model),
          )
        : undefined;
      if (previous) {
        model = previous.model ?? model;
        api = previous.backend ?? api;
        probability = Math.max(probability ?? 0, previous.probability ?? 0);
        inputTokens += previous.inputTokens ?? 0;
        ms += previous.ms ?? 0;
        fallback ||= previous.fallback ?? false;
        why.push(previous.why ?? "");
        if (previous.d === "run") {
          decisionAt = Math.min(decisionAt, Date.parse(previous.at));
          runKeys.push(...part.map((item) => item.key));
          runs.push({
            decision: "run",
            why: previous.why ?? "",
            evidence: previous.evidence ?? [],
          });
        } else {
          skipKeys.push(...part.map((item) => item.key));
        }
        continue;
      }
      let lastFailure = "no eligible decision maker";
      let answered = false;
      for (const [index, target] of targets.entries()) {
        const hour = now - 60 * 60_000;
        const recent = (p.classCharges ?? []).filter((c) => Date.parse(c) > hour);
        const hourlyLimit = rt.settings.decisionMakerCallsPerRoutineHour ?? 20;
        const oldest = recent[0];
        if (durable) {
          const until = await durable.charge();
          if (until !== null) {
            if (!runKeys.length && !skipKeys.length)
              return { state: "cap", retryAt: until, why: "global probe limit; messages wait" };
            retryAt = until;
            break partsLoop;
          }
        } else if (
          recent.length >= hourlyLimit ||
          classCallsToday(file, now) >= rt.settings.classifierCallsPerAgentDay
        ) {
          return {
            state: "cap",
            retryAt:
              recent.length >= hourlyLimit && oldest
                ? Date.parse(oldest) + 60 * 60_000 + 1
                : now + 60_000,
            why: `decision cap reached; ${fresh.length} message(s) waiting`,
          };
        }
        if (!durable)
          p.classCharges = [
            ...(p.classCharges ?? []).filter((c) => now - Date.parse(c) < DAY_MS),
            new Date(now).toISOString(),
          ];
        const result = await rt.store.outside(slug, async () => {
          if (!active()) return null;
          if (eventAt !== undefined) eventToCallMs ??= Math.max(0, Date.now() - eventAt);
          return decideSystemOne(
            target,
            t,
            part,
            fetch,
            `${p.routineId}:${t.rev}`,
            partKey ?? undefined,
          );
        });
        if (!result || !active()) return { state: "stopped" };
        p.decisionCalls = [
          ...(p.decisionCalls ?? []).filter((call) => now - Date.parse(call.at) < DAY_MS),
          {
            at: new Date(now).toISOString(),
            model: target.model,
            backend: target.backend === "openai-decisions" ? "openai-decisions" : "jev",
            ms: result.ms,
            n: part.length,
            edits: part.filter((item) => item.editOf).length,
            ...("failure" in result ? { failed: true as const } : { usage: result.usage }),
          },
        ];
        if ("failure" in result) {
          lastFailure = result.failure;
          // Answer names and types only: the shape never carries message text.
          rt.bb.log.warn(
            `probe decision ${target.model} failed for ${slug}/${p.id}: ${result.failure}${result.detail ? ` [${result.detail}]` : ""}`,
          );
          continue;
        }
        answered = true;
        model = target.model;
        api = result.backend;
        fallback =
          fallback ||
          index > 0 ||
          target !== candidates[0] ||
          backend === "bb-thread" ||
          (backend === "openai-decisions" && target.backend !== backend) ||
          (backend === "jev" && target.backend === "openai-decisions");
        probability = Math.max(probability ?? 0, result.probability);
        inputTokens += result.usage?.input ?? 0;
        ms += result.ms;
        why.push(result.reason);
        if (result.wake) {
          runKeys.push(...part.map((item) => item.key));
          runs.push({ decision: "run", why: result.reason, evidence: result.evidence });
        } else {
          skipKeys.push(...part.map((item) => item.key));
        }
        if (partKey && durable) {
          recordDecision(p, {
            k: partKey,
            d: result.wake ? "run" : "skip",
            mode: classifierModeOf(rt, t) === "shadow" ? "shadow" : "on",
            at: new Date(now).toISOString(),
            model,
            backend: api,
            probability: result.probability,
            inputTokens: result.usage?.input ?? 0,
            evidence: result.evidence,
            why: result.reason,
            ms: result.ms,
            n: part.length,
            fallback,
          });
          await durable.save();
        }
        rt.bb.log.info(`probe decision ${model} took ${result.ms} ms`);
        break;
      }
      if (!answered) {
        const problem = failed(p, key, lastFailure, model, now);
        if (!durable || (!runKeys.length && !skipKeys.length)) return problem;
        retryAt = problem.state === "wait" ? problem.retryAt : now + 15 * 60_000;
        break;
      }
      continue;
    }
    if (!pick || !classify) return { state: "off", why: "no decision maker", key };
    const { prompt, ids } = classifierPrompt({
      title,
      trigger: t,
      items: part,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    });
    if (durable) {
      const until = await durable.charge();
      if (until !== null)
        return { state: "cap", retryAt: until, why: "global probe limit; messages wait" };
    } else
      p.classCharges = [
        ...(p.classCharges ?? []).filter((c) => now - Date.parse(c) < DAY_MS),
        new Date(now).toISOString(),
      ];
    const o = await ask(rt, slug, classify, prompt, pick, active);
    api = pick[0];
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
    if (d.decision === "run") {
      runKeys.push(...part.map((item) => item.key));
      runs.push(d);
    } else {
      skipKeys.push(...part.map((item) => item.key));
    }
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
    runKeys,
    skipKeys,
    ...(retryAt === undefined ? {} : { retryAt }),
    model,
    ...(api ? { backend: api } : {}),
    key,
    decisionAt,
    ...(probability !== undefined ? { probability, inputTokens, ms, fallback } : {}),
    ...(eventToCallMs !== undefined ? { eventToCallMs } : {}),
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

/** Back off after each failure. The queued events stay eligible for a later decision. */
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
  decisionMaker?:
    | {
        model?: string | undefined;
        reasoning?: string | undefined;
        backend?: DecisionBackend | undefined;
      }
    | undefined;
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
      mode: args.mode ?? "on",
      ...(model ? { model } : {}),
      approvedScopes: [],
    },
    ...(args.skill?.trim() ? { skill: args.skill.trim() } : {}),
    ...(args.decisionMaker ? { decisionMaker: args.decisionMaker } : {}),
    rev: (prev?.rev ?? 0) + 1,
  });
  if (!shaped.success)
    throw new Error(
      `The trigger is not valid: 1–8 rules of 3–300 characters, up to 8 «ignore» lines. (${shaped.error.issues[0]?.message ?? "bad shape"})`,
    );
  const t = shaped.data;
  const effective =
    args.decisionMaker?.model?.trim() ||
    model ||
    rt.settings.decisionMakerModel ||
    rt.settings.classifierModel;
  const explicitBackend = args.decisionMaker?.backend;
  const typed =
    explicitBackend === "openai-decisions" ||
    /^(typesafe-ai\/[\w.-]+|jev-[\w.-]+|gpt-[\w.-]+|openai\/gpt-[\w.-]+)$/.test(effective);
  if (typed && claudeOnly(rt, slug))
    throw new Error("This agent's messages go to Anthropic models only.");
  const auto = !effective;
  const pick = splitModel(effective);
  if (!typed && !auto && !pick)
    throw new Error(`The classifier model is provider/model; got «${effective}».`);
  if (!typed && pick && !(CLASSIFIER_PROVIDERS as readonly string[]).includes(pick[0]))
    throw new Error(
      `The classifier runs only on ${CLASSIFIER_PROVIDERS.join(" or ")} (the plugin can see a tool call there and throw the answer away); got «${pick[0]}».`,
    );
  if (!typed && pick && claudeOnly(rt, slug) && pick[0] !== "claude-code")
    throw new Error(
      `This agent's messages go to Anthropic models only (setting classifierClaudeOnly); pick a claude-code model.`,
    );
  if (!typed && pick && !(await inCatalog(rt, pick[0], pick[1])))
    throw new Error(`«${effective}» is not in BB's model list for ${pick[0]}.`);
  if (t.skill) {
    const skills = rt.store.require(slug).agent.skills ?? [];
    if (!skills.some((s) => s.name === t.skill))
      throw new Error(
        `«${t.skill}» is not a skill of this agent${skills.length ? ` (it has: ${skills.map((s) => s.name).join(", ")})` : ""}.`,
      );
  }
  if (prev) {
    t.classifier.approved = approvalMap(rt, prev);
    const vendor = selectedVendor(rt, slug, t);
    t.classifier.approvedScopes = [...(t.classifier.approved[vendor] ?? [])];
  }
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
