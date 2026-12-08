import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeRuntime } from "./fakes.ts";
import { firstIdentityLine } from "./identity.ts";
import { migrateAll } from "./migrate.ts";
import { newAgentJson } from "./store.ts";
import { WHO_LINE_MAX } from "./types.ts";

test("AGT-233: Other agents keeps the full 115 characters and marks a longer Who line", async () => {
  const { rt, store } = await fakeRuntime({});
  const full = "A".repeat(115);
  const long = "🧭".repeat(160);
  await store.create(newAgentJson({ slug: "short", name: "Short" }), `# Short\n${full}`);
  await store.create(newAgentJson({ slug: "long", name: "Long" }), `# Long\n${long}`);
  await rt.rebuildSeed("short");
  await rt.rebuildSeed("long");
  const roles = rt.askableAgents("s");
  expect(roles.find((r) => r.slug === "short")?.role).toBe(full);
  const visible = roles.find((r) => r.slug === "long")?.role ?? "";
  expect(visible.endsWith("…(cut)")).toBe(true);
  expect(Array.from(visible)).toHaveLength(WHO_LINE_MAX);
  expect(visible).toBe(`${"🧭".repeat(WHO_LINE_MAX - "…(cut)".length)}…(cut)`);
  expect(Array.from(firstIdentityLine(`# Long\n${long}`, "Long"))).toHaveLength(160);
});

test("AGT-233: migration retires an empty legacy list and keeps nonempty data inert", async () => {
  const { rt, store } = await fakeRuntime({});
  const agent = store.require("s").agent;
  const legacy = agent as typeof agent & { areas?: string[] };
  const path = join(store.dir("s"), "agent.json");
  legacy.areas = [];
  await store.saveAgent("s");
  await migrateAll(store, { hindsightConfigured: false });
  expect(JSON.parse(await readFile(path, "utf8"))).not.toHaveProperty("areas");
  legacy.areas = ["legacy-topic"];
  await store.saveAgent("s");
  await migrateAll(store, { hindsightConfigured: false });
  expect(JSON.parse(await readFile(path, "utf8")).areas).toEqual(["legacy-topic"]);
  await store.create(newAgentJson({ slug: "reader", name: "Reader" }), "");
  expect(rt.askableAgents("reader").find((a) => a.slug === "s")).not.toHaveProperty("areas");
});
