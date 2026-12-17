// B-034: the turn reducer keeps BB's per-turn token use.
import { expect, test } from "bun:test";
import { type EventRowLike, parseEnvelope, reduceTurns, splitResultDetails } from "./turns.ts";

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

test("AGT-530: splitResultDetails is fence-aware and ignores empty or mid-sentence DETAILS:", () => {
  expect(splitResultDetails("Answer.\n\nDETAILS:\n- Checked Gmail")).toEqual({
    text: "Answer.",
    details: "- Checked Gmail",
  });
  expect(splitResultDetails("Answer.\n  **details:**  \n- HTTP 200 OK")).toEqual({
    text: "Answer.",
    details: "- HTTP 200 OK",
  });
  expect(splitResultDetails("Answer.\n\nDETAILS:\n   \n")).toEqual({
    text: "Answer.",
  });
  const fenced = "Answer.\n```sh\nDETAILS:\nnot details\n```\nAfter.";
  expect(splitResultDetails(fenced)).toEqual({ text: fenced });
  const tilde = "Answer.\n~~~\nDETAILS:\nnot details\n~~~";
  expect(splitResultDetails(tilde)).toEqual({ text: tilde });
  const vis = "Answer.\n```inline-vis\n<div>\nDETAILS:\n</div>\n```";
  expect(splitResultDetails(vis)).toEqual({ text: vis });
  // AGT-556: the section may start on the heading's own line, whoever wrote it.
  expect(splitResultDetails("See DETAILS: below\nDETAILS: inline text\nmore")).toEqual({
    text: "See DETAILS: below",
    details: "inline text\nmore",
  });
  expect(splitResultDetails("Answer.\n\n**DETAILS:** `bun test` ran.")).toEqual({
    text: "Answer.",
    details: "`bun test` ran.",
  });
  // An approval's own facts and a sentence about the section stay in the answer.
  for (const own of ['Allow?\nDetails: {"network":true}', "Notes go under `DETAILS:` (or out)."])
    expect(splitResultDetails(own)).toEqual({ text: own });
  const both = "Answer.\n```\nDETAILS:\ninside\n```\n\nDETAILS:\nreal check";
  expect(splitResultDetails(both)).toEqual({
    text: "Answer.\n```\nDETAILS:\ninside\n```",
    details: "real check",
  });
});

test("AGT-530: parseEnvelope ignores fenced DETAILS: and handles any block order", () => {
  const fenced = parseEnvelope(
    "STATUS: done\nSummary.\n```\nDETAILS:\nexample inside code\n```\nDETAILS:\n- Checked via CLI\nFILES:\n/tmp/a.md",
  );
  expect(fenced.text).toBe("Summary.\n```\nDETAILS:\nexample inside code\n```");
  expect(fenced.details).toBe("- Checked via CLI");
  expect(fenced.files).toEqual(["/tmp/a.md"]);

  const reordered = parseEnvelope(
    "STATUS: done\nSummary.\nFILES:\n/tmp/b.md\nSOURCES:\ngmail|1\nDETAILS:\n- Query ran",
  );
  expect(reordered.text).toBe("Summary.");
  expect(reordered.files).toEqual(["/tmp/b.md"]);
  expect(reordered.sources).toEqual(["gmail|1"]);
  expect(reordered.details).toBe("- Query ran");

  const inline = parseEnvelope(
    "STATUS: done\nSummary.\nDETAILS: Query ran.\nTwice.\nFILES:\n/c.md",
  );
  expect([inline.text, inline.details, inline.files]).toEqual([
    "Summary.",
    "Query ran.\nTwice.",
    ["/c.md"],
  ]);
});

test("credit failures are normalized before either role sees a successful turn", () => {
  const warning = "Your AI credits balance is too low to continue.";
  const row = (seq: number, type: string, data: unknown = {}) => ({
    seq,
    type,
    data,
    scope: { kind: "turn", turnId: "root" },
  });
  const result = (text: string, completion: object, provider: object = {}, extra: object = {}) =>
    reduceTurns([
      row(1, "turn/started"),
      row(2, "provider/error", provider),
      row(3, "item/completed", { item: { type: "agentMessage", text, ...extra } }),
      row(4, "turn/completed", completion),
    ])[0];
  for (const completion of [{ status: "failed" }, { status: "completed" }, {}]) {
    for (const prefix of ["", "⚠ ", "⚠️ "])
      expect(result(`  ${prefix}${warning}\n`, completion)).toMatchObject({
        status: "failed",
        errorCategory: "insufficient-credits",
        text: "",
      });
    expect(
      result("partial", completion, { errorInfo: { code: "insufficient_credits" } })?.status,
    ).toBe("failed");
    expect(result("", { ...completion, error: { message: warning } })?.errorCategory).toBe(
      "insufficient-credits",
    );
  }
  for (const text of [
    `"${warning}"`,
    `Example: ${warning}`,
    `${warning} See settings.`,
    "Credits are low.",
  ])
    expect(result(text, {})?.status).toBe("completed");
  expect(result(warning, {}, {}, { parentToolCallId: "nested" })?.status).toBe("empty");
  expect(result(warning, {}, {}, { type: "toolCall" })?.status).toBe("empty");
  expect(result("done", {}, { willRetry: true, message: warning })?.status).toBe("completed");
});
