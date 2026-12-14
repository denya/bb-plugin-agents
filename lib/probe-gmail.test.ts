// Gmail probe source on a fake gws: no real mailbox is read here.
import { describe, expect, test } from "bun:test";
import { gmailBody, gmailGateway } from "./gmail-gateway.ts";
import {
  checkSource,
  GMAIL_KEY,
  GmailProbeError,
  type GmailSource,
  type GwsRunner,
  gmailQuery,
  isIncoming,
  parseGwsOut,
  readGmailTexts,
  readSource,
} from "./probe-sources.ts";

const NOW = Date.parse("2026-11-30T18:00:00Z");
const src: GmailSource = {
  kind: "gmail",
  from: ["buyer@example.org", "@lawfirm.example"],
  terms: ["Acme"],
};
const st = (
  cursor: Record<string, string> = {},
  seen: string[] = [],
  coveredUntil: string | null = null,
) => ({
  cursor,
  seen: new Set(seen),
  coveredUntil,
  since: "2026-11-30T12:00:00Z",
});

type Reply = { exit?: number; json: unknown };
/** A fake gws: answers by the API method; records every call. */
function fakeGws(by: Record<string, Reply | Reply[]>) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const run: GwsRunner = async (args) => {
    const method = args.slice(0, args.indexOf("--params")).join(" ");
    const params = JSON.parse(args[args.indexOf("--params") + 1] as string);
    calls.push({ method, params });
    const r = by[method];
    const one = Array.isArray(r) ? r.shift() : r;
    if (!one) throw new Error(`unexpected ${method}`);
    return { exit: one.exit ?? 0, json: one.json };
  };
  return { run, calls };
}
const added = (id: string, labelIds: string[]) => ({
  id: "1",
  messagesAdded: [{ message: { id, threadId: id, labelIds } }],
});
const HIST = "gmail users history list";
const LIST = "gmail users messages list";
const PROFILE = "gmail users getProfile";

