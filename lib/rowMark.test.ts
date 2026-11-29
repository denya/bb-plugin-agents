import { describe, expect, test } from "bun:test";
import { rowMark } from "./rowMark.ts";

const ini = (name: string) =>
  name
    .split(/\s+/)
    .map((w) => w[0] ?? "")
    .join("")
    .toUpperCase();

describe("rowMark", () => {
  test("nothing when the setting is off", () => {
    expect(rowMark({ name: "Movers", emoji: "🛂" }, false, ini)).toBeNull();
  });
  test("nothing for a thread without an agent", () => {
    expect(rowMark(null, true, ini)).toBeNull();
    expect(rowMark(undefined, true, ini)).toBeNull();
  });
  test("emoji only, full name in the tooltip", () => {
    expect(rowMark({ name: "Movers", emoji: "🛂" }, true, ini)).toEqual({
      glyph: "🛂",
      label: "Agent: Movers",
    });
  });
  test("initials when the agent has no emoji", () => {
    expect(rowMark({ name: "Front Desk", emoji: null }, true, ini)?.glyph).toBe("FD");
  });
  test("blank emoji falls back to initials", () => {
    expect(rowMark({ name: "Front Desk", emoji: "  " }, true, ini)?.glyph).toBe("FD");
  });
  test("no emoji and no initials: a question mark", () => {
    expect(rowMark({ name: "   ", emoji: null }, true, () => "")?.glyph).toBe("?");
  });
});
