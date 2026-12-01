// B-222 (AGT-201): the sink agent stays askable and cannot be archived.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { archiveAgent, sinkRefusal, updateAgent } from "./ops.ts";
import { newAgentJson } from "./store.ts";

async function world(sink: string) {
  const { rt } = await fakeRuntime({});
  await rt.store.create(newAgentJson({ slug: "sandbox-lead", name: "Lead" }), "Rules.");
  await rt.store.create(newAgentJson({ slug: "sandbox-other", name: "Other" }), "Rules.");
  rt.settings.sinkAgent = sink;
  return rt;
}

test("the sink, by name or slug, cannot be archived or stop taking requests", async () => {
  for (const sink of ["Lead", "lead", "sandbox-lead"]) {
    const rt = await world(sink);
    expect(sinkRefusal(rt, "sandbox-lead")).toContain("«Lead» gets the outcomes");
    expect(sinkRefusal(rt, "sandbox-other")).toBeNull();
    await expect(archiveAgent(rt, "sandbox-lead")).rejects.toThrow("Name another agent there");
    expect(rt.store.require("sandbox-lead").agent.archivedAt ?? null).toBeNull();
    await expect(updateAgent(rt, { slug: "sandbox-lead", mayBeAsked: false })).rejects.toThrow(
      "gets the outcomes",
    );
    expect(rt.store.require("sandbox-lead").agent.mayBeAsked).not.toBe(false);
  }
});

test("no sink set: nothing is guarded", async () => {
  const rt = await world("");
  expect(sinkRefusal(rt, "sandbox-lead")).toBeNull();
  await updateAgent(rt, { slug: "sandbox-lead", mayBeAsked: false });
  expect(rt.store.require("sandbox-lead").agent.mayBeAsked).toBe(false);
});
