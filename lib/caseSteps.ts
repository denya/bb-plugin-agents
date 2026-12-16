// A worker may request a scoped operation. Only the orchestrator can attest
// a separate validator, and only a matching read-back closes a draft.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { requirement } from "./caseDelivery.ts";
import { type Journal, keyFor, owed, retryMs, transaction, unbound } from "./caseJournal.ts";
import { caseCandidate, observe, resource, timed } from "./caseQuota.ts";
import { chainAfter, linkKey } from "./fallback.ts";
import { sha256 } from "./ids.ts";
import { expectedLanguage } from "./language.ts";
import { pauseReason } from "./pause.ts";
import { cachedProbes, probeApprovalValid, probeStopped } from "./probes.ts";
import { scopeHashOf, unapproved } from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import { reduceTurns, TURN_EVENT_TYPES } from "./turns.ts";
import type { Task } from "./types.ts";
import { dataFence, runPrompt, usedTool } from "./verify.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
type Need = z.infer<typeof requirement>;
export type StepRecord = Need & {
  slug: string;
  path: string;
  caseId: string;
  route: "local" | "thread";
  source: string;
  event: string;
  version: string;
  scope: string;
  strict: boolean;
  avoid: string[];
  receipt?: {
    kind: "saved" | "answered" | "reacted" | "checked" | "extracted";
    executor: string;
    input: string;
    hash: string;
  };
  busy?: string;
  ticket?: string;
  due?: number;
  reason?: string;
  model?: string;
  result?: string;
  baseline?: string;
  expected?: string;
  retryWrite?: boolean;
  validators?: string[];
  observed?: number;
  preparedBy?: string;
  /** AGT-552: it could never run and left the queue; not a receipt, so no draft may rely on it. */
  dropped?: { reason: string; at: number };
};
const snapshot = z
  .object({
    account: z.string().min(1),
    chat: z.string().min(1),
    observed: z.number().int(),
    answered: z.boolean(),
    reacted: z.boolean(),
    current: z.boolean(),
    slot: z.string(),
    journal: digest,
    lastSaved: digest.optional(),
  })
  .strict();
const action = z
  .object({
    id: digest,
    phase: z.enum(["prepare", "write", "readback", "run"]),
    live: snapshot.optional(),
    evidence: z.string().min(1).optional(),
    plan: z
      .object({
        before: z.string().optional(),
        reason: z.string().optional(),
        expected: z
          .string()
          .min(1)
          .refine((t) => !!t.trim()),
        decision: z.enum(["write", "replace", "prepend", "reuse"]),
      })
      .optional(),
  })
  .strict();
