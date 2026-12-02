// AGT-128 (B-143): the --health-notes switch is gone; agent files that still
// carry healthNotes load as before.
import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineCli } from "@get-bb/plugin-sdk";
import { moreCommands } from "./cliMore.ts";
import { fakeRuntime } from "./fakes.ts";
import { newAgentJson, Store } from "./store.ts";

test("bb agents set --health-notes is an unknown option now", async () => {
  const { rt } = await fakeRuntime({});
  const cli = defineCli({ name: "agents", summary: "t", commands: moreCommands(rt, (s) => s) });
  const out = await cli.run(["set", "s", "--health-notes", "on"], {
    signal: new AbortController().signal,
  });
  expect(out.exitCode).not.toBe(0);
  expect(`${out.stdout ?? ""}${out.stderr ?? ""}`).toMatch(/health-notes/);
});

test("an agent.json that still carries healthNotes: true loads", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-hn-"));
  const first = new Store(root);
  await first.loadAll();
  await first.create({ ...newAgentJson({ slug: "h", name: "H" }), healthNotes: true }, "");
  const again = new Store(root);
  await again.loadAll();
  expect(again.get("h")?.agent.name).toBe("H");
});
