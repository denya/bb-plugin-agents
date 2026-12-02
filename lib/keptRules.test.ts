// P0 (Lead 02.12 14:13), kept 2 of 3: no private data in the public repository.
import { expect, test } from "bun:test";
import { scanText } from "../scripts/privacy-guard.ts";

test("P0 kept 2: a private value or a secret in a public file is caught by the privacy guard", () => {
  expect(scanText("a.md", "call Jane Q. Example", ["Jane Q. Example"], [])).toEqual([
    "a.md: a private value (15 chars)",
  ]);
  expect(scanText("c.md", "nothing private here", ["Jane Q. Example"], [])).toEqual([]);
});
