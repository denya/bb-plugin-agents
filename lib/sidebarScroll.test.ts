import { expect, test } from "bun:test";
import {
  computeRevealScrollTop,
  isPanelOpenState,
  isSectionAutoExpanded,
} from "./sidebarScroll.ts";

test("computeRevealScrollTop preserves scroll when item is already visible", () => {
  expect(
    computeRevealScrollTop({
      containerTop: 100,
      containerHeight: 500,
      containerScrollTop: 240,
      containerScrollHeight: 1400,
      itemTop: 220,
      itemBottom: 276,
    }),
  ).toBeNull();
});

test("computeRevealScrollTop centers items above or below view and clamps within scroll bounds", () => {
  expect(
    computeRevealScrollTop({
      containerTop: 0,
      containerHeight: 500,
      containerScrollTop: 0,
      containerScrollHeight: 1500,
      itemTop: 900,
      itemBottom: 956,
    }),
  ).toBe(678);

  expect(
    computeRevealScrollTop({
      containerTop: 0,
      containerHeight: 500,
      containerScrollTop: 800,
      containerScrollHeight: 1500,
      itemTop: -700,
      itemBottom: -644,
    }),
  ).toBe(0);

  expect(
    computeRevealScrollTop({
      containerTop: 0,
      containerHeight: 500,
      containerScrollTop: 0,
      containerScrollHeight: 1500,
      itemTop: 1440,
      itemBottom: 1496,
    }),
  ).toBe(1000);

  // Partially clipped at the bottom edge still triggers reveal.
  expect(
    computeRevealScrollTop({
      containerTop: 100,
      containerHeight: 500,
      containerScrollTop: 100,
      containerScrollHeight: 1500,
      itemTop: 560,
      itemBottom: 616,
    }),
  ).toBe(338);

  // Non-scrollable list returns null.
  expect(
    computeRevealScrollTop({
      containerTop: 0,
      containerHeight: 500,
      containerScrollTop: 0,
      containerScrollHeight: 400,
      itemTop: 100,
      itemBottom: 156,
    }),
  ).toBeNull();
});

test("isSectionAutoExpanded opens collapsed section containing current unless manually folded", () => {
  expect(
    isSectionAutoExpanded({
      sectionId: "sec-1",
      collapsed: true,
      memberSlugs: ["alpha", "beta"],
      currentSlug: "beta",
      manuallyFoldedKey: null,
    }),
  ).toBe(true);

  expect(
    isSectionAutoExpanded({
      sectionId: "sec-1",
      collapsed: true,
      memberSlugs: ["alpha", "beta"],
      currentSlug: "gamma",
      manuallyFoldedKey: null,
    }),
  ).toBe(false);

  expect(
    isSectionAutoExpanded({
      sectionId: "sec-1",
      collapsed: true,
      memberSlugs: ["alpha", "beta"],
      currentSlug: "beta",
      manuallyFoldedKey: "sec-1:beta",
    }),
  ).toBe(false);

  expect(
    isSectionAutoExpanded({
      sectionId: "sec-1",
      collapsed: true,
      memberSlugs: ["alpha", "beta"],
      currentSlug: "alpha",
      manuallyFoldedKey: "sec-1:beta",
    }),
  ).toBe(true);

  expect(
    isSectionAutoExpanded({
      sectionId: "sec-1",
      collapsed: false,
      memberSlugs: ["alpha", "beta"],
      currentSlug: "beta",
      manuallyFoldedKey: null,
    }),
  ).toBe(false);
});

test("isPanelOpenState detects mobile drawer and desktop panel open states", () => {
  const attrs = (map: Record<string, string | null>) => ({
    getAttribute: (name: string) => map[name] ?? null,
  });

  expect(isPanelOpenState(null)).toBe(true);
  expect(isPanelOpenState(attrs({ "data-state": "open" }))).toBe(true);
  expect(isPanelOpenState(attrs({ "data-state": "closed" }))).toBe(false);
  expect(isPanelOpenState(attrs({ "data-sidebar-state": "expanded" }))).toBe(true);
  expect(isPanelOpenState(attrs({ "data-sidebar-state": "collapsed" }))).toBe(false);
});