export const runKey = (slug: string, t: Task) => keyFor(slug, t.routine!.id, t.routine!.run);
export function register(
  j: Journal,
  slug: string,
  t: Task,
  a: {
    caseKey: string;
    event: string;
    version: string;
    source: string;
    local?: boolean;
    steps?: Need[];
  },
  scope: string,
) {
  j.steps ??= {};
  j.runs ??= {};
  const run = runKey(slug, t);
  j.runs[run] ??= {};
  const event = keyFor(a.source, a.event, a.version);
  const route = a.local ? "local" : "thread";
  j.paths ??= {};
  const path = keyFor(slug, a.caseKey, event);
  const caseId = keyFor(slug, a.caseKey);
  if (j.paths[path] && j.paths[path] !== route)
    throw new Error("This event is already handled by a different delivery path.");
  j.paths[path] = route;
  const ids = (a.steps ?? []).map((need) => {
    if (need.evidence && sha256(need.evidence) !== need.input)
      throw new Error("Evidence does not match the registered input.");
    const id = keyFor(slug, a.caseKey, event, need.step, need.input);
    const prior = j.steps![id];
    if (prior && prior.route !== route)
      throw new Error("This step already belongs to a different delivery path.");
    if (prior && need.evidence) prior.evidence ??= need.evidence;
    // Registered again: a dropped step is owed once it, and its checks, can run.
    if (prior?.evidence && !prior.validators?.some((v) => j.steps?.[v]?.dropped))
      delete prior.dropped;
    // A replay may tighten the requirement without replacing the write intent or receipt.
    if (prior?.step === "draft" && !need.independent) delete prior.independent;
    j.steps![id] ??= {
      ...need,
      path,
      caseId,
      slug,
      scope,
      strict: !!t.strictModel,
      avoid: t.avoid ?? [],
      route,
      source: a.source,
      event: a.event,
      version: a.version,
    };
    return id;
  });
  const previous = j.runs[run][event] ?? [];
  j.runs[run][event] = [
    ...new Set([
      ...previous.filter(
        (id) =>
          !ids.some(
            (next) => j.steps?.[id]?.path === path && j.steps?.[next]?.step === j.steps?.[id]?.step,
          ),
      ),
      ...ids,
    ]),
  ];
  // A file and the question about it often arrive as separate messages.
  // Rebind in both registration orders, scoped to this case and this run.
  const group = Object.values(j.runs[run])
    .flat()
    .filter((id) => j.steps?.[id]?.caseId === caseId);
  const checks = group.filter((id) => j.steps?.[id]?.step === "validate");
  for (const id of group) {
    const s = j.steps[id]!;
    if (s.step !== "draft" || s.receipt) continue;
    const validators = s.independent ? checks.filter((v) => j.steps?.[v]?.path === s.path) : checks;
    if (!validators.length) continue;
    if (validators.some((v) => !s.validators?.includes(v))) {
      delete s.preparedBy;
      delete s.retryWrite;
      delete s.result;
      delete s.model;
      if (!s.expected) delete s.baseline;
    }
    s.validators = validators;
  }
  return ids;
}
export function stepProblem(j: Journal, ids: string[]) {
  for (const id of ids) {
    const s = j.steps?.[id];
    if (!s?.receipt || s.receipt.input !== s.input)
      return s?.reason ?? `Missing confirmed ${s?.step ?? "case"} result.`;
  }
  return null;
}
/** Deliveries of this run with no permanent thread, and the steps that went with them. */
function setAside(j: Journal, run: string) {
  const steps = new Set<string>();
  const facts = new Set<string>();
  for (const { key, id } of j.deliveries?.[run] ?? []) {
    const c = j.cases[key];
    if (!c || !unbound(c)) continue;
    facts.add(id);
    for (const s of c.pending.find((f) => f.id === id)?.steps ?? []) steps.add(s);
  }
  return { steps, facts };
}
/**
 * Why this run is not complete. `late`: its wait is over, so what is only still owed
 * no longer counts; an unrecorded event, a write or a delivery in doubt always does.
 * `tacit` (AGT-563): a probe run that ended quiet. Its events with no record are
 * settled as «nothing new»; whatever it did register is checked all the same.
 */
export function caseProblem(rt: Runtime, slug: string, t: Task, late = false, tacit = false) {
  if (
    !t.routine ||
    !rt.store
      .require(slug)
      .routines.routines.find((r) => r.id === t.routine?.id)
      ?.action.brief.includes("[Case update")
  )
    return null;
  const p = cachedProbes(rt, slug)?.probes.find((p) => p.routineId === t.routine?.id);
  return transaction(rt.store.root, (j) => {
    const run = runKey(slug, t);
    const aside = setAside(j, run);
    const settled = tacit && !!t.routine?.probe;
    const ru = expectedLanguage(t) === "Russian";
    const entries = j.runs?.[run] ?? (settled ? {} : null);
    if (!entries)
      return ru
        ? "Запуск не записал, чем закончилась проверка сообщений."
        : "The run did not record how its check of the messages ended.";
    if (t.routine?.probe && !settled) {
      const events = p?.pending?.approval?.events;
      if (
        !events?.length ||
        events.some((e) => {
          const parts = /^tg:(.+):[^:]+#([^#]+)@(\d+)$/.exec(e);
          return !parts || !entries[keyFor(parts[1]!, parts[2]!, parts[3]!)];
        })
      )
        return ru
          ? "Запуск не записал итог по части сообщений."
          : "The run did not record an outcome for some of the messages.";
    }
    const ids = Object.values(entries)
      .flat()
      .filter((id) => !j.steps?.[id]?.dropped && !aside.steps.has(id));
    // A draft whose write is in doubt blocks even after the wait.
    const pending = stepProblem(
      j,
      late ? ids.filter((id) => j.steps?.[id]?.expected && owed(j, id)) : ids,
    );
    if (pending) return pending;
    if (
      j.deliveries?.[run]?.some(
        ({ key, id }) =>
          !aside.facts.has(id) &&
          !j.cases[key]?.done.includes(id) &&
          (!late || !!j.cases[key]?.hold),
      )
    )
      return "Case thread has not confirmed processing.";
    return null;
  });
}

