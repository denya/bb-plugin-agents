type Json = Record<string, unknown>;
export type GwsResult = { exit: number; json: unknown; retryAfter?: string };
type GwsRead = { beforeStart?: () => void; uncached?: boolean };
export type GwsRunner = (args: string[], read?: GwsRead) => Promise<GwsResult>;

const costs = {
  getProfile: 1,
  "history.list": 2,
  "messages.list": 5,
  "messages.get": 20,
} as const;
type Method = keyof typeof costs;
const MINUTE = 60_000;
const LIMIT = 300;
const MIN_GAP = 250;
const MAX_WAIT = 10_000;
const RATE_REASONS = [
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "quotaExceeded",
  "dailyLimitExceeded",
];
const AUTH_REASONS = ["insufficientPermissions", "forbidden", "authError", "accessNotConfigured"];
const obj = (x: unknown): Json => (x && typeof x === "object" ? (x as Json) : {});

export class GmailProbeError extends Error {
  constructor(
    readonly kind: "auth" | "transient" | "rate",
    message: string,
    readonly retryAt?: number,
    readonly httpCode?: number,
    readonly missingMessage = false,
  ) {
    super(message);
  }
}

function gmailMethod(args: readonly string[]): Method | undefined {
  const key = args[2] === "getProfile" ? args[2] : `${args[2]}.${args[3]}`;
  if (args[0] !== "gmail" || args[1] !== "users" || !Object.hasOwn(costs, key)) return;
  return key as Method;
}

function retryAt(value: unknown, now: number): number {
  if (typeof value !== "string" && typeof value !== "number") return 0;
  const text = String(value).trim();
  const at = /^\d+(?:\.\d+)?s?$/.test(text)
    ? now + Number.parseFloat(text) * 1000
    : Date.parse(text);
  return Number.isFinite(at) && at < 8.64e15 ? at : 0;
}

/** Never include raw provider messages or parameters in an error visible to the plugin. */
export function gmailBody(result: GwsResult, args: string[], now = Date.now()): Json {
  const body = obj(result.json);
  const error = obj(body.error);
  const rawCode = Number(error.code);
  const code = Number.isInteger(rawCode) && rawCode >= 100 && rawCode <= 599 ? rawCode : 0;
  const candidates = [
    error.reason,
    ...(Array.isArray(error.errors) ? error.errors.map((e) => obj(e).reason) : []),
    ...(Array.isArray(error.details) ? error.details.map((e) => obj(e).reason) : []),
  ];
  const limit = RATE_REASONS.find((r) => candidates.includes(r));
  const resourceLimit =
    error.status === "RESOURCE_EXHAUSTED" || candidates.includes("RESOURCE_EXHAUSTED");
  const method = gmailMethod(args) ?? "read";
  const reason =
    limit ??
    (resourceLimit ? "RESOURCE_EXHAUSTED" : AUTH_REASONS.find((r) => candidates.includes(r)));
  const label = `Gmail ${method}${code ? ` HTTP ${code}` : ""}${reason ? ` ${reason}` : ""}`;
  if (code === 429 || (code === 403 && limit) || resourceLimit) {
    const message = typeof error.message === "string" ? error.message : "";
    const retryTime =
      /\bretry\s+after\s+(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)|\d+(?:\.\d+)?(?:\s*(?:seconds?|s)\b)?)/i.exec(
        message,
      )?.[1];
    const retryInfo = Array.isArray(error.details)
      ? error.details.map((item) => obj(item).retryDelay)
      : [];
    const until = Math.max(
      ...[
        result.retryAfter,
        error.retryAfter,
        body.retryAfter,
        obj(body.headers)["retry-after"],
        retryTime?.replace(/\s*seconds?$/i, "s"),
        ...retryInfo,
      ].map((value) => retryAt(value, now)),
    );
    throw new GmailProbeError("rate", label, Math.max(now + 1000, until), code || undefined);
  }
  if (code === 401 || code === 403 || result.exit === 2)
    throw new GmailProbeError("auth", label, undefined, code || undefined);
  if (code || result.exit !== 0)
    throw new GmailProbeError(
      "transient",
      `${label} (gws exit ${result.exit})`,
      undefined,
      code || undefined,
      method === "messages.get" &&
        code === 404 &&
        (candidates.includes("notFound") || error.status === "NOT_FOUND"),
    );
  if (!result.json || typeof result.json !== "object")
    throw new GmailProbeError("transient", `${label} returned invalid JSON`);
  return body;
}

type GatewayOptions = {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  log?: (line: string) => void;
  scope?: () => string;
};

