// B-034: the turn reducer keeps BB's per-turn token use.
import { expect, test } from "bun:test";
import { type EventRowLike, reduceTurns } from "./turns.ts";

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
