// B-018 (AGT-37): a test agent is a flag on the agent, not only a `sandbox…` slug.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { summarize, updateAgent } from "./ops.ts";
import { isSandbox } from "./runtime.ts";
import { newAgentJson } from "./store.ts";

test("the quiet-test flag makes any slug a test agent; off goes back", async () => {
  const { rt } = await fakeRuntime({});
  for (const slug of ["alpha", "beta", "sandbox-x"])
    await rt.store.create(newAgentJson({ slug, name: slug }), "Rules.");
  const mine = new Set(["alpha", "beta", "sandbox-x"]);
  const askable = (slug: string) =>
    rt
      .askableAgents(slug)
      .map((a) => a.slug)
      .filter((x) => mine.has(x));
  expect(askable("alpha")).toEqual(["beta"]);
  await updateAgent(rt, { slug: "beta", quietTest: true });
  expect(isSandbox("beta", rt.store.get("beta"))).toBe(true);
  expect(isSandbox("beta")).toBe(false);
  expect(askable("alpha")).toEqual([]);
  expect(askable("beta")).toEqual(["sandbox-x"]);
  expect(rt.memoryOn("beta")).toBe(false);
  expect(summarize(rt, "beta").testAgent).toBe(true);
  await updateAgent(rt, { slug: "beta", quietTest: false });
  expect(rt.store.require("beta").agent.quietTest).toBeUndefined();
  expect(askable("alpha")).toEqual(["beta"]);
});
