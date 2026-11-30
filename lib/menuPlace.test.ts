import { describe, expect, test } from "bun:test";
import { placeMenu } from "./menuPlace.ts";

const view = { width: 360, height: 740 };
const size = { width: 176, height: 170 };

describe("menu placement", () => {
  test("opens under the trigger, right edges aligned", () => {
    const t = { top: 8, bottom: 40, left: 224, right: 256 };
    expect(placeMenu(t, size, view, "end")).toEqual({ top: 44, left: 80 });
  });
  test("stays inside a phone-width window on both sides", () => {
    const right = placeMenu({ top: 8, bottom: 40, left: 330, right: 362 }, size, view, "start");
    expect(right.left + size.width).toBeLessThanOrEqual(view.width - 8);
    const left = placeMenu({ top: 8, bottom: 40, left: 0, right: 30 }, size, view, "end");
    expect(left.left).toBe(8);
  });
  test("opens upwards when there is no room below", () => {
    const t = { top: 700, bottom: 730, left: 100, right: 130 };
    expect(placeMenu(t, size, view, "start").top).toBe(700 - 4 - size.height);
  });
});
