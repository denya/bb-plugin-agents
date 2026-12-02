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

test("Security's re-check (critical): a failed lookup throws, a long chain or a loop is routine work, never the user's", async () => {
  const parents: Record<string, string | null> = {
    a: "b",
    b: "a",
    d1: "d2",
    d2: "d3",
    d3: "d4",
    d4: "d5",
    d5: "d6",
  };
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => {
      const id = String(a.threadId);
      if (id === "thr_down") throw new Error("503 Service Unavailable");
      if (id === "thr_gone") throw new Error("Thread not found");
      return {
        id,
        environmentId: null,
        parentThreadId: parents[id] ?? (id === "thr_kid503" ? "thr_down" : null),
      };
    },
  });
  expect((await threadAgentDeep(rt, "a")).routineOrigin).toBe(true);
  expect((await threadAgentDeep(rt, "d1")).routineOrigin).toBe(true);
  await expect(threadAgentDeep(rt, "thr_kid503")).rejects.toThrow(/503/);
  expect(await threadAgentDeep(rt, "thr_gone")).toMatchObject({
    agent: null,
    routineOrigin: false,
  });
});

test("Security's re-check of 115229b0: a gone ancestor is routine work; depth and loop carry no grants; spawned threads are refused", async () => {
  const parents: Record<string, string | null> = {
    kid: "thr_gone_parent",
    a: "b",
    b: "a",
    sp: "thr_w1",
  };
  const { rt } = await fakeRuntime({
    get: async (x: Record<string, unknown>) => {
      const id = String(x.threadId);
      if (id === "thr_gone_parent")
        throw Object.assign(new Error("Thread not found"), { status: 404 });
      return { id, environmentId: null, parentThreadId: parents[id] ?? null };
    },
  });
  expect(await threadAgentDeep(rt, "kid")).toMatchObject({
    routineOrigin: true,
    grants: [],
    userApproved: false,
  });
  expect(await threadAgentDeep(rt, "a")).toMatchObject({
    routineOrigin: true,
    grants: [],
    userApproved: false,
  });
  const r = rt.store.require("s");
  r.tasks.tasks.push({
    ...(r.tasks.tasks[0] ?? {}),
    ref: "t_w1",
    threadId: "thr_w1",
    routine: null,
    authorised: [],
  } as never);
  const { refuseFromAgentWork } = await import("./cliMore.ts");
  await expect(refuseFromAgentWork(rt, "sp", "Trust")).rejects.toThrow(/spawned/);
  await expect(refuseFromAgentWork(rt, "thr_user_own", "Trust")).resolves.toBeUndefined();
});
