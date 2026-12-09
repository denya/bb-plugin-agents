// B-034: the turn reducer keeps BB's per-turn token use.
import { expect, test } from "bun:test";
import { type EventRowLike, parseEnvelope, reduceTurns } from "./turns.ts";

test("B-034: a turn carries BB's token use of that turn", () => {
  const row = (seq: number, type: string, data: unknown = {}) =>
    ({
      seq,
      type,
      data,
      createdAt: null,
      scope: { kind: "turn", turnId: "t1" },
    }) as unknown as EventRowLike;
  const [o] = reduceTurns([
    row(1, "turn/started"),
    row(2, "item/completed", { item: { type: "agentMessage", text: "[[silent]]" } }),
    row(3, "thread/tokenUsage/updated", {
      tokenUsage: {
        last: {
          cacheReadInputTokens: 7,
          cacheWriteInputTokens: 9,
          inputTokens: 2,
          outputTokens: 3,
        },
      },
    }),
    row(4, "turn/completed", { status: "completed" }),
  ]);
  expect(o?.usage).toEqual({ cacheRead: 7, cacheWrite: 9, input: 2, output: 3 });
});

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
    `STATUS: done\nReady.\nDETAILS:\n${"Test passed. ".repeat(2_000)}`,
  );
  expect(oversized.text).toBe("Ready.");
  expect(oversized.details?.length).toBeLessThan(18_200);
  expect(oversized.details).toContain("The rest is in the work");
});
