// AGT-447: a result folds only past 36 lines or 1.65 chat heights.

import { afterAll, beforeAll, expect, test } from "bun:test";
import { measureResultCut } from "../ui/resultPreview.ts";

// No DOM in tests: block elements with fixed boxes, enough for measureResultCut.
class FakeElement {
  children: FakeElement[] = [];
  attrs: Record<string, string> = {};
  constructor(
    readonly tagName: string,
    private readonly top: number,
    private readonly bottom: number,
    attrs?: Record<string, string>,
  ) {
    if (attrs) this.attrs = attrs;
  }
  getBoundingClientRect() {
    return { top: this.top, bottom: this.bottom };
  }
  getClientRects() {
    return [this.getBoundingClientRect()];
  }
  hasAttribute(name: string) {
    return name in this.attrs;
  }
  querySelector(selector: string) {
    if (selector === "[data-task-expanded]") {
      for (const child of this.children) {
        if (child.hasAttribute("data-task-expanded") || child.querySelector(selector)) return child;
      }
    }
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

test("an expanded task card inside a worker result is never folded away", () => {
  // Intro (20 px) + expanded task card (1100 px) + short outro (20 px) = 1140 px > 720 px limit.
  const body = new FakeElement("DIV", 0, 1140);
  body.children.push(new FakeElement("DIV", 0, 20));
  body.children.push(new FakeElement("DIV", 20, 1120, { "data-task-expanded": "true" }));
  body.children.push(new FakeElement("DIV", 1120, 1140));
  expect(measureResultCut(body as unknown as HTMLElement, 2_000)).toBeUndefined();

  // If 36 more 20 px lines follow the expanded card (total 1860 px), only the overflow past the card folds.
  const withOverflow = new FakeElement("DIV", 0, 1860);
  withOverflow.children.push(new FakeElement("DIV", 0, 20));
  withOverflow.children.push(new FakeElement("DIV", 20, 1120, { "data-task-expanded": "true" }));
  for (let i = 0; i < 37; i++) {
    withOverflow.children.push(new FakeElement("DIV", 1120 + i * 20, 1140 + i * 20));
  }
  const cut = measureResultCut(withOverflow as unknown as HTMLElement, 2_000);
  // Limit = 720 + 1100 = 1820; 35 lines after card reach 1820, the 36th (1820–1840) is first hidden.
  expect(cut?.bottom).toBe(1820);
  expect(cut?.hidden).toHaveLength(2);
});

test("AGT-530: measureResultCut measures only the main answer and ignores data-result-details flattening", () => {
  // Short main answer (5 lines = 100 px) never folds; details live outside content behind TechnicalDetails.
  expect(measureResultCut(result(5), 2_000)).toBeUndefined();
  // Long main answer (40 lines = 800 px) still folds at 720 px independently of TechnicalDetails.
  const cut = measureResultCut(result(40), 2_000);
  expect(cut?.bottom).toBe(720);
  expect(cut?.hidden).toHaveLength(4);
});
