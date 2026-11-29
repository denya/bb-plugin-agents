// Owner-neutral defaults: a stranger's install names nobody and uses no shared memory.

import { expect, test } from "bun:test";
import { Hindsight } from "./hindsight.ts";
import { buildSeed } from "./seed.ts";

const input = {
  name: "Travel",
  identity: "Plans trips.",
  notes: [],
  state: "",
  bindings: [],
  projectName: () => null,
};

test("the seed names nobody unless ownerName is set", () => {
  const plain = buildSeed(input);
  expect(plain).not.toContain("The user's name is");
  expect(plain).toContain("one of the user's agents");
  expect(buildSeed({ ...input, ownerName: "Alex" })).toContain("The user's name is Alex.");
  expect(buildSeed({ ...input, ownerName: "A\nB" })).toContain("The user's name is A B.");
});

test("shared memory stays off without a bank, even with an address", () => {
  const cfg = { url: "https://hindsight.example.ts.net:8447", bank: "", headers: {}, writer: "w" };
  const off = new Hindsight(() => cfg);
  expect(off.configured()).toBe(false);
  const on = new Hindsight(() => ({ ...cfg, bank: "scratch" }));
  expect(on.configured()).toBe(true);
});
