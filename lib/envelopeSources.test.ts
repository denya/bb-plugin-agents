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

test("AGT-301: separates the answer, technical details, files and incoming-message IDs", () => {
  const result = parseEnvelope(
    "STATUS: done\nCreated the agent.\nDETAILS:\n- Ran `bun test`.\n  All passed.\nFILES:\n/tmp/proof.pdf\nSOURCES:\nexample|1",
  );
  expect(result).toEqual({
    status: "done",
    text: "Created the agent.",
    details: "- Ran `bun test`.\n  All passed.",
    files: ["/tmp/proof.pdf"],
    sources: ["example|1"],
  });
  const oversized = parseEnvelope(
    `STATUS: done\nReady.\nDETAILS:\n${"Test passed. ".repeat(1_000)}`,
  );
  expect(oversized.text).toBe("Ready.");
  expect(oversized.details?.length).toBeLessThan(6_200);
  expect(oversized.details).toContain("The rest is in the work");
});
