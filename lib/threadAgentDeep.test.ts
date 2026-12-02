// Security's review of 0.5.9 (high): a thread an agent's worker spawned works for that
// agent, never as the user's own ordinary thread.
import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { DEEP_LIMIT, threadAgentDeep } from "./threadAgent.ts";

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

// Security's verdict on 0.5.9 (critical 1, owner's §19 / R24): when BB does not answer
// whose a thread is, the thread is routine work (three bans only), never the user's
// ordinary thread with no bans, and never "block everything".
async function chain(parents: Record<string, string | null>, failOn: string[] = []) {
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => {
      const id = String(a.threadId);
      if (failOn.includes(id)) throw new Error("503 Service Unavailable");
      return { id, environmentId: null, parentThreadId: parents[id] ?? null };
    },
  });
  return rt;
}

test("a failed parent lookup makes the thread routine work with no grants", async () => {
  const rt = await chain({ thr_a: "thr_b", thr_b: "thr_c", thr_c: null }, ["thr_b"]);
  const w = await threadAgentDeep(rt, "thr_a");
  expect(w.agent).toBeNull();
  expect(w.routineOrigin).toBe(true);
  expect(w.grants).toEqual([]);
  expect(w.userApproved).toBe(false);
  expect(w.unresolved).toBe(true);
});

test("a failed lookup of the thread itself is routine work too", async () => {
  const rt = await chain({}, ["thr_a"]);
  expect((await threadAgentDeep(rt, "thr_a")).routineOrigin).toBe(true);
});

test("a parent cycle is routine work, not an ordinary thread", async () => {
  const rt = await chain({ thr_a: "thr_b", thr_b: "thr_a" });
  const w = await threadAgentDeep(rt, "thr_a");
  expect(w.routineOrigin).toBe(true);
  expect(w.unresolved).toBe(true);
});

test("a chain deeper than the walk limit is routine work; a short chain of the user's own threads stays ordinary", async () => {
  const deep: Record<string, string | null> = {};
  for (let i = 0; i < DEEP_LIMIT + 8; i++) deep[`thr_d${i}`] = `thr_d${i + 1}`;
  const rt = await chain(deep);
  expect((await threadAgentDeep(rt, "thr_d0")).routineOrigin).toBe(true);
  const own: Record<string, string | null> = {};
  for (let i = 0; i < 8; i++) own[`thr_u${i}`] = i < 7 ? `thr_u${i + 1}` : null;
  const rt2 = await chain(own);
  const w = await threadAgentDeep(rt2, "thr_u0");
  expect(w.agent).toBeNull();
  expect(w.routineOrigin).toBe(false);
  expect(w.unresolved).toBeUndefined();
});

test("replaces 3559fa41's throw: a 503 or a missing ancestor never throws and never makes the thread ordinary", async () => {
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => {
      const id = String(a.threadId);
      if (id === "thr_down") throw new Error("503 Service Unavailable");
      if (id === "thr_gone") throw new Error("Thread not found");
      return { id, environmentId: null, parentThreadId: id === "thr_k1" ? "thr_down" : "thr_gone" };
    },
  });
  for (const id of ["thr_k1", "thr_k2"]) {
    const w = await threadAgentDeep(rt, id);
    expect(w.routineOrigin).toBe(true);
    expect(w.grants).toEqual([]);
  }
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

test("Security on c5267882 (low): BB that returns no thread did not answer — routine, not ordinary", async () => {
  const { rt } = await fakeRuntime({ get: async () => null });
  const w = await threadAgentDeep(rt, "thr_ghost");
  expect(w.unresolved).toBe(true);
  expect(w.routineOrigin).toBe(true);
});
