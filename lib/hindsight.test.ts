import { expect, test } from "bun:test";
import {
  cleanDetail,
  Hindsight,
  type HindsightError,
  hindsightBase,
  RECALL_TIMEOUT_MS,
} from "./hindsight.ts";
import { recallFailure } from "./memsync.ts";

test("only https on the tailnet; no credentials; trailing dot handled", () => {
  for (const bad of [
    "https://example.com",
    "http://host.example.ts.net",
    "https://user:pass@host.example.ts.net",
    "https://evil.com.",
    "https://ts.net.evil.com",
    "https://8.8.8.8",
  ])
    expect(hindsightBase(bad), bad).toMatchObject({ ok: false });
  expect(hindsightBase("https://Host.example.ts.net.:8447/")).toEqual({
    ok: true,
    base: "https://host.example.ts.net:8447",
  });
  expect(hindsightBase("https://100.100.100.100")).toMatchObject({ ok: true });
});

const HS_URL = "https://memory.example.ts.net:8447";

function hs(answers: Array<() => Promise<Response>>) {
  const seen: number[] = [];
  const h = new Hindsight(
    () => ({ url: HS_URL, bank: "b", headers: { Authorization: "Bearer s3cret" }, writer: "w" }),
    async (_u, init) => {
      seen.push(init.signal ? 1 : 0);
      const next = answers.shift();
      if (!next) throw new Error("no more answers");
      return next();
    },
  );
  h.retryDelayMs = 0;
  return { h, seen };
}

const hsTimeout = () =>
  Promise.reject(Object.assign(new Error("The operation timed out."), { name: "TimeoutError" }));
const hsStatus = (n: number) => () => Promise.resolve(new Response("busy", { status: n }));
const hsOk = () => Promise.resolve(Response.json({ results: [{ text: "Fact one" }] }));

async function hsFail(p: Promise<unknown>): Promise<HindsightError> {
  try {
    await p;
  } catch (e) {
    return e as HindsightError;
  }
  throw new Error("expected a failure");
}

test("a timeout is retried once; two timeouts say so", async () => {
  expect(RECALL_TIMEOUT_MS).toBe(20_000);
  let { h, seen } = hs([hsTimeout, hsOk]);
  expect(await h.recall("q", [])).toHaveLength(1);
  expect(seen).toHaveLength(2);
  ({ h, seen } = hs([hsTimeout, hsTimeout]));
  const e = await hsFail(h.recall("q", []));
  expect(seen).toHaveLength(2);
  expect(recallFailure(e)).toBe("Shared memory did not answer in 20 s (tried twice).");
});

test("502/503/504 and network errors are retried; a 4xx is not", async () => {
  let { h, seen } = hs([hsStatus(503), hsStatus(503)]);
  expect(recallFailure(await hsFail(h.recall("q", [])))).toBe(
    "Shared memory answered HTTP 503 (tried twice).",
  );
  expect(seen).toHaveLength(2);
  ({ h, seen } = hs([hsStatus(400)]));
  expect(recallFailure(await hsFail(h.recall("q", [])))).toBe("Shared memory answered HTTP 400.");
  expect(seen).toHaveLength(1);
  ({ h, seen } = hs([hsStatus(500)]));
  await hsFail(h.recall("q", []));
  expect(seen).toHaveLength(1);
  const refused = () =>
    Promise.reject(new Error(`Unable to connect. Is the computer able to access ${HS_URL}/v1/x?`));
  ({ h, seen } = hs([refused, refused]));
  const msg = recallFailure(await hsFail(h.recall("q", [])));
  expect(seen).toHaveLength(2);
  expect(msg).toStartWith("Shared memory can't be reached: Unable to connect.");
  expect(msg).not.toContain("example");
  expect(msg).not.toContain("s3cret");
});

test("the detail hides addresses and tokens and stays short", () => {
  expect(cleanDetail("connect ECONNREFUSED 192.0.2.7:8447")).toBe(
    "connect ECONNREFUSED the server",
  );
  expect(cleanDetail("bad token=abc123 at https://h.example/x")).toBe("bad [hidden] at the server");
  expect(cleanDetail("x".repeat(200))).toHaveLength(80);
});
