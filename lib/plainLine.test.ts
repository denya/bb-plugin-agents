// B-215 (AGT-194) and B-216 (AGT-195): the sidebar and Board preview line,
// and the time order that follows the same live messages.
import { expect, test } from "bun:test";
import { sortAgents } from "./agentOrder.ts";
import { lastPublic } from "./ops.ts";
import { plainLine } from "./plainLine.ts";
import type { PublicEntry } from "./types.ts";

test("B-215: the preview drops markdown: **, __, _, *, `, links, headings, lists, quotes", () => {
  expect(plainLine("**Yes, in January…**")).toBe("Yes, in January…");
  expect(plainLine("**€747** for the flat")).toBe("€747 for the flat");
  expect(plainLine("__bold__ and _it_ and *em* and ~~gone~~")).toBe("bold and it and em and gone");
  expect(plainLine("Run `bun run check` now")).toBe("Run bun run check now");
  expect(plainLine("See [the report](https://x.y/r.html) and <https://a.b>")).toBe(
    "See the report and https://a.b",
  );
  expect(plainLine("## Summary\nrest")).toBe("Summary");
  expect(plainLine("- [x] milk")).toBe("milk");
  expect(plainLine("1. first")).toBe("first");
  expect(plainLine("> quoted")).toBe("quoted");
  expect(plainLine("\n```\ncode\n```")).toBe("code");
  // Plain words are left alone: snake_case, 2*3, a lone asterisk.
  expect(plainLine("file_name_here and 2*3 * 4")).toBe("file_name_here and 2*3 * 4");
});

const at = (h: number) => `2026-12-01T${String(h).padStart(2, "0")}:00:00.000Z`;
const entry = (id: number, e: Record<string, unknown>) =>
  ({ id: `c_${String(id).padStart(6, "0")}`, ...e }) as unknown as PublicEntry;

test("B-216: agent-to-agent traffic does not move an agent up in the time order", () => {
  // Shopping: the user's last live message at 10:00, then agent traffic at 15:00–16:00.
  const groceries = [
    entry(1, { kind: "agent", text: "**List** ready", ts: at(10) }),
    entry(2, {
      kind: "agent",
      text: "Added item 18 for money.",
      answers: { slug: "money" },
      ts: at(15),
    }),
    entry(3, {
      kind: "user",
      text: "Add 19",
      sender: { kind: "agent", slug: "money" },
      ts: at(16),
    }),
    entry(4, {
      kind: "task",
      event: "result",
      title: "T",
      task: "t",
      returnedTo: "Money",
      ts: at(16),
    }),
    entry(5, { kind: "relay", dir: "in", peer: "money", text: "r", ts: at(16) }),
  ];
  // Budget: a live reply to the user at 12:00.
  const money = [entry(1, { kind: "agent", text: "Paid", ts: at(12) })];
  const g = lastPublic(groceries);
  const m = lastPublic(money);
  expect(g).toEqual({ line: "List ready", at: at(10), from: "agent" });
  const rows = [
    { slug: "groceries", order: 0, unread: false, lastAt: g.at },
    { slug: "money", order: 1, unread: false, lastAt: m.at },
  ];
  expect(sortAgents(rows, "recent").map((r) => r.slug)).toEqual(["money", "groceries"]);
});

test("AGT-564: the preview shows the question, never the VERDICT line or an approval card", () => {
  const asked = entry(1, {
    kind: "agent",
    text: "VERDICT: question\n\n**Which page** goes first?",
    ts: at(10),
  });
  expect(lastPublic([asked]).line).toBe("Which page goes first?");
  const approval = entry(3, {
    kind: "agent",
    text: "approval: run `cd /tmp && ls`",
    ts: at(12),
    choice: {
      state: "open",
      question: "approval: run `cd /tmp && ls`",
      detail: { subjectKind: "command", command: "cd /tmp && ls" },
    },
  });
  const user = entry(2, { kind: "user", text: "Покажи", sender: { kind: "user" }, ts: at(11) });
  expect(lastPublic([asked, user, approval])).toEqual({ line: "Покажи", at: at(11), from: "user" });
});
