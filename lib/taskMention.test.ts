import { expect, test } from "bun:test";
import { plainText, richParts, taskMention } from "../ui/Vis.tsx";
import { cardPreview } from "./cardComment.ts";

test("a standalone task mention is extracted without losing its neighboring text", () => {
  const text = 'Plan\n::task{title="Fix it" key="agt-393"}\nDone.';
  expect(richParts(text)).toEqual([
    { kind: "md", text: "Plan" },
    { kind: "task", key: "AGT-393", title: "Fix it" },
    { kind: "md", text: "Done." },
  ]);
  expect(plainText(text)).toBe("Plan\nAGT-393 · Fix it\nDone.");
});

test("task mentions in code or with invalid attributes do not fetch tasks", () => {
  const code = '````md\n```\n::task{key="AGT-393"}\n````';
  expect(richParts(code)).toEqual([{ kind: "md", text: code }]);
  for (const line of [
    '::task{key="../AGT-393"}',
    '::task{key="AGT-393" key="AGT-1"}',
    '::task{key="AGT-393" onload="foo"}',
    'See ::task{key="AGT-393"}',
  ])
    expect(taskMention(line)).toBeNull();
});

test("previews show task metadata and progress without internal IDs or comment text", () => {
  expect(
    cardPreview({
      task: {
        key: "AGT-393",
        title: "Fix task card",
        status: "todo",
        priority: "high",
        description:
          "Current: REQUEST → comment 01M909EX599ZP856X29AG9E52F\nShow a task card.\nSee `ui/Chat.tsx:2548` for internals.\nSize: S",
        id: "01M909EX186SJV49XDG4H4GKBV",
      },
      labels: [{ name: "bugfix", id: "hidden" }, { name: "next-0.9.5" }],
      subtasks: [{ status: "done" }, { status: "todo" }],
      comments: [
        {
          body: "DECISION 2: implementation context\n\n## Why\nPrivate diagnostic.\n\n## Fix checklist\n- [ ] Render the task card with a readable plan.",
        },
        { body: "private comment" },
      ],
    }),
  ).toEqual({
    key: "AGT-393",
    title: "Fix task card",
    description: "Show a task card.",
    decision: "Render the task card with a readable plan.",
    status: "todo",
    priority: "high",
    labels: ["bugfix", "next-0.9.5"],
    version: "next-0.9.5",
    size: "S",
    done: 1,
    total: 2,
  });
  const card = cardPreview({
    task: {
      key: "AGT-390",
      title: "Model menu",
      status: "in_review",
      priority: "high",
      description:
        "**SPEC v1 in force: `01M908XS6E5R2XM2EW74M3N1DJ`**. Size S, release 0.9.5.\n**Choose a model.** (REQUEST `01M908XS6E5R2XM2EW74M3N1DJ`; DECISION `01M9094427K12X6XA19WTFX9P5`)\n## Cause\nRead [docs](https://example.com/x).",
    },
    labels: [],
    subtasks: [],
  });
  expect(card?.description).toBe("Choose a model.\nCause\nRead docs.");
  expect(card?.size).toBe("S");
});