function draft(s: StepRecord, a: z.infer<typeof action>, caller: string) {
  const live = a.live;
  if (
    !live ||
    live.account !== s.source ||
    live.chat !== s.event.split("|")[0] ||
    live.observed > Date.now() ||
    Date.now() - live.observed > 60000 ||
    live.observed <= (s.observed ?? 0)
  )
    throw new Error("Read the original account, chat, slot and journal again.");
  s.observed = live.observed;
  const hash = sha256(live.slot);
  if (s.expected && hash === s.expected) {
    if (a.phase !== "readback") return "reconcile";
    s.receipt = { kind: "saved", executor: caller, input: s.input, hash };
    return "confirmed";
  }
  if (live.answered || live.reacted) {
    s.receipt = {
      kind: live.answered ? "answered" : "reacted",
      executor: caller,
      input: s.input,
      hash,
    };
    return "confirmed";
  }
  if (!live.current) return "question changed";
  const baseline = keyFor(hash, live.journal);
  if (s.expected) {
    if (s.baseline !== baseline) return "reconcile";
    // A lost ACK can authorize another write only after an unchanged live read and a fresh retry plan.
    if (a.phase === "readback") {
      // A newer document invalidated the prepared text while the write was in doubt.
      if (!s.preparedBy) {
        delete s.expected;
        delete s.baseline;
        return "prepare-again";
      }
      s.retryWrite = true;
      return "retry-plan";
    }
    if (
      !s.retryWrite ||
      a.phase !== "write" ||
      a.plan?.reason !== "recorded_write_retry" ||
      a.plan.decision !== "write" ||
      sha256(a.plan.expected) !== s.expected
    )
      return "reconcile";
    delete s.retryWrite;
    return "write";
  }
  if (s.ticket && a.phase === "write") return "reconcile";
  if (a.phase === "prepare") {
    if (s.baseline && s.baseline !== baseline) return "reconcile";
    s.baseline = baseline;
    return "select";
  }
  if (
    a.phase !== "write" ||
    !s.model ||
    s.preparedBy !== caller ||
    s.baseline !== baseline ||
    !a.plan ||
    (a.plan.decision !== "reuse" && a.plan.before !== live.slot)
  )
    return "reconcile";
  if (a.plan.decision === "reuse" && a.plan.expected !== live.slot) return "reconcile";
  if (
    live.slot &&
    (a.plan.decision === "write" || (a.plan.decision === "replace" && live.lastSaved !== hash))
  )
    return "reconcile";
  if (a.plan.decision === "prepend" && live.slot && !a.plan.expected.includes(live.slot))
    return "reconcile";
  s.expected = sha256(a.plan.expected);
  if (hash === s.expected) {
    s.receipt = { kind: "saved", executor: caller, input: s.input, hash };
    return "confirmed";
  }
  return "write";
}

