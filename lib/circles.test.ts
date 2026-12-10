import { expect, spyOn, test } from "bun:test";
import { setThread } from "./bindings.ts";
import { canReach } from "./circles.ts";
import { ask } from "./exchange.ts";
import { fakeRuntime, userTurn } from "./fakes.ts";
import { find } from "./find.ts";
import { agentCard, collapseSection, saveCircle, saveSections } from "./ops.ts";
import { dropTitleCache, threadSend } from "./route.ts";
import { newAgentJson, Store } from "./store.ts";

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
type Rules = Parameters<typeof canReach>[2];
const rules: Rules = {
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

test("personal bot can reach communicators; a section without a communicator is open (AGT-469)", () => {
  expect(canReach(bot, south, rules)).toEqual({ allowed: true });
  expect(canReach(south, bot, rules)).toMatchObject({ allowed: false });
  expect(canReach(bot, { slug: "ordinary", sectionId: B.id }, rules)).toMatchObject({
    allowed: false,
  });
  // AGT-469: a section without a communicator is an ordinary open section both ways.
  const southMember = { slug: "south-member", sectionId: B.id };
  const northMember = { slug: "north-member", sectionId: A.id };
  const variants: Rules[] = [
    { ...rules, sections: [A, { ...B, communicator: null }] },
    { ...rules, sections: [A, { id: B.id, name: B.name, collapsed: false }] },
    { ...rules, isMember: (slug) => slug !== B.communicator },
  ];
  for (const open of variants) {
    for (const [from, to] of [
      [northMember, southMember],
      [southMember, northMember],
      [north, southMember],
      [southMember, north],
      [bot, southMember],
    ] as const)
      expect(canReach(from, to, open)).toEqual({ allowed: true });
    expect(canReach(southMember, bot, open)).toMatchObject({ allowed: false });
  }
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
  await collapseSection(rt, A.id, true);
  await saveSections(rt, [
    { id: A.id, name: "North team", collapsed: false },
    { id: B.id, name: B.name, collapsed: false },
  ]);
  const reloaded = new Store(root);
  await reloaded.loadAll();
  expect(reloaded.sections.sections).toEqual([
    { id: A.id, name: "North team", collapsed: true, communicator: north.slug, writesTo: [B.id] },
    { id: B.id, name: B.name, collapsed: false, communicator: null },
  ]);
});

test("a stale fold preserves a concurrent structural edit and rolls back on write failure", async () => {
  const { rt, store } = await fakeRuntime({});
  store.sections = { schema: 1, sections: [A, B] };
  await store.create(newAgentJson({ slug: north.slug, name: "North Lead", sectionId: A.id }), "");
  const route = () => canReach(north, south, { ...rules, sections: store.sections.sections });
  const before = route();
  await Promise.all([
    saveSections(rt, [A, B, { name: "New team", collapsed: false }]),
    collapseSection(rt, A.id, true),
  ]);
  expect(store.sections.sections.map(({ name, collapsed }) => [name, collapsed])).toEqual([
    [A.name, true],
    [B.name, false],
    ["New team", false],
  ]);
  expect(store.require(north.slug).agent.sectionId).toBe(A.id);
  expect(route()).toEqual(before);
  const write = spyOn(store, "saveSections").mockRejectedValueOnce(new Error("write failed"));
  await expect(collapseSection(rt, A.id, false)).rejects.toThrow("write failed");
  expect(store.sections.sections[0]?.collapsed).toBe(true);
  await collapseSection(rt, A.id, false);
  expect(store.sections.sections[0]?.collapsed).toBe(false);
  write.mockRestore();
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

test("find and send respect a known thread circle only in enforce mode", async () => {
  const ordinary = {
    id: "thr_plain",
    title: "Shared example",
    visibility: "visible",
    projectId: "proj_personal",
    updatedAt: Date.now(),
  };
  const worker = { ...ordinary, id: "thr_circle", title: "Private example" };
  const { rt, store } = await fakeRuntime({
    list: async () => [worker, ordinary],
    get: async ({ threadId }: { threadId: string }) => (threadId === worker.id ? worker : ordinary),
  });
  store.sections = { schema: 1, sections };
  store.require("s").agent.sectionId = A.id;
  await store.create(newAgentJson({ slug: south.slug, name: "South Lead", sectionId: B.id }), "");
  await store.create(newAgentJson({ slug: north.slug, name: "North Lead", sectionId: A.id }), "");
  rt.roles.set(worker.id, { slug: south.slug, role: "worker", ref: "t_aaaaaa" });
  await userTurn(store);
  dropTitleCache();
  const logs = spyOn(rt.bb.log, "info");
  const check = spyOn(rt, "verifier");
  const list = async () => (await find(rt, "s", { kinds: ["thread"] })).map((row) => row.handle);
  expect(await list()).toContain("src:thread:thr_circle");
  expect(logs.mock.calls.filter(([line]) => line.includes("would hide"))).toHaveLength(1);
  rt.settings = { ...rt.settings, circlesMode: "enforce" };
  expect(await list()).toEqual(["src:thread:thr_plain"]);
  await setThread(rt, ordinary.id, south.slug);
  expect(await list()).toEqual(["src:thread:thr_plain"]);
  expect(await threadSend(rt, "s", { source: "src:thread:thr_circle" })).toEqual({
    refused: "This thread belongs to an agent in another circle.",
  });
  expect(check).not.toHaveBeenCalled();
  expect(store.sections.sections).toEqual(sections);
  store.require(south.slug).agent.sectionId = "missing";
  expect(await list()).toContain("src:thread:thr_circle");
});

test("enforce: a None section gets requests, threads and cards across circles (AGT-469)", async () => {
  const worker = {
    id: "thr_open",
    title: "Open example",
    visibility: "visible",
    projectId: "proj_personal",
    updatedAt: Date.now(),
  };
  const { rt, store } = await fakeRuntime({
    list: async () => [worker],
    get: async () => worker,
  });
  store.sections = { schema: 1, sections: [A, { ...B, communicator: null }] };
  for (const agent of [north, member, { slug: "south-member", sectionId: B.id }])
    await store.create(
      newAgentJson({ slug: agent.slug, name: agent.slug, sectionId: agent.sectionId }),
      "",
    );
  store.require("s").agent.sectionId = A.id;
  rt.roles.set(worker.id, { slug: "south-member", role: "worker", ref: "t_aaaaaa" });
  await userTurn(store);
  dropTitleCache();
  spyOn(rt, "chatSend").mockImplementation(async () => ({}) as never);
  const logs = spyOn(rt.bb.log, "info");
  expect(agentCard(rt, "south-member", member.slug)).not.toBeNull();
  rt.settings = { ...rt.settings, circlesMode: "enforce" };
  expect(
    await ask(rt, member.slug, { agent: "south-member", request: "Into open." }, { direct: true }),
  ).toEqual({ state: "sent" });
  expect(
    await ask(
      rt,
      "south-member",
      { agent: member.slug, request: "Out of open." },
      { direct: true },
    ),
  ).toEqual({ state: "sent" });
  expect(logs.mock.calls.filter(([line]) => /circle check/.test(line))).toHaveLength(0);
  expect((await find(rt, "s", { kinds: ["thread"] })).map((row) => row.handle)).toContain(
    "src:thread:thr_open",
  );
  expect(await threadSend(rt, "s", { source: "src:thread:thr_open" })).not.toEqual({
    refused: "This thread belongs to an agent in another circle.",
  });
  expect(agentCard(rt, "south-member", member.slug)).not.toBeNull();
  expect(agentCard(rt, member.slug, "south-member")).not.toBeNull();
  // The reverse: an agent of the open section reaches a thread of a closed one.
  rt.roles.set(worker.id, { slug: north.slug, role: "worker", ref: "t_aaaaaa" });
  store.require("s").agent.sectionId = B.id;
  expect((await find(rt, "s", { kinds: ["thread"] })).map((row) => row.handle)).toContain(
    "src:thread:thr_open",
  );
});