/** The plugin has one configured mailbox ("me"). Every reader shares this gate. */
export function gmailGateway(run: GwsRunner, opts: GatewayOptions = {}): GwsRunner {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const random = opts.random ?? Math.random;
  const history: { at: number; units: number }[] = [];
  const polls = new Map<string, { until: number; result: GwsResult }>();
  const metadata = new Map<string, { until: number; result: GwsResult }>();
  const inflight = new Map<string, Promise<GwsResult>>();
  let tail = Promise.resolve();
  let lastStart = -Infinity;
  let cool: GmailProbeError | null = null;
  let rateRun = 0;
  let windowAt = now();
  let rates = 0;
  let pauseMs = 0;
  const counts = new Map<Method, number>();

  function summary(at: number) {
    if (at - windowAt < 60 * MINUTE) return;
    if (counts.size) {
      const methods = [...counts].map(
        ([name, count]) => `${name}=${count} calls/${count * costs[name]} units`,
      );
      opts.log?.(`Gmail gateway: ${methods.join(", ")}; rate=${rates}; pauseMs=${pauseMs}`);
    }
    windowAt = at;
    rates = 0;
    pauseMs = 0;
    counts.clear();
  }

  function available(at: number, units: number): number {
    while (history[0] && history[0].at <= at - MINUTE) history.shift();
    let used = history.reduce((total, entry) => total + entry.units, 0);
    if (used + units <= LIMIT) return at;
    for (const entry of history) {
      used -= entry.units;
      if (used + units <= LIMIT) return entry.at + MINUTE;
    }
    return at;
  }

  const budgetWait = (method: Method, at: number) =>
    new GmailProbeError(
      "rate",
      `Gmail ${method} local queue/budget wait`,
      Math.max(at, now() + 1000),
    );

  return (args, read) => {
    const method = gmailMethod(args);
    if (!method)
      return Promise.reject(new GmailProbeError("transient", "Unsupported Gmail probe read"));
    const scope = opts.scope?.() ?? "";
    const key = JSON.stringify([scope, args]);
    const cache = method === "messages.get" ? metadata : method === "getProfile" ? null : polls;
    const cached = !read?.uncached && cache?.get(key);
    if (cached) {
      cache?.delete(key);
      if (cached.until > now()) {
        cache?.set(key, cached);
        return Promise.resolve(cached.result);
      }
    }
    const flightKey = read?.uncached ? `fresh:${key}` : key;
    const waiting = inflight.get(flightKey);
    if (waiting) return waiting;
    if (cool && (cool.retryAt ?? 0) > now()) return Promise.reject(cool);
    const deadline = now() + MAX_WAIT;
    let timer: ReturnType<typeof setTimeout>;
    let expired = false;
    const work = new Promise<GwsResult>((resolve, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(budgetWait(method, now()));
      }, MAX_WAIT);
      const job = tail.then(async () => {
        try {
          if (expired) return;
          let at = now();
          if (cool && (cool.retryAt ?? 0) > at) throw cool;
          const ready = Math.max(available(at, costs[method]), lastStart + MIN_GAP);
          if (ready > deadline) throw budgetWait(method, ready);
          if (ready > at) await sleep(ready - at);
          if (expired) return;
          at = now();
          if (at > deadline) throw budgetWait(method, at);
          if ((opts.scope?.() ?? "") !== scope)
            throw new GmailProbeError("transient", `Gmail ${method} configuration changed`);
          read?.beforeStart?.();
          clearTimeout(timer);
          summary(at);
          lastStart = at;
          counts.set(method, (counts.get(method) ?? 0) + 1);
          try {
            const result = await run(args);
            gmailBody(result, args, now());
            cool = null;
            rateRun = 0;
            const ttl = method === "messages.get" ? 60 * MINUTE : MINUTE;
            cache?.set(key, { until: now() + ttl, result });
            if (cache && cache.size > (method === "messages.get" ? 500 : 128)) {
              const first = cache.keys().next().value;
              if (first !== undefined) cache.delete(first);
            }
            resolve(result);
          } catch (error) {
            if (!(error instanceof GmailProbeError) || error.kind !== "rate") throw error;
            const at = now();
            const delay = Math.min(
              64_000,
              1000 * 2 ** Math.min(rateRun, 6) + Math.floor(random() * 1000),
            );
            rateRun += 1;
            const until = Math.max(at + delay, error.retryAt ?? 0);
            rates += 1;
            pauseMs += until - at;
            cool = new GmailProbeError("rate", error.message, until, error.httpCode);
            throw cool;
          } finally {
            // Reserve from completion: the HTTP request can start after the CLI process does.
            history.push({ at: now(), units: costs[method] });
          }
        } catch (error) {
          reject(error);
        } finally {
          clearTimeout(timer);
        }
      });
      tail = job.catch(() => undefined);
    }).finally(() => inflight.delete(flightKey));
    inflight.set(flightKey, work);
    return work;
  };
}

export function gmailErrorDetail(err: GmailProbeError, now: number) {
  return `${err.message}${err.retryAt ? `; retry in ${Math.max(1, Math.ceil((err.retryAt - now) / 1000))} s` : ""}`;
}
