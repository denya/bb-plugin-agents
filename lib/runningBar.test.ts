import { expect, test } from "bun:test";
import { queuedLabel, stackQueuedLabel, stackSummary } from "./runningBar.ts";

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
});

test("AGT-438: the stack's queue label", () => {
  expect(stackQueuedLabel(stackSummary([{ queued: 0 }, { queued: 0 }]))).toBe("");
  expect(stackQueuedLabel(stackSummary([{ queued: 0 }, { queued: 2 }]))).toBe(queuedLabel(2));
  expect(stackQueuedLabel(stackSummary([{ queued: 1 }, { queued: 0 }, { queued: 2 }]))).toBe(
    "3 messages wait in 2 workers",
  );
});
