// B-009: agents from Markdown files arrive archived; a taken name is left alone.
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importAgents, importAgentsText, parseAgentFile } from "./agentImport.ts";
import { fakeRuntime } from "./fakes.ts";

test("front matter gives name, role line and emoji; the body is the instructions", () => {
  const a = parseAgentFile(
    '---\nname: "Code Reviewer"\ndescription: Reviews diffs for bugs\nemoji: 🔍\ntools: Read, Grep\n---\nYou review code.\n',
    "/x/reviewer.md",
  );
  expect(a).toEqual({
    name: "Code Reviewer",
    instructions: "Reviews diffs for bugs\n\nYou review code.",
    emoji: "🔍",
  });
  // No front matter: the file name names it.
  const b = parseAgentFile("Plan meals for the week.", "/x/meal_planner.md");
  expect(b.name).toBe("meal planner");
  expect(b.instructions).toBe("Plan meals for the week.");
});

test("a folder imports each .md as an archived agent; an existing name and an empty file are reported", async () => {
  const { rt } = await fakeRuntime({});
  rt.rebuildSeed = async () => {};
  const dir = await mkdtemp(join(tmpdir(), "agents-import-"));
  await mkdir(join(dir, "sub"));
  await writeFile(join(dir, "a.md"), "---\nname: Chef\nemoji: 🍳\n---\nCook dinners.\n");
  await writeFile(join(dir, "b.md"), "---\nname: S\n---\nDuplicate of the test agent.\n");
  await writeFile(join(dir, "c.md"), "---\nname: Empty\n---\n");
  await writeFile(join(dir, "notes.txt"), "not an agent");
  const dry = await importAgents(rt, [dir], { dryRun: true });
  expect(dry.map((r) => [r.name, r.state])).toEqual([
    ["Chef", "would-create"],
    ["S", "exists"],
    ["Empty", "error"],
  ]);
  expect(rt.store.slugs()).toEqual(["s"]);
  const rows = await importAgents(rt, [dir]);
  const chef = rows.find((r) => r.name === "Chef");
  expect(chef?.state).toBe("created");
  const agent = rt.store.require(chef?.slug as string).agent;
  expect(agent.archivedAt).toBeTruthy();
  expect(agent.avatar).toEqual({ kind: "emoji", value: "🍳" });
  expect(importAgentsText(rows, false)).toContain("1 created, archived");
  // Again: now it exists.
  const again = await importAgents(rt, [join(dir, "a.md")]);
  expect(again[0]?.state).toBe("exists");
  await expect(importAgents(rt, ["relative.md"])).rejects.toThrow("absolute");
});
