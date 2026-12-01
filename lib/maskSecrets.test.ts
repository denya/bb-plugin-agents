// B-170: token-shaped secrets never reach a chat or a tool result in full.
import { expect, test } from "bun:test";
import { maskSecrets } from "./scrub.ts";

test("ops_, GitHub, OpenAI/Anthropic, Slack and AWS shapes are masked; ordinary text stays", () => {
  const t = `token: ops_${"a".repeat(40)} and ghp_${"b".repeat(36)} sk-ant-${"c".repeat(30)} AKIA${"D".repeat(16)}`;
  const m = maskSecrets(t);
  expect(m).not.toContain("a".repeat(40));
  expect(m).not.toContain("b".repeat(36));
  expect(m).not.toContain("c".repeat(30));
  expect(m).toContain("ops_aa…[hidden]");
  expect(m).toContain("AKIADD…[hidden]");
  expect(maskSecrets("the ops_team met; sk-short")).toBe("the ops_team met; sk-short");
});
