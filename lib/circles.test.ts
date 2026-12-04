import { expect, spyOn, test } from "bun:test";
import { canReach } from "./circles.ts";
import { ask } from "./exchange.ts";
import { fakeRuntime } from "./fakes.ts";
import { saveCircle, saveSections } from "./ops.ts";
import { newAgentJson, Store } from "./store.ts";
import type { Section } from "./types.ts";

const A = {
  id: "north",
  name: "North",
  collapsed: false,
  communicator: "north-lead",
  writesTo: ["south"],
};
const B = {
  id: "south",
  name: "South",
  collapsed: false,
  communicator: "south-lead",
  writesTo: [],
};
const north = { slug: "north-lead", sectionId: A.id };
const south = { slug: "south-lead", sectionId: B.id };
const member = { slug: "north-member", sectionId: A.id };
const bot = { slug: "personal", sectionId: null };
const sections = [A, B];
const rules = {
  sections,
  personalBot: bot.slug,
  isMember: () => true,
  name: (slug: string) => slug,
};

test("circle links are directional, with communicators on each end and ordinary access inside a circle", () => {
  expect(canReach(north, south, rules)).toEqual({ allowed: true });
  expect(canReach(south, north, rules)).toMatchObject({
    allowed: false,
    reason: expect.stringContaining("no link"),
  });
  expect(canReach(member, south, rules)).toMatchObject({
    allowed: false,
    reason: expect.stringContaining(north.slug),
  });
  expect(canReach(north, { slug: "south-member", sectionId: B.id }, rules)).toMatchObject({
    allowed: false,
    reason: expect.stringContaining(south.slug),
  });
  expect(canReach(member, north, rules)).toEqual({ allowed: true });
});

test("personal bot can reach communicators and chooses no circle; missing config stays open", () => {
  expect(canReach(bot, south, rules)).toEqual({ allowed: true });
  expect(canReach(south, bot, rules)).toMatchObject({ allowed: false });
  expect(canReach(bot, { slug: "ordinary", sectionId: B.id }, rules)).toMatchObject({
    allowed: false,
  });
  const unconfigured: Section = { id: B.id, name: B.name, collapsed: false };
  expect(canReach(north, south, { ...rules, sections: [A, unconfigured] })).toEqual({
    allowed: true,
    unconfigured: true,
  });
  expect(
    canReach(north, south, { ...rules, sections: [A, { ...B, communicator: null }] }),
  ).toMatchObject({ allowed: false, reason: expect.stringContaining("closed") });
  expect(canReach(north, south, { ...rules, isMember: () => false })).toEqual({
    allowed: true,
    unconfigured: true,
  });
});

test("a link and a deliberate None survive reload and an unrelated section rename", async () => {
  const { rt, store, root } = await fakeRuntime({});
  store.sections = {
    schema: 1,
    sections: [
      { id: A.id, name: A.name, collapsed: false },
      { id: B.id, name: B.name, collapsed: false },
    ],
  };
  await store.create(newAgentJson({ slug: north.slug, name: "North Lead", sectionId: A.id }), "");
  await saveCircle(rt, {
    circle: A.name,
    communicator: "North Lead",
    link: { circle: B.name, on: true },
  });
  await saveCircle(rt, { circle: B.id, communicator: null });
  await saveSections(rt, [
    { id: A.id, name: "North team", collapsed: true },
    { id: B.id, name: B.name, collapsed: false },
  ]);
  const reloaded = new Store(root);
  await reloaded.loadAll();
  expect(reloaded.sections.sections).toEqual([
    { id: A.id, name: "North team", collapsed: true, communicator: north.slug, writesTo: [B.id] },
    { id: B.id, name: B.name, collapsed: false, communicator: null },
  ]);
});

test("log-only records a refusal without blocking, enforcement blocks it before opening a request", async () => {
  const { rt, store } = await fakeRuntime({});
  for (const agent of [north, south, member]) {
    await store.create(
      newAgentJson({ slug: agent.slug, name: agent.slug, sectionId: agent.sectionId }),
      "",
    );
  }
  store.sections = { schema: 1, sections };
  const chat = spyOn(rt, "chatSend").mockImplementation(async () => ({}) as never);
  const logs = spyOn(rt.bb.log, "info");
  expect(
    await ask(rt, member.slug, { agent: south.slug, request: "Check example." }, { direct: true }),
  ).toEqual({ state: "sent" });
  expect(logs).toHaveBeenCalledWith(expect.stringContaining("circle check would refuse"));
  rt.settings = { ...rt.settings, circlesMode: "enforce" };
  expect(
    await ask(
      rt,
      member.slug,
      { agent: south.slug, request: "Another example." },
      { direct: true },
    ),
  ).toMatchObject({ refused: expect.stringContaining(north.slug) });
  expect(chat).toHaveBeenCalledTimes(1);
  expect(store.require(member.slug).exchanges.items).toHaveLength(1);
  store.require(member.slug).agent.mayAsk = false;
  expect(
    await ask(
      rt,
      member.slug,
      { agent: north.slug, request: "Inside the circle." },
      { direct: true },
    ),
  ).toEqual({ state: "sent" });
});
