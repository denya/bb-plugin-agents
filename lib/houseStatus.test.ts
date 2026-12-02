// B-150 (AGT-138): one summary across agents.

import { expect, test } from "bun:test";
import { houseStatus, statusText } from "./houseStatus.ts";
import type { Task } from "./types.ts";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const t = (ref: string, state: string, extra: Record<string, unknown> = {}) =>
  ({ ref, title: ref, state, createdAt: "2026-12-02T08:00:00Z", ...extra }) as unknown as Task;

test("waits, done in 24 h, running and next across agents; archived left out", () => {
  const s = houseStatus(
    [
      {
        name: "Lead",
        archived: false,
        tasks: [
          t("asks", "needs_you", { needsYou: { since: "2026-12-02T10:00:00Z" } }),
          t("fresh", "done", { finishedAt: "2026-12-02T11:00:00Z" }),
          t("old", "done", { finishedAt: "2026-11-30T11:00:00Z" }),
          t("quiet", "done", { finishedAt: "2026-12-02T09:00:00Z", routine: { id: "r1" } }),
          t("busy", "running", { startedAt: "2026-12-02T11:30:00Z" }),
          t("later", "queued"),
        ],
        waiting: [
          {
            ref: "asks",
            title: "asks",
            type: "question",
            entryId: null,
            threadId: null,
            routed: false,
            text: "Which day?",
          },
        ],
        routines: [
          { title: "Morning", paused: null, nextRunAt: "2026-12-03T07:00:00Z" },
          { title: "Off", paused: { at: "x" }, nextRunAt: "2026-12-03T06:00:00Z" },
        ],
      },
      {
        name: "Gone",
        archived: true,
        tasks: [t("x", "running")],
        waiting: [],
        routines: [],
      },
    ],
    NOW,
  );
  expect(s.waits.map((r) => [r.agent, r.title, r.text])).toEqual([["Lead", "asks", "Which day?"]]);
  expect(s.done.map((r) => r.title)).toEqual(["fresh"]);
  expect(s.routineRunsDone).toBe(1);
  expect(s.running.map((r) => r.title)).toEqual(["busy"]);
  expect(s.next.map((r) => r.title)).toEqual(["later", "Morning"]);
  const text = statusText(s, "Europe/Madrid");
  expect(text).toContain("Waits on you (1)");
  expect(text).toContain("plus 1 routine run(s)");
  expect(text).toContain("Lead: later · queued");
  expect(text).toContain("Lead: Morning · 03/12, 08:00");
});
