// AGT-627: the starred messages and results of all live agents in one list.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { houseStars, type StarsAgent } from "./houseStars.ts";
import { allStars } from "./panel.ts";
import type { StarRow } from "./stars.ts";
import { newAgentJson } from "./store.ts";

const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T12:00:00.000Z`;
const star = (key: string) => ({ key, ts: at(1) }) as unknown as StarRow;
const agent = (slug: string, days: number[], archived = false): StarsAgent => ({
  slug,
  name: slug.toUpperCase(),
  archived,
  stars: days.map((day) => ({ key: `e:c_00000${day}`, at: at(day) })),
  rows: days.map((day) => star(`e:c_00000${day}`)),
});

test("the newest star comes first whichever agent holds it; archived agents are left out", () => {
  const rows = houseStars([agent("a", [1, 5]), agent("b", [3, 5]), agent("z", [9], true)]);
  // Two agents reuse the same entry ids: each row keeps its agent.
  expect(rows.map((r) => [r.agent, r.slug, r.key])).toEqual([
    ["A", "a", "e:c_000005"],
    ["B", "b", "e:c_000005"],
    ["B", "b", "e:c_000003"],
    ["A", "a", "e:c_000001"],
  ]);
});

test("the page alone reads every live agent's stars", async () => {
  const { rt } = await fakeRuntime({});
  await rt.store.create({ ...newAgentJson({ slug: "z", name: "Z" }), archivedAt: at(1) }, "");
  // A test agent is left out, as in the work list.
  await rt.store.create({ ...newAgentJson({ slug: "sandbox-x", name: "X" }) }, "");
  for (const slug of ["s", "z", "sandbox-x"]) {
    const e = await rt.store.append(slug, {
      kind: "task",
      task: "t_1",
      thread: null,
      event: "result",
      title: "Report",
      model: "",
      text: "All good.",
    } as never);
    rt.store.require(slug).starred.items.push({ key: `e:${e?.id}`, at: at(2) });
  }
  expect(() => allStars(rt, { kind: "plugin", pluginId: "other" })).toThrow("Agents page only");
  expect(allStars(rt, { kind: "client" }).items).toMatchObject([
    { slug: "s", agent: "S", kind: "result", title: "Report", text: "All good." },
  ]);
});
