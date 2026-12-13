import { describe, expect, test } from "bun:test";
import { rpcContract } from "../contract.ts";
import { sectionsSaveInput, setBindingWrite } from "./uiRpcInput.ts";

function assertStrictJson(value: unknown, path = "$input"): void {
  if (value === null || typeof value === "boolean" || typeof value === "string") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${path} is not a finite JSON number`);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertStrictJson(value[i], `${path}[${i}]`);
    return;
  }
  if (typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined) throw new Error(`${path}.${key} is not a JSON value`);
      assertStrictJson(entry, `${path}.${key}`);
    }
    return;
  }
  throw new Error(`${path} is not a JSON value`);
}

describe("sectionsSaveInput", () => {
  test("omits id for a new section in an empty list", () => {
    const payload = sectionsSaveInput([{ name: "Work", collapsed: false }]);
    assertStrictJson(payload);
    expect("id" in payload.sections[0]!).toBe(false);
    expect(rpcContract["sections.save"].input.parse(payload)).toEqual({
      sections: [{ name: "Work", collapsed: false }],
    });
  });

  test("preserves existing ids and omits id on newly appended section", () => {
    const payload = sectionsSaveInput([
      { id: "s_1", name: "Core", collapsed: false },
      { id: "s_2", name: "Ops", collapsed: true },
      { name: "New section", collapsed: false },
    ]);
    assertStrictJson(payload);
    expect(payload.sections[0]).toEqual({ id: "s_1", name: "Core", collapsed: false });
    expect(payload.sections[1]).toEqual({ id: "s_2", name: "Ops", collapsed: true });
    expect("id" in payload.sections[2]!).toBe(false);
    expect(payload.sections[2]).toEqual({ name: "New section", collapsed: false });
    expect(rpcContract["sections.save"].input.parse(payload)).toEqual(payload);
  });

  test("omits id even when passed explicitly as undefined", () => {
    const payload = sectionsSaveInput([{ id: undefined, name: "Draft", collapsed: false }]);
    assertStrictJson(payload);
    expect("id" in payload.sections[0]!).toBe(false);
    expect(rpcContract["sections.save"].input.parse(payload)).toEqual({
      sections: [{ name: "Draft", collapsed: false }],
    });
  });

  test("keeps ids when renaming, reordering, or deleting existing sections", () => {
    const payload = sectionsSaveInput([
      { id: "s_2", name: "Renamed", collapsed: true },
      { id: "s_1", name: "Core", collapsed: false },
    ]);
    assertStrictJson(payload);
    expect(rpcContract["sections.save"].input.parse(payload)).toEqual({
      sections: [
        { id: "s_2", name: "Renamed", collapsed: true },
        { id: "s_1", name: "Core", collapsed: false },
      ],
    });
  });
});

describe("setBindingWrite", () => {
  test("sets write: true when enabled", () => {
    const updated = setBindingWrite({ path: "/tmp/project", note: "Main repo" }, true);
    const payload = { slug: "dev", bindings: [updated] };
    assertStrictJson(payload);
    expect(updated).toEqual({ path: "/tmp/project", note: "Main repo", write: true });
    expect(rpcContract["agents.update"].input.parse(payload)).toEqual(payload);
  });

  test("removes the write key completely when disabled", () => {
    const updated = setBindingWrite(
      { path: "/tmp/project", note: "Main repo", write: true },
      false,
    );
    const payload = { slug: "dev", bindings: [updated] };
    assertStrictJson(payload);
    expect("write" in updated).toBe(false);
    expect(updated).toEqual({ path: "/tmp/project", note: "Main repo" });
    expect(rpcContract["agents.update"].input.parse(payload)).toEqual(payload);
  });
});
