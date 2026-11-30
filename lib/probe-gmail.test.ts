// Gmail probe source on a fake gws: no real mailbox is read here.
import { describe, expect, test } from "bun:test";
import {
  checkSource,
  GMAIL_KEY,
  GmailProbeError,
  type GmailSource,
  type GwsRunner,
  gmailQuery,
  isIncoming,
  parseGwsOut,
  readSource,
} from "./probe-sources.ts";

const NOW = Date.parse("2026-11-30T18:00:00Z");
const src: GmailSource = {
  kind: "gmail",
  from: ["buyer@example.org", "@lawfirm.example"],
  terms: ["Cafe"],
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
          terms: ["Santa  Caterina"],
        },
        { whatsappMessagesDb: "", telegramArchives: "" },
      ),
    ).toEqual({
      kind: "gmail",
      from: ["a@example.org", "@x.es"],
      terms: ["Santa Caterina"],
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
      'in:inbox -in:drafts after:1000 (from:buyer@example.org OR from:@lawfirm.example OR "Cafe")',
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
      [LIST]: [
        { json: { messages: [{ id: "bbbbbb01" }] } },
        { json: { messages: [{ id: "bbbbbb01" }] } },
      ],
    });
    const r = await readSource(src, st({ [GMAIL_KEY]: "1" }), NOW, undefined, g.run);
    expect(g.calls.map((c) => c.method).slice(0, 2)).toEqual([HIST, PROFILE]);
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
  });
});
