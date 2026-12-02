// B-165: the replacement thread's brief lists the steps that finished and the
// ones that started and never finished (shapes as BB's item events carry them).
import { expect, test } from "bun:test";
import { lastStep, stepLines } from "./handover.ts";

const started = (id: string, item: Record<string, unknown>) => ({
  type: "item/started",
  data: { item: { id, ...item } },
});
const completed = (id: string, item: Record<string, unknown>) => ({
  type: "item/completed",
  data: { item: { id, status: "completed", ...item } },
});

test("finished, failed and unfinished outward steps; reads and messages left out", () => {
  const rows = [
    started("i1", { type: "commandExecution", command: "git push origin main" }),
    completed("i1", { type: "commandExecution", command: "git push origin main" }),
    completed("i2", { type: "fileRead", presentation: { title: "a.ts" } }),
    started("i3", { type: "fileChange", changes: [{ path: "/w/evidence.md" }] }),
    completed("i3", {
      type: "fileChange",
      status: "failed",
      changes: [{ path: "/w/evidence.md" }],
    }),
    completed("i4", { type: "agentMessage", text: "done" }),
    started("i5", { type: "toolCall", tool: "send_message" }),
  ];
  expect(stepLines(rows)).toEqual({
    done: ["ran git push origin main", "failed: changed /w/evidence.md"],
    unfinished: ["called send_message"],
  });
});

test("long commands are cut and only the newest steps are kept", () => {
  const rows = Array.from({ length: 30 }, (_, i) =>
    completed(`c${i}`, {
      type: "commandExecution",
      command: `echo ${"x".repeat(i === 29 ? 300 : 3)} ${i}`,
    }),
  );
  const { done } = stepLines(rows, 15);
  expect(done).toHaveLength(15);
  expect(done[0]).toBe("ran echo xxx 15");
  expect((done.at(-1) as string).length).toBeLessThanOrEqual(160);
});

// B-153 (AGT-141): the live line of a running worker.
test("lastStep: the newest outward step, started or finished; reads and messages skipped", () => {
  expect(lastStep([])).toBeNull();
  expect(
    lastStep([
      {
        type: "item/completed",
        data: { item: { id: "1", type: "commandExecution", command: "bun run check" } },
      },
      {
        type: "item/started",
        data: { item: { id: "2", type: "fileChange", changes: [{ path: "lib/a.ts" }] } },
      },
      { type: "item/completed", data: { item: { id: "3", type: "agentMessage" } } },
    ]),
  ).toBe("changed lib/a.ts");
});