describe("Gmail source", () => {
  test("checkSource: addresses or @domains, plain terms; lower-cased and deduplicated", () => {
    expect(
      checkSource(
        {
          kind: "gmail",
          from: ["A@Example.org", "a@example.org", "@x.es"],
          terms: ["Main  Street"],
        },
        { whatsappMessagesDb: "", telegramArchives: "" },
      ),
    ).toEqual({
      kind: "gmail",
      from: ["a@example.org", "@x.es"],
      terms: ["Main Street"],
    });
    expect(
      checkSource(
        { kind: "gmail", from: ['x" OR from:*'] },
        { whatsappMessagesDb: "", telegramArchives: "" },
      ),
    ).toMatch(/not a mail address/);
    expect(
      checkSource(
        { kind: "gmail", terms: ['a") OR ("b'] },
        { whatsappMessagesDb: "", telegramArchives: "" },
      ),
    ).toMatch(/not a term/);
  });
  test("the query is built from validated fields only", () => {
    expect(gmailQuery(src, 1000)).toBe(
      'in:inbox -in:drafts after:1000 (from:buyer@example.org OR from:@lawfirm.example OR "Acme")',
    );
    expect(gmailQuery({ kind: "gmail", from: [], terms: [] }, 5)).toBe(
      "in:inbox -in:drafts after:5 -from:me",
    );
  });
  test("stdout with a keyring line still parses", () => {
    expect(parseGwsOut('Using keyring backend: keyring\n{"historyId":"5"}')).toEqual({
      historyId: "5",
    });
    expect(parseGwsOut("nope")).toBeNull();
  });
  test("incoming = INBOX without SENT, DRAFT, SPAM, TRASH", () => {
    expect(isIncoming(["INBOX", "UNREAD"])).toBe(true);
    expect(isIncoming(["SENT", "INBOX"])).toBe(false);
    expect(isIncoming(["DRAFT"])).toBe(false);
  });
  test("first read seeds the mark from the profile, nothing is fresh", async () => {
    const g = fakeGws({ [PROFILE]: { json: { historyId: "5000100" } } });
    const r = await readSource(src, st(), NOW, undefined, g.run);
    expect(r.max).toEqual({ [GMAIL_KEY]: "5000100" });
    expect(r.fresh).toEqual([]);
  });
  test("no history: one call, quiet, the mark moves to the mailbox's id", async () => {
    const g = fakeGws({ [HIST]: { json: { historyId: "5000105" } } });
    const r = await readSource(src, st({ [GMAIL_KEY]: "5000100" }), NOW, undefined, g.run);
    expect(g.calls.length).toBe(1);
    expect(r.fresh).toEqual([]);
    expect(r.max[GMAIL_KEY]).toBe("5000105");
  });
  test("only own mail (sent, draft): no search, quiet", async () => {
    const g = fakeGws({
      [HIST]: {
        json: {
          history: [added("aaaaaa01", ["SENT"]), added("aaaaaa02", ["DRAFT"])],
          historyId: "5000102",
        },
      },
    });
    const r = await readSource(src, st({ [GMAIL_KEY]: "5000100" }), NOW, undefined, g.run);
    expect(g.calls.map((c) => c.method)).toEqual([HIST]);
    expect(r.fresh).toEqual([]);
  });
  test("incoming mail: Gmail's search picks the watched ones; the seen ring drops covered ids; pages followed", async () => {
    const g = fakeGws({
      [HIST]: [
        {
          json: {
            history: [added("aaaaaa01", ["INBOX"])],
            nextPageToken: "p2",
            historyId: "5000120",
          },
        },
        { json: { history: [added("aaaaaa04", ["INBOX", "UNREAD"])], historyId: "5000121" } },
      ],
      [LIST]: {
        json: { messages: [{ id: "aaaaaa01" }, { id: "aaaaaa09" }], resultSizeEstimate: 2 },
      },
    });
    const r = await readSource(
      src,
      st({ [GMAIL_KEY]: "5000100" }, ["gmail|aaaaaa09"], "2026-11-30T17:00:00Z"),
      NOW,
      undefined,
      g.run,
    );
    expect(r.max[GMAIL_KEY]).toBe("5000121");
    expect(r.fresh).toEqual([{ key: GMAIL_KEY, id: "gmail|aaaaaa01" }]);
    const q = String(g.calls.find((c) => c.method === LIST)?.params.q);
    // The window starts 10 min before the last settled run.
    expect(q).toContain(`after:${(Date.parse("2026-11-30T17:00:00Z") - 600_000) / 1000}`);
    expect(g.calls[1]?.params.pageToken).toBe("p2");
  });
  test("an expired mark (404): new mark from the profile first, then the search alone", async () => {
    const g = fakeGws({
      [HIST]: { exit: 1, json: { error: { code: 404, reason: "notFound" } } },
      [PROFILE]: { json: { historyId: "6000000" } },
      [LIST]: { json: { messages: [{ id: "bbbbbb01" }] } },
    });
    const r = await readSource(src, st({ [GMAIL_KEY]: "1" }), NOW, undefined, g.run);
    expect(g.calls.map((c) => c.method)).toEqual([HIST, PROFILE, LIST]);
    expect(r.max[GMAIL_KEY]).toBe("6000000");
    expect(r.fresh.map((f) => f.id)).toEqual(["gmail|bbbbbb01"]);
  });
  test("401 or missing credentials: an auth error (no fast retries); 5xx: transient", async () => {
    for (const reply of [
      { exit: 1, json: { error: { code: 401, reason: "authError" } } },
      { exit: 2, json: { error: { code: 401 } } },
    ]) {
      const g = fakeGws({ [HIST]: reply });
      const err = await readSource(src, st({ [GMAIL_KEY]: "5" }), NOW, undefined, g.run).catch(
        (e) => e,
      );
      expect(err).toBeInstanceOf(GmailProbeError);
      expect((err as GmailProbeError).kind).toBe("auth");
    }
    const g = fakeGws({ [HIST]: { exit: 1, json: { error: { code: 503 } } } });
    const err = await readSource(src, st({ [GMAIL_KEY]: "5" }), NOW, undefined, g.run).catch(
      (e) => e,
    );
    expect((err as GmailProbeError).kind).toBe("transient");
    for (const [code, reason] of [
      [404, "unknown"],
      [401, "authError"],
      [403, "quotaExceeded"],
      [429, "notFound"],
      [503, "notFound"],
      [404, "notFound"],
    ] as const) {
      const error = await readGmailTexts(["gmail|abcdef"], async () => ({
        exit: 1,
        json: { error: { code, reason } },
      })).catch((e) => e);
      expect(error).toBeInstanceOf(GmailProbeError);
      expect(error.missingMessage).toBe(code === 404 && reason === "notFound");
    }
  });
});

