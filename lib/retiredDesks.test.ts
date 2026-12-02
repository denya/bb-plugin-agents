// AGT-51 (B-041): front-desk threads a provider switch left behind are archived
// together with the agent.
import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { archiveAgent } from "./ops.ts";

test("archiving an agent archives its current and its retired front-desk threads", async () => {
  const archived: string[] = [];
  const { rt, store } = await fakeRuntime(
    {
      archive: async ({ threadId }: { threadId: string }) => archived.push(threadId),
      experimental_listDescendants: async ({ threadIds }: { threadIds: string[] }) => ({
        threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })),
      }),
      get: async () => ({ title: "x" }),
    },
    {},
  );
  const a = store.require("s").agent;
  a.retiredDesks = ["thr_olddesk1", "thr_olddesk2"];
  const out = await archiveAgent(rt, "s");
  expect(out.archived).toBe(true);
  expect(archived.sort()).toEqual(["thr_fd", "thr_olddesk1", "thr_olddesk2"]);
  expect(store.require("s").agent.retiredDesks).toBeUndefined();
});
