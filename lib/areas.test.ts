// B-221 (AGT-200): one owner per area; the registry shows who owns what.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { updateAgent } from "./ops.ts";
import { newAgentJson } from "./store.ts";

async function world() {
  const { rt } = await fakeRuntime({});
  await rt.store.create(newAgentJson({ slug: "sandbox-lead", name: "Lead" }), "Rules.");
  await rt.store.create(newAgentJson({ slug: "sandbox-forge", name: "Forge" }), "Rules.");
  await rt.store.create(newAgentJson({ slug: "sandbox-sec", name: "Security" }), "Rules.");
  return rt;
}

test("areas: keys are checked, one owner per key, [] clears", async () => {
  const rt = await world();
  await updateAgent(rt, { slug: "sandbox-forge", areas: ["plugin-code", "plugin-code"] });
  expect(rt.store.require("sandbox-forge").agent.areas).toEqual(["plugin-code"]);
  await expect(updateAgent(rt, { slug: "sandbox-sec", areas: ["plugin-code"] })).rejects.toThrow(
    "already belongs to «Forge»",
  );
  await expect(updateAgent(rt, { slug: "sandbox-sec", areas: ["Plugin Code"] })).rejects.toThrow(
    "short key",
  );
  // An archived owner frees its keys.
  rt.store.require("sandbox-forge").agent.archivedAt = new Date().toISOString();
  await updateAgent(rt, { slug: "sandbox-sec", areas: ["plugin-code", "security"] });
  rt.store.require("sandbox-forge").agent.archivedAt = null;
  await updateAgent(rt, { slug: "sandbox-sec", areas: [] });
  expect(rt.store.require("sandbox-sec").agent.areas).toBeUndefined();
});

test("the registry: askable agents carry their areas", async () => {
  const rt = await world();
  await updateAgent(rt, { slug: "sandbox-forge", areas: ["plugin-code"] });
  const list = rt.askableAgents("sandbox-lead");
  expect(list.find((a) => a.slug === "sandbox-forge")?.areas).toEqual(["plugin-code"]);
  expect(list.find((a) => a.slug === "sandbox-sec")?.areas).toEqual([]);
});
