// B-060: the page's reads refresh by their contract tags alone. Runtime.signal
// marks every tag of those reads stale, so no page hook refetches by hand on
// the "agents" realtime signal. Both together made each read run twice per
// mounted hook: one change cost 12 agents.list calls with a chat open.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { rpcContract } from "../contract.ts";
import { fakeRuntime } from "./fakes.ts";
import type { Runtime } from "./runtime.ts";

const root = join(import.meta.dir, "..");

/** The reads the page keeps open for an agent, with the input each hook sends. */
const PAGE_READS = [
  ["agents.list", null],
  ["works.list", { at: 0 }],
  ["chat.list", { slug: "s", limit: 300 }],
  ["tasks.list", { slug: "s" }],
  ["routines.list", { slug: "s" }],
] as const;

type Invalidate = { experimental_invalidate(tags: readonly string[]): void };

/** Collects the tags a runtime marks stale. */
function staleTags(rt: Runtime): string[] {
  const stale: string[] = [];
  (rt.bb.rpc as Invalidate).experimental_invalidate = (tags) => {
    stale.push(...tags);
  };
  return stale;
}

test("a signal marks stale at least one tag of every read the page keeps open", async () => {
  const { rt } = await fakeRuntime({});
  const stale = staleTags(rt);
  rt.signal("s", "chat");
  for (const [method, input] of PAGE_READS) {
    const tagsOf = (rpcContract[method] as { tags?: (input: never) => string[] }).tags;
    const tags = tagsOf?.(input as never) ?? [];
    expect(tags.length, method).toBeGreaterThan(0);
    expect(
      tags.some((t) => stale.includes(t)),
      `${method}: ${tags.join(", ")}`,
    ).toBe(true);
  }
});

test("a routines signal also marks the all-agents routines budget stale", async () => {
  const { rt } = await fakeRuntime({});
  const stale = staleTags(rt);
  rt.signal("s", "routines");
  expect(stale).toContain("routines:s");
  expect(stale).toContain("routines");
});

test("another agent's signal leaves this agent's chat and tasks alone", async () => {
  const { rt } = await fakeRuntime({});
  const stale = staleTags(rt);
  rt.signal("other", "chat");
  expect(stale).toContain("agents");
  expect(stale).not.toContain("chat:s");
  expect(stale).not.toContain("tasks:s");
});

test("the page's data hooks do not refetch by hand on the realtime signal", () => {
  for (const file of ["ui/shared.ts", "ui/BackgroundPanel.tsx"]) {
    const src = readFileSync(join(root, file), "utf8");
    expect(src, file).not.toContain("useRealtime(");
  }
});
