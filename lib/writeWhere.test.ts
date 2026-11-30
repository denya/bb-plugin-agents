import { expect, test } from "bun:test";
import { renderBindings } from "./seed.ts";
import { needsCodeProvider, writePathRefusal } from "./tasks.ts";

test("where: write only for a folder bound with write access", () => {
  const bindings = [
    { path: "/repo/a", note: "", write: true },
    { path: "/repo/b", note: "" },
  ];
  expect(writePathRefusal(bindings, "/repo/a")).toBeNull();
  expect(writePathRefusal(bindings, "/repo/a/")).toBeNull();
  expect(writePathRefusal(bindings, "/repo/a/../b")).not.toBeNull();
  expect(writePathRefusal(bindings, "/repo/b")).not.toBeNull();
  expect(writePathRefusal(bindings, "/repo/a/sub")).not.toBeNull();
});

test("write work needs a coding provider; the front desk sees writable folders", () => {
  expect(needsCodeProvider({ kind: "text", where: { mode: "write", path: "/repo/a" } })).toBe(true);
  expect(needsCodeProvider({ kind: "judge", where: { mode: "write", path: "/repo/a" } })).toBe(
    false,
  );
  const text = renderBindings([{ path: "/repo/a", note: "src", write: true }], () => null);
  expect(text).toContain('where {mode: "write", path: "/repo/a"}');
});
