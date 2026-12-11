import { describe, expect, test } from "bun:test";
import { elapsed } from "./format.ts";

describe("elapsed", () => {
  const now = Date.parse("2026-12-11T12:00:00.000Z");

  test("formats seconds, minutes, hours, and days without spaces", () => {
    expect(elapsed("2026-12-11T12:00:00.000Z", now)).toBe("0s");
    expect(elapsed("2026-12-11T11:59:15.000Z", now)).toBe("45s");
    expect(elapsed("2026-12-11T11:58:00.000Z", now)).toBe("2m");
    expect(elapsed("2026-12-11T11:01:00.000Z", now)).toBe("59m");
    expect(elapsed("2026-12-11T10:00:00.000Z", now)).toBe("2h");
    expect(elapsed("2026-12-09T13:00:00.000Z", now)).toBe("47h");
    expect(elapsed("2026-12-09T12:00:00.000Z", now)).toBe("2d");
    expect(elapsed("2026-12-06T12:00:00.000Z", now)).toBe("5d");
  });

  test("returns empty string for null or invalid ISO", () => {
    expect(elapsed(null, now)).toBe("");
    expect(elapsed("", now)).toBe("");
    expect(elapsed("invalid-date", now)).toBe("");
  });
});
