// B-219 (AGT-198): pre-check refusals are answers, not errors; red stays for faults.

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { metric, readStats, statsText } from "./metrics.ts";
import { declined, failed, firstRefusal } from "./toolGate.ts";

test("a refusal is isError: false; a thrown fault is isError: true", () => {
  expect(declined("«Forge» asked for that work and decides its changes.")).toEqual({
    content: [{ type: "text", text: "«Forge» asked for that work and decides its changes." }],
    isError: false,
  });
  expect(failed("boom").isError).toBe(true);
  expect(declined("x".repeat(5000)).content[0]?.text).toHaveLength(4000);
});

test("firstRefusal keeps the order, names the check and stops at the first refusal", () => {
  const ran: string[] = [];
  const check = (code: string, out: string | null) => () => {
    ran.push(code);
    return out;
  };
  expect(
    firstRefusal([
      ["exchange", check("exchange", null)],
      ["routine", check("routine", "A routine run cannot do that.")],
      ["thread-text", check("thread-text", "never")],
    ]),
  ).toEqual({ code: "routine", text: "A routine run cannot do that." });
  expect(ran).toEqual(["exchange", "routine"]);
  expect(firstRefusal([["exchange", () => null]])).toBeNull();
});

test("the server wrapper sends pre-check refusals as declined and keeps fail() for the catch", () => {
  const src = readFileSync(join(import.meta.dir, "..", "server.ts"), "utf8");
  const start = src.indexOf("async execute(args, ctx)");
  const body = src.slice(start, src.indexOf("const where = ", start));
  expect(body).toContain("return declined(refusal.text)");
  expect(body).toContain('return declined("No request from the user is being handled.")');
  // fail() only for a thrown exception.
  expect(body.match(/\bfail\(/g)).toHaveLength(1);
  expect(body).toMatch(/catch \(err\) \{\s*return fail\(err\);/);
  expect(body.match(/kind: "refusal", check: "tool"/g)).toHaveLength(2);
});

/** A literal or a conditional that sets the error level, or a level passed as an argument (type unions skipped). */
const LEVEL_ERROR = /level: (?!"info" \| "error")[^,\n]*"error"|notice\([^;]*?, "error"\)/g;

test('level: "error" appears only at the known fault sites', () => {
  // Each site is a real fault (§6 of the request-lifecycle spec): a refusal
  // or a disagreement between agents never gets one.
  const allowed: Record<string, number> = {
    "caseDelivery.ts": 1, // a case delivery stopped and needs the user (AGT-596)
    "exchange.ts": 1, // ask(): delivery failed
    "migrate.ts": 2, // store migration failed
    "probes.ts": 3, // a probe's source failed, its run cannot start (AGT-568), or its run record vanished (AGT-614)
    "routines.ts": 2, // a routine paused after failed runs, or its run cannot start
    // spawn refused by BB, a mixed turn lost the user's message, a turn failed,
    // handOffLater only when ask() threw, the desk watch's stuck turn (AGT-260),
    // a thread that stays unreadable, and a desk's reply given up as unread (AGT-605)
    "runtime.ts": 7,
    "send.ts": 1, // a routine's own message failed, hangs or is in doubt (AGT-606)
    "verify.ts": 1, // the send check itself failed
  };
  const dir = import.meta.dir;
  const found: Record<string, number> = {};
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".ts") || f.endsWith(".test.ts") || f === "fakes.ts") continue;
    const n = readFileSync(join(dir, f), "utf8").match(LEVEL_ERROR)?.length ?? 0;
    if (n) found[f] = n;
  }
  const server = readFileSync(join(dir, "..", "server.ts"), "utf8").match(LEVEL_ERROR);
  expect(server).toBeNull();
  expect(found).toEqual(allowed);
  const rt = readFileSync(join(dir, "runtime.ts"), "utf8");
  expect(rt).toContain('level: thrown ? "error" : "info"');
});

test("handoff and tool refusals are counted by code in stats", async () => {
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(join(tmpdir(), "b219-"));
  const now = Date.now();
  await metric(root, "s", { kind: "refusal", check: "handoff", reason: "refused" }, undefined, now);
  await metric(root, "s", { kind: "refusal", check: "tool", reason: "exchange" }, undefined, now);
  await metric(root, "s", { kind: "refusal", check: "tool", reason: "exchange" }, undefined, now);
  const s = await readStats(root, 7, now);
  expect(s.refusals).toEqual({ "handoff:refused": 1, "tool:exchange": 2 });
  expect(statsText(s)).toContain("tool:exchange 2, handoff:refused 1");
});
