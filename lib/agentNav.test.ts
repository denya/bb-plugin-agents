import { describe, expect, test } from "bun:test";
import {
  backgroundLabel,
  DEFAULT_PART,
  HEADER_PARTS,
  MENU_PARTS,
  PARTS,
  type PanelPart,
  routinesLabel,
  SETTINGS_TABS,
  TOP_TABS,
  type TopTab,
  topTabOf,
} from "./agentNav.ts";

const ALL = Object.keys(PARTS) as PanelPart[];

describe("agent header", () => {
  test("three icon buttons: Starred, Artifacts, Routines", () => {
    expect([...HEADER_PARTS]).toEqual(["starred", "files", "routines"]);
  });
  test("the ⋯ menu holds Threads, then Settings and its sub-tabs", () => {
    expect([...MENU_PARTS]).toEqual(["threads", "settings", "about", "memory", "skills"]);
    expect(topTabOf("threads")).toBe("threads");
    for (const part of MENU_PARTS.slice(1)) expect(topTabOf(part)).toBe("settings");
  });
  test("every part is reachable from the header or its menu, once", () => {
    const reach = [...HEADER_PARTS, ...MENU_PARTS];
    expect(new Set(reach).size).toBe(reach.length);
    expect([...reach].sort()).toEqual([...ALL].sort());
  });
  test("each header button opens its own top tab, under the same name", () => {
    for (const part of HEADER_PARTS) {
      expect(topTabOf(part)).toBe(part as TopTab);
      expect(TOP_TABS.find((t) => t.id === part)?.label).toBe(PARTS[part].label);
    }
  });
  test("artifacts do not use a folder icon", () => {
    expect(PARTS.files.icon).not.toMatch(/folder/i);
    expect(PARTS.files.label).toBe("Artifacts");
  });
  test("background work adds no header icon; the ⋯ menu line carries the live count", () => {
    expect([...HEADER_PARTS]).not.toContain("background");
    expect(backgroundLabel(false, 0)).toBe("Background work");
    expect(backgroundLabel(false, 4)).toBe("Background work · 4");
    expect(backgroundLabel(true, 4)).toBe("Hide background work · 4");
  });
  test("routines label carries the active count", () => {
    expect(routinesLabel(0)).toBe("Routines");
    expect(routinesLabel(3)).toBe("Routines · 3 active");
  });
});

describe("agent tab", () => {
  test("five top tabs; Routines and Threads are top level (B-068), the rest under Settings", () => {
    expect(TOP_TABS.map((t) => t.id)).toEqual([
      "starred",
      "files",
      "routines",
      "threads",
      "settings",
    ]);
    expect(topTabOf("routines")).toBe("routines");
    expect(topTabOf("memory")).toBe("settings");
    expect(topTabOf("skills")).toBe("settings");
    expect(topTabOf("threads")).toBe("threads");
    expect(topTabOf("settings")).toBe("settings");
    expect(topTabOf("files")).toBe("files");
    expect(SETTINGS_TABS.map((t) => t.id)).toEqual(["settings", "about", "memory", "skills"]);
  });
  test("every part has exactly one tab", () => {
    const shown = [
      ...TOP_TABS.map((t) => t.id).filter((id) => id !== "settings"),
      ...SETTINGS_TABS.map((t) => t.id),
    ];
    expect(new Set(shown).size).toBe(shown.length);
    expect([...shown].sort()).toEqual([...ALL].sort());
  });
  test("opens on Starred, not Memory", () => {
    expect(DEFAULT_PART).toBe("starred");
  });
});