function accept(s: StepRecord, raw: string, executor: string, caller: string) {
  if (!executor || executor === caller || (s.step === "draft" && !s.model)) return false;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return false;
  }
  const parsed = z
    .object({ input: digest, status: z.literal("complete"), result: z.string().trim().min(1) })
    .safeParse(value);
  if (!parsed.success || parsed.data.input !== s.input) return false;
  s.result = parsed.data.result;
  if (s.step === "draft") s.preparedBy = caller;
  if (s.step !== "draft")
    s.receipt = {
      kind: s.step === "validate" ? "checked" : "extracted",
      executor,
      input: s.input,
      hash: sha256(s.result),
    };
  return true;
}

export async function caseStep(
  rt: Runtime,
  caller: string,
  t: Task | undefined,
  data: unknown,
  invoke = runPrompt,
) {
  const root = rt.store.root;
  const a = action.parse(data);
  const token = randomUUID();
  const change = <T>(fn: (s: StepRecord, j: Journal) => T) =>
    transaction(root, (j) => {
      const s = j.steps?.[a.id];
      if (!s) throw new Error("Register the case step first.");
      const rec = rt.store.require(s.slug);
      const fact = Object.values(j.cases).find(
        (c) => c.flight?.dest.thread === caller && c.pending[0]?.steps?.includes(a.id),
      )?.pending[0];
      const owner = rec.tasks.tasks.find((x) =>
        s.route === "local" ? x === t : x.threadId === fact?.sender,
      );
      const r = rec.routines.routines.find((r) => r.id === owner?.routine?.id);
      if (
        !owner?.routine ||
        !r ||
        rec.agent.archivedAt ||
        rt.disposed ||
        pauseReason(rt, s.slug) ||
        r.paused !== null ||
        unapproved(r) ||
        scopeHashOf(r) !== r.scopeHash ||
        r.scopeHash !== s.scope
      )
        throw new Error("Inactive case scope.");
      if (s.route === "local") {
        if (
          owner.threadId !== caller ||
          owner.state !== "running" ||
          !j.runs?.[runKey(s.slug, owner)]?.[keyFor(s.source, s.event, s.version)]?.includes(
            a.id,
          ) ||
          (owner.routine.probe && !probeApprovalValid(rt, s.slug, r.id, null, owner))
        )
          throw new Error("No running approval for this step.");
      } else if (
        !fact ||
        fact.slug !== s.slug ||
        (fact.probe &&
          !cachedProbes(rt, s.slug)?.probes.some(
            (p) => p.routineId === r.id && !probeStopped(rt, s.slug, p),
          ))
      )
        throw new Error("No active case delivery.");
      return fn(s, j);
    });
  const entry = change((s, j) => {
    if (a.evidence && sha256(a.evidence) !== s.input)
      throw new Error("Evidence changed. Register its new version.");
    if (s.receipt) return { state: "confirmed", receipt: s.receipt, result: s.result };
    a.evidence ??= s.evidence;
    if (s.busy && (s.due ?? 0) > Date.now())
      return { state: "pending", reason: "Step in progress" };
    if (s.step === "draft") {
      if (a.phase === "prepare" && !a.evidence)
        throw new Error("Draft evidence does not match the registered version.");
      if (
        s.validators?.length &&
        stepProblem(j, s.validators) &&
        !a.live?.answered &&
        !a.live?.reacted
      ) {
        s.reason = "Waiting for independent validation of these inputs.";
        return { state: "pending", reason: s.reason };
      }
      const result = draft(s, a, caller);
      if (result !== "select") return { state: result, receipt: s.receipt };
      if (s.result) {
        s.preparedBy = caller;
        return { state: "prepared", result: s.result };
      }
    } else if (a.phase !== "run" || !a.evidence)
      throw new Error("Supply the registered version of the evidence.");
    if (s.due && s.due > Date.now() && !s.busy && !s.model)
      return { state: "pending", reason: s.reason, due: s.due };
    s.busy = token;
    s.due = Date.now() + (rt.settings.verifierTimeoutSec + 15) * 1000;
    s.reason = "Waiting for confirmed step output.";
    return { state: "select", record: s };
  });
  if (!entry.record) return entry;
  const s = entry.record;
  const finish = (reason: string, due = Date.now() + retryMs) =>
    change((live) => {
      if (live.busy === token) {
        delete live.busy;
        live.reason = reason;
        live.due = due;
      }
      return { state: "pending", reason, due };
    });
  try {
    if (s.ticket) {
      const id = await rt.findOwnThreadByTicket(s.ticket);
      if (!id) return finish("Previous execution not confirmed.");
      const rows = await rt.listEvents(id, 0, [...TURN_EVENT_TYPES, "item/started"], 2000);
      const done = reduceTurns(rows)[0];
      if (!done || usedTool(rows)) return finish("Independent execution is incomplete.");
      change((live, j) => {
        if (live.busy === token)
          for (const [account, claim] of Object.entries(j.claims))
            if (claim === s.ticket) delete j.claims[account];
      });
      if (done.status === "completed")
        return change((live) => {
          if (live.busy !== token) return { state: "pending" };
          if (!accept(live, done.text, id, caller)) {
            delete live.busy;
            delete live.ticket;
            delete live.model;
            live.reason = "Missing independent step receipt.";
            live.due = Date.now() + retryMs;
            return { state: "pending", reason: live.reason, due: live.due };
          }
          delete live.ticket;
          delete live.busy;
          return { state: live.receipt ? "confirmed" : "prepared", result: live.result };
        });
      change((live) => {
        if (live.busy === token) delete live.ticket;
      });
    }
    await rt.ensureContext();
    const actual = await rt.sdk.threads.defaultExecutionOptions({ threadId: caller });
    const thread = await rt.sdk.threads.get({ threadId: caller });
    const host = thread.environmentId
      ? (await rt.sdk.environments.get({ environmentId: thread.environmentId })).hostId
      : null;
    if (!actual || !host || host !== rt.primaryHostId)
      return finish("Worker host or execution settings unavailable.");
    const rows = rt.fallbackRows();
    const own = {
      provider: thread.providerId,
      model: actual.model,
      reasoning: actual.reasoningLevel,
    };
    const first = s.strict
      ? own
      : (rows.flat().find((l) => linkKey(l) === s.preferred && l.model) ?? own);
    const links = s.strict ? [own] : [first, ...chainAfter(rows, first.provider, first.model!)];
    const providers = await rt.sdk.providers.list();
    const tried = new Set<string>();
    const resets: number[] = [];
    for (const link of links) {
      const candidate = await caseCandidate(rt, host, "accept-edits", providers, link);
      if (!candidate) continue;
      const pick = { ...candidate, provider: link.provider };
      const name = linkKey(pick);
      if (tried.has(name) || s.avoid.some((x) => x === name || x === pick.provider)) continue;
      tried.add(name);
      const res = await timed(resource(rt, host, pick.provider)).catch(() => null);
      if (!res) continue;
      const obs = await observe(rt, res, pick.model);
      if (obs && "reset" in obs && obs.reset) resets.push(obs.reset);
      const q = obs?.q;
      if (!q || q.blocked) {
        if (q) resets.push(q.until);
        continue;
      }
      const current = s.step === "draft" && name === linkKey(own);

      const ticket = randomUUID();
      const fresh = await timed(resource(rt, host, pick.provider));
      if (!fresh || fresh.account !== res.account) continue;
      const ok = change((live, j) => {
        const k = keyFor(res.account, pick.model);
        if (
          live.busy !== token ||
          (live.step === "draft" && !live.baseline) ||
          (live.validators?.length && stepProblem(j, live.validators)) ||
          (j.claims[res.account] &&
            !Object.values(j.cases).some(
              (c) =>
                c.flight?.key === j.claims[res.account] &&
                c.flight?.dest.thread === caller &&
                c.pending[0]?.steps?.includes(a.id),
            )) ||
          j.cache[k]?.observed !== q.observed ||
          q.until <= Date.now() ||
          Math.max(j.book[k]?.until ?? 0, j.book[res.account]?.until ?? 0) > Date.now()
        )
          return false;
        live.model = name;
        if (current) {
          live.preparedBy = caller;
          delete live.busy;
          delete live.due;
          live.reason = "Draft read-back missing.";
        } else {
          live.ticket = ticket;
          j.claims[res.account] ??= ticket;
        }
        return true;
      });
      if (!ok) continue;
      if (current) return { state: "prepare-here", model: name, evidence: a.evidence };
      const fence = dataFence();
      const prompt = [
        `Perform only the ${s.step} step on the supplied evidence. No tools, delegation, publication or external actions. For validation independently check all documents and report findings. If incomplete, say so. Only when fully complete return JSON {"status":"complete","input":"${s.input}","result":"your full output"}.`,
        fence.intro,
        fence.open,
        a.evidence,
        fence.close,
      ].join("\n");
      const out = await invoke(rt, prompt, "Agents · case step", { ...pick, ticket });
      const result = change((live, j) => {
        if (j.claims[res.account] === ticket) delete j.claims[res.account];
        if (live.busy !== token) return "pending";
        if (
          "outage" in out &&
          (out.notStarted || out.limit?.kind === "auth") &&
          out.limit?.kind !== "limit"
        ) {
          if (out.limit?.kind === "auth") {
            j.auth ??= {};
            j.auth[res.account] = Date.now();
          }
          delete live.ticket;
          delete live.model;
          return "next";
        }
        if ("outage" in out && out.limit?.kind === "limit") {
          const until = out.limit.resetsAtMs ?? Date.now() + retryMs;
          const k = out.limit.scope === "account" ? res.account : keyFor(res.account, pick.model);
          j.book[k] = {
            observed: Date.now(),
            until: Math.max(until, j.book[k]?.until ?? 0),
            source: "case step",
          };
          resets.push(until);
          delete live.ticket;
          delete live.model;
          return "next";
        }
        if (
          "text" in out &&
          out.executor &&
          !stepProblem(j, live.validators ?? []) &&
          accept(live, out.text, out.executor, caller)
        ) {
          delete live.busy;
          delete live.ticket;
          return live.receipt ? "confirmed" : "prepared";
        }
        if ("text" in out || "tool" in out) {
          delete live.ticket;
          delete live.model;
        }
        return "pending";
      });
      if (result === "next") continue;
      if (result === "pending") return finish("Missing independent step receipt.");
      return change((live) => ({
        state: result,
        result: live.result,
        receipt: live.receipt,
        model: live.model,
      }));
    }
    return finish(
      "No verified eligible executor.",
      resets.length ? Math.min(...resets) : undefined,
    );
  } catch {
    return finish("Execution or quota verification incomplete.");
  }
}

