import { expect, test } from "bun:test";
import { mentions } from "./mention.ts";

test("@Name matches the whole name only", () => {
  expect(mentions("спроси @Ann, пожалуйста", "Ann")).toBe(true);
  expect(mentions("@ann", "Ann")).toBe(true);
  expect(mentions("спроси @Anna", "Ann")).toBe(false);
  expect(mentions("mail@Ann.example.com", "Ann")).toBe(false);
  expect(mentions("попроси @Лиду.", "Лиду")).toBe(true);
  expect(mentions("попроси @Лидуся", "Лиду")).toBe(false);
  expect(mentions("ask @Travel Desk now", "Travel Desk")).toBe(true);
  expect(mentions("ask @C++ guy", "C++")).toBe(true);
});
