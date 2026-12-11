import { expect, test } from "bun:test";
import {
  compactPreview,
  inlineTasks,
  isLongDescription,
  plainText,
  richParts,
  taskMention,
  taskPanelHref,
} from "../ui/Vis.tsx";
import { cardPreview, cardPreviewReader } from "./cardComment.ts";

test("a standalone task mention is extracted without losing its neighboring text", () => {
  const text = 'Plan\n::task{title="Fix it" key="agt-393"}\nDone.';
  expect(richParts(text)).toEqual([
    { kind: "md", text: "Plan" },
    { kind: "task", key: "AGT-393", title: "Fix it" },
    { kind: "md", text: "Done." },
  ]);
  expect(plainText(text)).toBe("Plan\nAGT-393 · Fix it\nDone.");
  expect(inlineTasks('Card ::task{key="AGT-406" title="Pushes"} sent. ::task{key="../x"}')).toBe(
    'Card AGT-406 · Pushes sent. ::task{key="../x"}',
  );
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
          "Current: REQUEST → comment 01TEST000000000000000000A7\nShow a task card.\nSee `ui/Chat.tsx:2548` for internals.\nSize: S",
        id: "01TEST000000000000000000A6",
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
        "**SPEC v1 in force: `01TEST000000000000000000A2`**. Size S, release 0.9.5.\n**Choose a model.** (REQUEST `01TEST000000000000000000A2`; DECISION `01TEST000000000000000000A4`)\n## Cause\nRead [docs](https://example.com/x).",
    },
    labels: [],
    subtasks: [],
  });
  expect(card?.description).toBe("Choose a model.\nCause\nRead docs.");
  expect(card?.size).toBe("S");
  const live = cardPreview({
    task: {
      key: "AGT-388",
      title: "Tests",
      status: "todo",
      priority: "high",
      description:
        "P1, after AGT-388. **Spec in force: SPEC v1 01TEST000000000000000000A5** (DECISION 01TEST000000000000000000A4; user's words: REQUEST 01TEST000000000000000000A3).\nArea ≤ 10 s (`bun run test:<area>`, `test:changed`), budget.\nPreserve the visible goal (REQUEST 01TEST000000000000000000A3) after the edit.",
    },
    labels: [],
    subtasks: [],
  });
  expect(live?.description).toBe(
    "P1, after AGT-388.\nArea ≤ 10 s, budget.\nPreserve the visible goal after the edit.",
  );
  expect(taskPanelHref("AGT-524")).toBe("/plugins/tasks/tasks/task/AGT-524");
  expect(isLongDescription("Short one-liner.")).toBe(false);
  expect(isLongDescription("a\nb\nc\nd")).toBe(true);
  expect(isLongDescription("x".repeat(161))).toBe(true);
  const longText = "Sentence. ".repeat(80).trim();
  const expanded = cardPreview({
    task: {
      key: "AGT-524",
      title: "Compact card",
      status: "in_progress",
      priority: "medium",
      description: longText,
    },
    labels: [{ name: "ui" }, { name: "ux" }],
    subtasks: [],
  });
  expect(expanded?.description.length).toBeGreaterThan(500);
  expect(expanded?.labels).toEqual(["ui", "ux"]);
});

test("collapsed task preview strips blank lines without falsely marking short descriptions expandable", () => {
  expect(compactPreview("GOAL\n\nFirst line.\n\nSecond line.")).toBe(
    "GOAL\nFirst line.\nSecond line.",
  );
  expect(isLongDescription("GOAL\n\nFirst line.\n\nSecond line.")).toBe(false);
  expect(isLongDescription("GOAL\n\nFirst.\n\nSecond.\n\nThird.")).toBe(true);
});

test("previews share an in-flight read and bound simultaneous task processes", async () => {
  const release: Array<(value: string) => void> = [];
  const preview = cardPreviewReader(() => new Promise((resolve) => release.push(resolve)));
  const first = preview("AGT-1");
  expect(preview("agt-1")).toBe(first);
  const rest = [2, 3, 4, 5].map((n) => preview(`AGT-${n}`));
  expect(release).toHaveLength(4);
  release[0]?.("invalid");
  expect(await first).toBeNull();
  expect(release).toHaveLength(5);
  for (const finish of release) finish("{}");
  await Promise.all(rest);
  const next = preview("AGT-1");
  expect(release).toHaveLength(6);
  release[5]?.("{}");
  await next;
});