export function outstanding(rt: Runtime, slug: string, t: Task) {
  return transaction(rt.store.root, (j) => {
    const run = runKey(slug, t);
    const aside = setAside(j, run);
    const pending = Object.values(j.runs?.[run] ?? {})
      .flat()
      .filter((id) => owed(j, id) && !aside.steps.has(id))
      .map((id) => ({
        id,
        step: j.steps?.[id]?.step,
        route: j.steps?.[id]?.route,
        due: j.steps?.[id]?.due,
      }));
    for (const { key, id } of j.deliveries?.[run] ?? []) {
      const c = j.cases[key];
      if (c && !c.hold && !c.done.includes(id))
        pending.push({ id, step: undefined, route: "thread", due: c.due || undefined });
    }
    return pending;
  });
}

export function mayResume(rt: Runtime, slug: string, t: Task) {
  const r = rt.store.get(slug)?.routines.routines.find((r) => r.id === t.routine?.id);
  return (
    !!r &&
    r.rev === t.routine?.rev &&
    !t.stoppedByPlugin &&
    !rt.disposed &&
    !pauseReason(rt, slug) &&
    !rt.store.require(slug).agent.archivedAt &&
    !r.paused &&
    !unapproved(r) &&
    scopeHashOf(r) === r.scopeHash &&
    (!t.routine.probe || probeApprovalValid(rt, slug, r.id, null, t))
  );
}