test("Gmail gateway coalesces identical polls and retains metadata for one hour", async () => {
  let now = NOW;
  const g = fakeGws({
    [HIST]: { json: { historyId: "5", history: [] } },
    "gmail users messages get": { json: { snippet: "fixture" } },
  });
  const run = gmailGateway(g.run, {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });
  const poll = () => readSource(src, st({ [GMAIL_KEY]: "5" }), now, undefined, run);
  await Promise.all([poll(), poll()]);
  await poll();
  expect(g.calls.filter((c) => c.method === HIST)).toHaveLength(1);
  await readSource(src, { ...st({ [GMAIL_KEY]: "5" }), freshGmail: true }, now, undefined, run);
  expect(g.calls.filter((c) => c.method === HIST)).toHaveLength(2);
  now += 60_001;
  await poll();
  expect(g.calls.filter((c) => c.method === HIST)).toHaveLength(3);
  await readGmailTexts(["gmail|abcdef"], run);
  now += 59 * 60_000;
  await readGmailTexts(["gmail|abcdef"], run);
  expect(g.calls.filter((c) => c.method.endsWith("get"))).toHaveLength(1);
  now += 60_001;
  await readGmailTexts(["gmail|abcdef"], run);
  expect(g.calls.filter((c) => c.method.endsWith("get"))).toHaveLength(2);
});

test("Gmail gateway shares quota backoff, honors Retry-After, and resets after success", async () => {
  let now = NOW;
  const replies: Awaited<ReturnType<GwsRunner>>[] = [
    { exit: 1, json: { error: { code: 429, message: "private@example.org" } } },
    { exit: 1, json: { error: { code: 403, errors: [{ reason: "userRateLimitExceeded" }] } } },
    { exit: 1, json: { error: { code: 403, reason: "quotaExceeded" } }, retryAfter: "30" },
    { exit: 0, json: { historyId: "6" } },
    { exit: 1, json: { error: { code: 429 } } },
  ];
  let calls = 0;
  const run = gmailGateway(
    async () => {
      calls += 1;
      const r = replies.shift();
      if (!r) throw new Error("unexpected call");
      return r;
    },
    {
      now: () => now,
      random: () => 0,
      sleep: async (ms) => {
        now += ms;
      },
    },
  );
  const args = ["gmail", "users", "history", "list"];
  const wait = async (ms: number) => {
    const err = await run(args).catch((e) => e);
    expect(err).toMatchObject({ kind: "rate", retryAt: now + ms });
    expect(err.message).not.toContain("private@example.org");
    const count = calls;
    const other = await readGmailTexts(["gmail|abcdef"], run).catch((e) => e);
    expect(other.kind).toBe("rate");
    expect(calls).toBe(count);
    now += ms;
  };
  await wait(1000);
  await wait(2000);
  await wait(30_000);
  expect((await run(args)).json).toEqual({ historyId: "6" });
  now += 250;
  const refreshed = [...args, "--params", "{}"];
  await expect(run(refreshed)).rejects.toMatchObject({ kind: "rate", retryAt: now + 1000 });
  expect(calls).toBe(5);

  expect(() =>
    gmailBody(
      { exit: 1, json: { error: { code: 403, reason: "insufficientPermissions" } } },
      args,
      now,
    ),
  ).toThrow(expect.objectContaining({ kind: "auth" }));
  const when = new Date(now + 70_000).toISOString();
  expect(() =>
    gmailBody(
      {
        exit: 1,
        json: { error: { status: "RESOURCE_EXHAUSTED", message: `Retry after ${when}.` } },
      },
      args,
      now,
    ),
  ).toThrow(expect.objectContaining({ kind: "rate", retryAt: now + 70_000 }));
});

test("Gmail gateway limits 1000 distinct calls to 300 units per rolling minute with one request in flight", async () => {
  let now = NOW;
  let active = 0;
  let peak = 0;
  const starts: number[] = [];
  const run = gmailGateway(
    async () => {
      starts.push(now);
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      return { exit: 0, json: {} };
    },
    {
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
  );
  const invoke = async (i: number) => {
    const args = [
      "gmail",
      "users",
      "messages",
      "get",
      "--params",
      JSON.stringify({ id: i, format: "metadata" }),
    ];
    for (;;) {
      try {
        await run(args);
        return;
      } catch (err) {
        if (!(err instanceof GmailProbeError) || err.kind !== "rate" || !err.retryAt) throw err;
        now = Math.max(now, err.retryAt);
      }
    }
  };
  await Promise.all([invoke(0), invoke(1), invoke(2)]);
  for (let i = 3; i < 1000; i++) await invoke(i);
  expect(peak).toBe(1);
  expect(starts).toHaveLength(1000);
  expect(starts.every((at, i) => i === 0 || at - (starts[i - 1] ?? at) >= 250)).toBe(true);
  expect(starts.every((at, i) => i < 15 || at - (starts[i - 15] ?? at) >= 60_000)).toBe(true);
});
