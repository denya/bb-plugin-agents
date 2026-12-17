import { expect, test } from "bun:test";
import { elapsed } from "../ui/format.ts";
import {
  queuedLabel,
  runningItems,
  runningPhaseBadge,
  stackQueuedLabel,
  stackSummary,
  workCountLabel,
  workStateLine,
  workStateWord,
} from "./runningBar.ts";

test("AGT-438: the stack sums the queue of every item, hidden ones included", () => {
  const run = (queued: number) => ({ queued, state: "running" as const });
  const wait = { queued: 0, state: "queued" as const };
  expect(stackSummary([])).toEqual({ count: 0, waiting: 0, queuedTotal: 0, queuedWorkers: 0 });
  expect(stackSummary([run(0), run(2)])).toEqual({
    count: 2,
    waiting: 0,
    queuedTotal: 2,
    queuedWorkers: 1,
  });
  expect(stackSummary([run(1), wait, run(2)])).toEqual({
    count: 3,
    waiting: 1,
    queuedTotal: 3,
    queuedWorkers: 2,
  });
  // AGT-579: work that waits is not counted as working.
  expect(workCountLabel(1, 2)).toBe("1 working · 2 waiting");
  expect(workCountLabel(0, 2)).toBe("2 waiting");
  // AGT-556: why a work was restarted travels with its tray line.
  const live = { ref: "a", title: "t", threadId: null, modelLabel: "M", state: "running" };
  const at = { createdAt: "2026-12-03T10:00:00Z", startedAt: null, routed: null };
  expect(
    runningItems([
      { ...live, ...at, recoveryNote: "restarted on another model" },
      { ...live, ...at, ref: "b" },
    ] as never).map((i) => i.note),
  ).toEqual(["restarted on another model", null]);
  // The stack's queue label.
  expect(stackQueuedLabel(stackSummary([run(0), run(0)]))).toBe("");
  expect(stackQueuedLabel(stackSummary([run(0), run(2)]))).toBe(queuedLabel(2));
  expect(stackQueuedLabel(stackSummary([run(1), run(0), run(2)]))).toBe(
    "3 messages wait in 2 workers",
  );
});

test("AGT-438 v2 / AGT-528: a work's state never prints its command and drops redundant working", async () => {
  expect(workStateLine("running", undefined, "3m")).toBe("3m");
  expect(workStateLine("running", "running", "1m")).toBe("1m");
  expect(workStateLine("running", undefined, "")).toBe("working");
  expect(workStateLine("running", "quiet", "16m")).toBe("quiet · 16m");
  expect(workStateLine("running", "retrying", "2m")).toBe("retrying · 2m");
  expect(workStateLine("running", "checking", "1m")).toBe("checking · 1m");
  expect(workStateLine("running", "checking", "")).toBe("checking");
  expect(workStateLine("queued", undefined, "4m")).toBe("waiting for a slot");
  expect(workStateWord("starting", "working")).toBe("working");

  expect(runningPhaseBadge("queued", undefined)).toEqual({
    label: "waiting for a slot",
    warn: false,
  });
  expect(runningPhaseBadge("running", "quiet")).toEqual({ label: "quiet", warn: true });
  expect(runningPhaseBadge("running", "retrying")).toEqual({ label: "retrying", warn: true });
  expect(runningPhaseBadge("running", "checking")).toEqual({ label: "checking", warn: false });
  expect(runningPhaseBadge("running", "working")).toBeNull();
  expect(runningPhaseBadge("running", "running")).toBeNull();
  expect(runningPhaseBadge("running", undefined)).toBeNull();

  // Compact elapsed units (AGT-528)
  const base = Date.parse("2026-12-11T12:00:00.000Z");
  expect(elapsed("2026-12-11T11:59:30.000Z", base)).toBe("30s");
  expect(elapsed("2026-12-11T11:57:00.000Z", base)).toBe("3m");
  expect(elapsed("2026-12-11T09:00:00.000Z", base)).toBe("3h");
  expect(elapsed("2026-12-08T12:00:00.000Z", base)).toBe("3d");
  expect(elapsed(null, base)).toBe("");
  expect(elapsed("not-a-date", base)).toBe("");

  // AGT-438 v2: the chat never prints a worker's command, on a phone or a desktop.
  // The live label, the live detail and the panel's live step carry the command;
  // one component draws each line at every width, so a width-only branch that
  // drops the state (as the tray's time did under 400 px) fails here too.
  // No command text in the chat's work lines, one layout at every width.
  const chat = await Bun.file(new URL("../ui/Chat.tsx", import.meta.url)).text();
  const panel = await Bun.file(new URL("../ui/BackgroundPanel.tsx", import.meta.url)).text();
  // AGT-549: one clock for live labels, outside the history and composer.
  const parent = chat.slice(chat.indexOf("export function AgentChat("));
  expect(parent).not.toMatch(/\buseNow\(|\buse(?:Context)?\(ChatActivity\)/);
  expect(parent).toContain("<ActivityClock ");
  expect(chat.match(/\buseNow\(/g)).toHaveLength(1);
  expect(chat.match(/method: "tasks\.live"/g)).toHaveLength(1);
  expect(chat).toContain("Math.floor(now / 30_000)");
  for (const src of [chat, panel]) {
    expect(src).not.toMatch(/activity\??\.label/);
    expect(src).not.toMatch(/activity\??\.detail/);
    expect(src).not.toMatch(/live\??\.step/);
  }
  // The tray of AGT-438, not the old bar with its "+N more working" line.
  expect(chat).not.toContain("more working");
  expect(chat).toContain(["Open worker: $", "{i.title}"].join(""));
  // AGT-556: running work is drawn once, in the tray, where its Stop lives; the
  // feed has no row of its own for it.
  expect(chat).not.toContain(["Open worker: $", "{entry.title}"].join(""));
  // The state and time cell of a tray line is shown at every width; model is always on the subline.
  const row = chat.slice(
    chat.indexOf("function RunningRow("),
    chat.indexOf("// ----- a worker's card"),
  );
  expect(row).toContain("runningPhaseBadge(");
  expect(row).toMatch(/void onStop\(\)/);
  expect(row).toContain("i.note");
  expect(row).not.toContain("min-[400px]:inline");
  expect(row).not.toMatch(/hidden shrink-0 tabular-nums/);
  // Special phase badge never truncates (shrink-0).
  expect(row).toMatch(/phaseBadge \?[\s\S]{0,160}shrink-0/);
  // The collapsed stack keeps the time; its count follows, never replaces it.
  expect(row.indexOf("{time}")).toBeGreaterThan(-1);
  expect(row.indexOf("{time}")).toBeLessThan(row.indexOf("{stack.count}"));
});
