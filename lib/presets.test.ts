// Ready-made agents: a preset gives the name, emoji, instructions and, for the
// plugin expert, the plugin's own source folder.

import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { rpcContract } from "../contract.ts";
import { fakeRuntime } from "./fakes.ts";
import { createAgent } from "./ops.ts";
import { isOwnCheckout } from "./presets.ts";

async function sourceFixture(root: string) {
  await mkdir(join(root, "lib"), { recursive: true });
  await mkdir(join(root, ".git"));
  await writeFile(join(root, "server.ts"), "");
  await writeFile(join(root, "package.json"), "{}");
  return pathToFileURL(join(root, "lib", "presets.ts")).href;
}

describe("presets", () => {
  test("the page's preset request passes the contract; a blank name without a preset does not", () => {
    const input = rpcContract["agents.create"].input;
    const page = { name: "", role: "", bindings: [], sectionId: null };
    expect(input.safeParse({ ...page, preset: "plugin-expert" }).success).toBe(true);
    expect(input.safeParse(page).success).toBe(false);
  });

  test("a new agent copies notes to shared memory when it is set up; sandbox agents never", async () => {
    const { rt } = await fakeRuntime({});
    const make = async (name: string) =>
      rt.store.require((await createAgent(rt, { name, role: "", bindings: [] })).slug).agent;
    expect((await make("Off")).hindsightSync).toBe(false);
    rt.memory = { hs: { configured: () => true } } as unknown as typeof rt.memory;
    expect((await make("Ann")).hindsightSync).toBe(true);
    expect((await make("sandbox-new")).hindsightSync).toBe(false);
  });

  test("the plugin expert starts bound to the plugin source with its instructions", async () => {
    const { rt, root } = await fakeRuntime({});
    expect(isOwnCheckout(root)).toBe(false);
    const source = join(root, "checkout");
    const from = await sourceFixture(source);
    const input = { name: "", role: "", bindings: [], preset: "plugin-expert" };
    const made = await createAgent(rt, input, from);
    const agent = rt.store.require(made.slug).agent;
    expect(agent.name).toBe("Manetes");
    expect(agent.avatar).toEqual({ kind: "emoji", value: "🛠️" });
    expect(agent.bindings.map((b) => b.path)).toEqual([source]);
    expect(await rt.store.readFileText(made.slug, "identity")).toContain(
      "developer of this Front Desk",
    );

    const cache = join(root, ".bb", "plugins", "cache", "git", "github.com", "o", "r");
    const cachedFrom = await sourceFixture(cache);
    const cached = await createAgent(rt, input, cachedFrom);
    expect(rt.store.require(cached.slug).agent.bindings).toEqual([]);
  });

  test("a typed name and role win over the preset's", async () => {
    const { rt } = await fakeRuntime({});
    const made = await createAgent(rt, {
      name: "Buddy",
      role: "Just chat.",
      bindings: [],
      preset: "companion",
    });
    expect(made.name).toBe("Buddy");
    expect(await rt.store.readFileText(made.slug, "identity")).toBe("Just chat.\n");
  });

  test("an unknown preset is refused", async () => {
    const { rt } = await fakeRuntime({});
    await expect(
      createAgent(rt, { name: "", role: "", bindings: [], preset: "nope" }),
    ).rejects.toThrow("No preset");
  });
});

test("two agents created at once with one name get two slugs and keep their own instructions", async () => {
  const { rt } = await fakeRuntime({});
  const [a, b] = await Promise.all([
    createAgent(rt, { name: "Budget", role: "First", bindings: [] }),
    createAgent(rt, { name: "Budget", role: "Second", bindings: [] }),
  ]);
  expect(new Set([a.slug, b.slug]).size).toBe(2);
  expect((await rt.store.readFileText(a.slug, "identity")).trim()).toBe("First");
  expect((await rt.store.readFileText(b.slug, "identity")).trim()).toBe("Second");
});
