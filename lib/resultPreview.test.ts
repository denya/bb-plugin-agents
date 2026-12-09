// AGT-447: a result folds only past 36 lines or 1.65 chat heights.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { measureResultCut } from "../ui/resultPreview.ts";

// No DOM in tests: block elements with fixed boxes, enough for measureResultCut.
class FakeElement {
  children: FakeElement[] = [];
  constructor(
    readonly tagName: string,
    private readonly top: number,
    private readonly bottom: number,
  ) {}
  getBoundingClientRect() {
    return { top: this.top, bottom: this.bottom };
  }
  getClientRects() {
    return [this.getBoundingClientRect()];
  }
  hasAttribute() {
    return false;
  }
  querySelector() {
    return null;
  }
  matches() {
    return false;
  }
}

const g = globalThis as unknown as Record<string, unknown>;
const saved = { HTMLElement: g.HTMLElement, getComputedStyle: g.getComputedStyle };
beforeAll(() => {
  g.HTMLElement = FakeElement;
  g.getComputedStyle = () => ({ lineHeight: "20px", fontSize: "14px" });
});
afterAll(() => {
  g.HTMLElement = saved.HTMLElement;
  g.getComputedStyle = saved.getComputedStyle;
});

/** A result of `lines` blocks of one 20 px line each, starting at 0. */
function result(lines: number): HTMLElement {
  const body = new FakeElement("DIV", 0, lines * 20);
  for (let i = 0; i < lines; i++) body.children.push(new FakeElement("DIV", i * 20, i * 20 + 20));
  return body as unknown as HTMLElement;
}

test("36 lines show whole; the 37th folds at 720 px; a short chat folds at 1.65 heights", () => {
  expect(measureResultCut(result(36), 2_000)).toBeUndefined();
  const cut = measureResultCut(result(37), 2_000);
  expect(cut?.bottom).toBe(720);
  expect(cut?.hidden).toHaveLength(1);
  // 1.65 × 400 = 660 px: the 34th line (660–680) is the first hidden.
  expect(measureResultCut(result(37), 400)?.bottom).toBe(660);
});
