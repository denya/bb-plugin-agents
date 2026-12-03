// AGT-328: a slow or failing shared memory says why. Recall waits 20 s, retries once
// after a timeout, a network error or 502/503/504 (never after a 4xx), and the reason
// names the kind of failure without a URL, header or token.
import { expect, test } from "bun:test";
import { cleanDetail, Hindsight, type HindsightError, RECALL_TIMEOUT_MS } from "./hindsight.ts";
import { recallFailure } from "./memsync.ts";

const URL_ = "https://memory.example.ts.net:8447";

function hs(answers: Array<() => Promise<Response>>) {
  const seen: number[] = [];
  const h = new Hindsight(
    () => ({ url: URL_, bank: "b", headers: { Authorization: "Bearer s3cret" }, writer: "w" }),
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

const timeout = () =>
  Promise.reject(Object.assign(new Error("The operation timed out."), { name: "TimeoutError" }));
const status = (n: number) => () => Promise.resolve(new Response("busy", { status: n }));
const ok = () => Promise.resolve(Response.json({ results: [{ text: "Fact one" }] }));

async function fail(p: Promise<unknown>): Promise<HindsightError> {
  try {
    await p;
  } catch (e) {
    return e as HindsightError;
  }
  throw new Error("expected a failure");
}

test("a timeout is retried once; two timeouts say so", async () => {
  expect(RECALL_TIMEOUT_MS).toBe(20_000);
  let { h, seen } = hs([timeout, ok]);
  expect(await h.recall("q", [])).toHaveLength(1);
  expect(seen).toHaveLength(2);
  ({ h, seen } = hs([timeout, timeout]));
  const e = await fail(h.recall("q", []));
  expect(seen).toHaveLength(2);
  expect(recallFailure(e)).toBe("Shared memory did not answer in 20 s (tried twice).");
});

test("502/503/504 and network errors are retried; a 4xx is not", async () => {
  let { h, seen } = hs([status(503), status(503)]);
  expect(recallFailure(await fail(h.recall("q", [])))).toBe(
    "Shared memory answered HTTP 503 (tried twice).",
  );
  expect(seen).toHaveLength(2);
  ({ h, seen } = hs([status(400)]));
  expect(recallFailure(await fail(h.recall("q", [])))).toBe("Shared memory answered HTTP 400.");
  expect(seen).toHaveLength(1);
  ({ h, seen } = hs([status(500)]));
  await fail(h.recall("q", []));
  expect(seen).toHaveLength(1);
  const refused = () =>
    Promise.reject(new Error(`Unable to connect. Is the computer able to access ${URL_}/v1/x?`));
  ({ h, seen } = hs([refused, refused]));
  const msg = recallFailure(await fail(h.recall("q", [])));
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
