// AGT-323 (owner 03.12): delete and restore are reversible, so an agent's worker or
// desk runs them on the user's word; delete takes several slugs, all or none.
// Archive keeps its plugin-thread refusal.
import { expect, test } from "bun:test";
import { defineCli } from "@get-bb/plugin-sdk";
import { moreCommands } from "./cliMore.ts";
import { fakeRuntime } from "./fakes.ts";
import { newAgentJson } from "./store.ts";

async function world(archived: number, active: string[] = []) {
  const { rt, store } = await fakeRuntime({});
  const slugs: string[] = [];
  for (let i = 0; i < archived; i++) {
    const slug = `sandbox-${i}`;
    await store.create(newAgentJson({ slug, name: `Sandbox ${i}` }), "");
    store.require(slug).agent.archivedAt = "2026-12-01T10:00:00Z";
    await store.saveAgent(slug);
    slugs.push(slug);
  }
  for (const slug of active) await store.create(newAgentJson({ slug, name: slug }), "");
  rt.roles.set("thr_w", { slug: "s", role: "worker", ref: "t1" });
  const needAgent = (slug: string) => {
    if (!rt.store.get(slug)) throw new Error(`No agent "${slug}".`);
    return slug;
  };
  const cli = defineCli({ name: "agents", summary: "t", commands: moreCommands(rt, needAgent) });
  const run = (argv: string[], threadId: string) =>
    cli.run(argv, { signal: new AbortController().signal, threadId });
  return { rt, store, slugs, run };
}

test("a worker deletes an archived agent; restore from a worker brings it back", async () => {
  const { store, run } = await world(1);
  const del = await run(["delete", "sandbox-0", "--json"], "thr_w");
  expect(del.exitCode).toBe(0);
  expect(store.deleted()).toContain("sandbox-0");
  const back = await run(["restore", "sandbox-0", "--json"], "thr_w");
  expect(back.exitCode).toBe(0);
  expect(store.deleted()).not.toContain("sandbox-0");
  expect(store.get("sandbox-0")?.agent.archivedAt).toBeTruthy();
});

test("a front desk deletes an archived agent", async () => {
  const { store, run } = await world(1);
  const del = await run(["delete", "sandbox-0"], "thr_fd");
  expect(del.exitCode).toBe(0);
  expect(store.deleted()).toEqual(["sandbox-0"]);
});

test("bulk delete takes exactly the given set", async () => {
  const { store, slugs, run } = await world(41);
  const given = slugs.slice(0, 40);
  const del = await run(["delete", ...given, "--json"], "thr_w");
  expect(del.exitCode).toBe(0);
  expect(JSON.parse(del.stdout ?? "{}").deleted).toHaveLength(40);
  expect(store.deleted().sort()).toEqual([...given].sort());
  expect(store.get(slugs[40] as string)).toBeDefined();
});

test("bulk delete is all or nothing: one active slug refuses the whole call", async () => {
  const { store, slugs, run } = await world(39, ["live"]);
  const del = await run(["delete", ...slugs, "live"], "thr_w");
  expect(del.exitCode).not.toBe(0);
  expect(`${del.stdout ?? ""}${del.stderr ?? ""}`).toContain("live (not archived)");
  expect(store.deleted()).toEqual([]);
});

test("a second delete of the same slug is agent_not_found and changes nothing", async () => {
  const { store, run } = await world(2);
  expect((await run(["delete", "sandbox-0"], "thr_w")).exitCode).toBe(0);
  const again = await run(["delete", "sandbox-0", "--json"], "thr_w");
  expect(again.exitCode).not.toBe(0);
  expect(`${again.stdout ?? ""}${again.stderr ?? ""}`).toContain("agent_not_found");
  expect(store.deleted()).toEqual(["sandbox-0"]);
});

test("one argument with several slugs on separate lines (zsh $LIST) deletes each", async () => {
  const { store, run } = await world(3);
  const del = await run(["delete", "sandbox-0\nsandbox-1 sandbox-2"], "thr_w");
  expect(del.exitCode).toBe(0);
  expect(store.deleted().sort()).toEqual(["sandbox-0", "sandbox-1", "sandbox-2"]);
});
