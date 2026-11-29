// Ready-made agents: a preset gives the name, emoji, instructions and, for the
// plugin expert, the plugin's own source folder.

import { describe, expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { createAgent } from "./ops.ts";
import { pluginSourceDir } from "./presets.ts";

describe("presets", () => {
  test("the plugin expert starts bound to the plugin source with its instructions", async () => {
    const { rt } = await fakeRuntime({});
    const made = await createAgent(rt, {
      name: "",
      role: "",
      bindings: [],
      preset: "plugin-expert",
    });
    const agent = rt.store.require(made.slug).agent;
    expect(agent.name).toBe("Forge");
    expect(agent.avatar).toEqual({ kind: "emoji", value: "🔧" });
    const source = pluginSourceDir();
    expect(source).not.toBeNull();
    expect(agent.bindings.map((b) => b.path)).toEqual([source ?? ""]);
    expect(await rt.store.readFileText(made.slug, "identity")).toContain("Agents plugin");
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
