// B-199 (Security's audit H6): verbs that change agents or routines are refused
// from the plugin's own threads (front desks, workers, routine runs).
import { expect, test } from "bun:test";
import { defineCli } from "@get-bb/plugin-sdk";
import { moreCommands } from "./cliMore.ts";
import { fakeRuntime } from "./fakes.ts";

test("routine add, import, avatar and sections from a desk thread are forbidden; a list still runs", async () => {
  const { rt } = await fakeRuntime({});
  const needAgent = (slug: string) => {
    if (!rt.store.get(slug)) throw new Error(`No agent "${slug}".`);
    return slug;
  };
  const cli = defineCli({ name: "agents", summary: "t", commands: moreCommands(rt, needAgent) });
  const ctx = { signal: new AbortController().signal };
  const fromDesk = { ...ctx, threadId: "thr_fd" };
  for (const argv of [
    ["routine", "add", "s", "--spec", "[]", "--json"],
    ["routine", "import", "/tmp/none.json", "--json"],
    ["avatar", "s", "--clear", "--json"],
    ["sections", "add", "X", "--json"],
    ["import", "/tmp/none.md", "--json"],
    ["memory", "--flush", "--json"],
    ["probes", "check", "--json"],
  ]) {
    const out = await cli.run(argv, fromDesk);
    expect(out.exitCode, argv.join(" ")).not.toBe(0);
    // AGT-479 (D-094): a per-agent gate names how the user's consent is proven.
    expect(out.stdout ?? out.stderr ?? "", argv.join(" ")).toMatch(
      /plugin's own threads|No message of the user proves this/,
    );
  }
  const list = await cli.run(["sections", "--json"], fromDesk);
  expect(list.exitCode).toBe(0);
});
