import { describe, expect, test } from "bun:test";
import {
  DEFAULT_PART,
  HEADER_PARTS,
  MENU_PARTS,
  PARTS,
  type PanelPart,
  routinesLabel,
  SETTINGS_TABS,
  TOP_TABS,
  topTabOf,
} from "./agentNav.ts";

const ALL = Object.keys(PARTS) as PanelPart[];

describe("agent header", () => {
  test("keeps two icon buttons, Starred then Artifacts", () => {
    expect([...HEADER_PARTS]).toEqual(["starred", "files"]);
  });
  test("memory and routines are not header buttons", () => {
    expect(HEADER_PARTS).not.toContain("memory");
    expect(HEADER_PARTS).not.toContain("routines");
  });
  test("every part is reachable from the header or its menu, once", () => {
    const reach = [...HEADER_PARTS, ...MENU_PARTS];
    expect(new Set(reach).size).toBe(reach.length);
    expect([...reach].sort()).toEqual([...ALL].sort());
  });
  test("artifacts do not use a folder icon", () => {
    expect(PARTS.files.icon).not.toMatch(/folder/i);
    expect(PARTS.files.label).toBe("Artifacts");
  });
  test("routines label carries the active count", () => {
    expect(routinesLabel(0)).toBe("Routines");
    expect(routinesLabel(3)).toBe("Routines · 3 active");
  });
});

describe("agent tab", () => {
  test("three top tabs; memory and routines sit under Settings", () => {
    expect(TOP_TABS.map((t) => t.id)).toEqual(["starred", "files", "settings"]);
    expect(topTabOf("memory")).toBe("settings");
    expect(topTabOf("routines")).toBe("settings");
    expect(topTabOf("settings")).toBe("settings");
    expect(topTabOf("files")).toBe("files");
    expect(SETTINGS_TABS.map((t) => t.id)).toEqual(["settings", "memory", "routines"]);
  });
  test("every part has a tab", () => {
    const shown = new Set<PanelPart>([
      ...TOP_TABS.map((t) => t.id).filter((id) => id !== "settings"),
      ...SETTINGS_TABS.map((t) => t.id),
    ]);
    expect([...shown].sort()).toEqual([...ALL].sort());
  });
  test("opens on Starred, not Memory", () => {
    expect(DEFAULT_PART).toBe("starred");
  });
});
