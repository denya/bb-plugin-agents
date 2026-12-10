import { expect, test } from "bun:test";
import { buildAgentCard } from "./agentCard.ts";
import { fakeRuntime } from "./fakes.ts";
import { agentCard } from "./ops.ts";
import { newAgentJson } from "./store.ts";
import type { ExchangeItem, Routine, Task } from "./types.ts";

const NOW = Date.parse("2026-12-03T19:00:00Z");
const DAY = 86_400_000;
const exchange = (resolution: ExchangeItem["resolution"], extra: Partial<ExchangeItem> = {}) =>
  ({
    resolution,
    askedAt: new Date(NOW - DAY).toISOString(),
    ...extra,
  }) as ExchangeItem;

test("AGT-233: card derives details from the source records and caps the returns", () => {
  const who = "Keeps example accounts.";
  const scopes = {
    who,
    routines: [{ title: "Check sample receipts" }] as Routine[],
    tasks: [
      { state: "running", matter: { title: "Sample invoice" } },
      { state: "closed", matter: { title: "Old invoice" } },
    ] as Task[],
    requests: [
      { asker: "one", item: exchange("done") },
      { asker: "one", item: exchange("answered") },
      { asker: "two", item: exchange("done", { askedAt: new Date(NOW - 31 * DAY).toISOString() }) },
      ...[1, 2, 3, 4].map((n) => ({
        asker: "two",
        item: exchange("returned", {
          resolvedAt: NOW - n,
          reason: "redirect",
          ...(n < 4 ? { pointer: `agent-${n}` } : {}),
        }),
      })),
    ],
  };
  expect(buildAgentCard(scopes, (slug) => slug, NOW)).toEqual({
    who,
    regularly: ["Check sample receipts"],
    workingOn: ["Sample invoice"],
    requests: 6,
    trackRecord: [
      { asker: "one", done: 1, answered: 1, returned: 0 },
      { asker: "two", done: 0, answered: 0, returned: 4 },
    ],
    notMine: [{ to: "agent-1" }, { to: "agent-2" }, { to: "agent-3" }],
  });
  const empty = buildAgentCard({ who, routines: [], tasks: [], requests: [] }, (slug) => slug, NOW);
  expect(empty).toEqual({
    who,
    regularly: [],
    workingOn: [],
    requests: 0,
    trackRecord: [],
    notMine: [],
  });
});

test("AGT-233: an inaccessible and an unknown agent both have no readable card", async () => {
  const { rt, store } = await fakeRuntime({});
  await store.create(
    newAgentJson({ slug: "reader", name: "Reader", sectionId: "north" }),
    "Checks demos.",
  );
  await store.create(
    newAgentJson({ slug: "subject", name: "Subject", sectionId: "south" }),
    "Checks receipts.",
  );
  await store.create(newAgentJson({ slug: "front", name: "Front", sectionId: "south" }), "");
  await rt.rebuildSeed("subject");
  // AGT-507 (D-102): a closed circle's member is hidden from outsiders; its communicator is not.
  store.sections = {
    schema: 1,
    sections: [
      { id: "north", name: "North", collapsed: false, communicator: "reader", writesTo: [] },
      { id: "south", name: "South", collapsed: false, communicator: "front", writesTo: [] },
    ],
  };
  expect(agentCard(rt, "subject", "reader")).toBeNull();
  expect(agentCard(rt, "nonexistent", "reader")).toBeNull();
  expect(agentCard(rt, "subject")?.who).toBe("Checks receipts.");
  expect(agentCard(rt, "front", "reader")).not.toBeNull();
  const south = store.sections.sections[1];
  if (!south) throw new Error("expected circle");
  south.communicator = "subject";
  expect(agentCard(rt, "subject", "reader")).toEqual(agentCard(rt, "subject"));
});
