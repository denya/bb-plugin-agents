// B-191: a worker lists the incoming messages its result reports under SOURCES:.
import { expect, test } from "bun:test";
import { parseEnvelope } from "./turns.ts";

test("SOURCES: before or after FILES:, cut from the body, valid keys only, at most 50", () => {
  const a = parseEnvelope(
    "STATUS: done\nRita wrote.\nSOURCES:\n- gmail|18c2\n- 123|45\nnot a key\nFILES:\n/tmp/a.md",
  );
  expect(a.text).toBe("Rita wrote.");
  expect(a.sources).toEqual(["gmail|18c2", "123|45"]);
  expect(a.files).toEqual(["/tmp/a.md"]);
  const b = parseEnvelope(
    `STATUS: done\nText\nFILES:\n/tmp/b.md\nSOURCES:\n${Array.from({ length: 60 }, (_, i) => `c|${i}`).join("\n")}`,
  );
  expect(b.files).toEqual(["/tmp/b.md"]);
  expect(b.sources).toHaveLength(50);
  expect(parseEnvelope("STATUS: done\nNo blocks").sources).toBeUndefined();
});
