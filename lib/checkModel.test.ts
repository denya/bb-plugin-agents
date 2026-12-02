// AGT-260 (Security, medium): with no send-check model resolved yet the send
// is blocked, never sent unchecked as an ordinary outage would be.

import { expect, test } from "bun:test";
import { policy } from "./verify.ts";

const plain = { client: false, trusted: false, tainted: false };

test("no check model: blocked even in a plain thread", () => {
  const g = policy(
    { outage: "no check model is available yet", model: "none", ms: 0, noModel: true },
    plain,
  );
  expect("block" in g).toBe(true);
});

test("an ordinary outage in a plain thread still sends with a note", () => {
  const g = policy({ outage: "timeout", model: "m", ms: 1 }, plain);
  expect("send" in g).toBe(true);
});
