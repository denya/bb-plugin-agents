import { expect, test } from "bun:test";
import {
  queuedLabel,
  stackQueuedLabel,
  stackSummary,
  workStateLine,
  workStateWord,
} from "./runningBar.ts";

test("AGT-438: the stack sums the queue of every item, hidden ones included", () => {
  expect(stackSummary([])).toEqual({ count: 0, queuedTotal: 0, queuedWorkers: 0 });
  expect(stackSummary([{ queued: 0 }])).toEqual({ count: 1, queuedTotal: 0, queuedWorkers: 0 });
  expect(stackSummary([{ queued: 0 }, { queued: 2 }])).toEqual({
    count: 2,
    queuedTotal: 2,
    queuedWorkers: 1,
  });
  expect(stackSummary([{ queued: 1 }, { queued: 0 }, { queued: 2 }])).toEqual({
    count: 3,
    queuedTotal: 3,
    queuedWorkers: 2,
  });
  // The stack's queue label.
  expect(stackQueuedLabel(stackSummary([{ queued: 0 }, { queued: 0 }]))).toBe("");
  expect(stackQueuedLabel(stackSummary([{ queued: 0 }, { queued: 2 }]))).toBe(queuedLabel(2));
  expect(stackQueuedLabel(stackSummary([{ queued: 1 }, { queued: 0 }, { queued: 2 }]))).toBe(
    "3 messages wait in 2 workers",
  );
});

test("AGT-438 v2: a work's state is a word and a time, never its command", async () => {
  expect(workStateLine("running", undefined, "3 min")).toBe("working · 3 min");
  expect(workStateLine("running", "running", "1 min")).toBe("working · 1 min");
  expect(workStateLine("running", "quiet", "16 min")).toBe("quiet · 16 min");
  expect(workStateLine("running", "retrying", "2 min")).toBe("retrying · 2 min");
  expect(workStateLine("running", "checking", "")).toBe("checking");
  expect(workStateLine("queued", undefined, "4 min")).toBe("waiting for a slot");
  expect(workStateWord("starting", "working")).toBe("working");

  // AGT-438 v2: the chat never prints a worker's command, on a phone or a desktop.
  // The live label, the live detail and the panel's live step carry the command;
  // one component draws each line at every width, so a width-only branch that
  // drops the state (as the tray's time did under 400 px) fails here too.
  // No command text in the chat's work lines, one layout at every width.
  const chat = await Bun.file(new URL("../ui/Chat.tsx", import.meta.url)).text();
  const panel = await Bun.file(new URL("../ui/BackgroundPanel.tsx", import.meta.url)).text();
  for (const src of [chat, panel]) {
    expect(src).not.toMatch(/activity\??\.label/);
    expect(src).not.toMatch(/activity\??\.detail/);
    expect(src).not.toMatch(/live\??\.step/);
  }
  // The tray of AGT-438, not the old bar with its "+N more working" line.
  expect(chat).not.toContain("more working");
  expect(chat).toContain(["Open worker: $", "{i.title}"].join(""));
  expect(chat).toContain(["Open worker: $", "{entry.title}"].join(""));
  // The state and time cell of a tray line is shown at every width.
  const row = chat.slice(
    chat.indexOf("function RunningRow("),
    chat.indexOf("// ----- a worker's card"),
  );
  expect(row).toContain("workStateLine(");
  expect(row).not.toMatch(/hidden shrink-0 tabular-nums/);
  // The collapsed stack keeps the time; its count follows, never replaces it.
  expect(row).not.toMatch(
    /\{stack \? \([\s\S]{0,400}\) : \(\s*<span className="shrink-0 tabular-nums">/,
  );
  expect(row.indexOf("workStateLine(")).toBeLessThan(row.indexOf("{stack.count}"));
});
