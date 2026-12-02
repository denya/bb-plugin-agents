// Security's review of 0.5.9 (high): a thread an agent's worker spawned works for that
// agent, never as the user's own ordinary thread.
import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { threadAgentDeep } from "./threadAgent.ts";

test("a subthread of an agent's worker inherits the agent and its bans; the user's own subthread stays ordinary", async () => {
  const parents: Record<string, string | null> = {
    thr_kid: "thr_w1",
    thr_kid2: "thr_kid",
    thr_own: "thr_user",
  };
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({
      id: a.threadId,
      environmentId: null,
      parentThreadId: parents[String(a.threadId)] ?? null,
    }),
  });
  const r = rt.store.require("s");
  r.tasks.tasks.push({
    ...(r.tasks.tasks[0] ?? {}),
    ref: "t_w1",
    threadId: "thr_w1",
    routine: null,
    authorised: [],
  } as never);
  expect((await threadAgentDeep(rt, "thr_kid")).agent).toBe("s");
  expect((await threadAgentDeep(rt, "thr_kid2")).agent).toBe("s");
  expect((await threadAgentDeep(rt, "thr_own")).agent).toBeNull();
});
