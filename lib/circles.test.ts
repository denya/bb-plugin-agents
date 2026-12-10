import { expect, spyOn, test } from "bun:test";
import { canReach } from "./circles.ts";
import { ask, setReturnScheduler } from "./exchange.ts";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { find } from "./find.ts";
import { agentCard, collapseSection, saveCircle, saveSections } from "./ops.ts";
import { dropTitleCache, threadSend } from "./route.ts";
import { newAgentJson, Store } from "./store.ts";
import type { Task, UserEntry } from "./types.ts";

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

test("AGT-507: outside a closed circle, a member is routed to its communicator; nothing is refused", () => {
  const southMember = { slug: "south-member", sectionId: B.id };
  const loose = { slug: "loose", sectionId: null };
  const routed = { route: south.slug, circle: B.name };
  expect(canReach(north, south, rules)).toEqual({ allowed: true });
  // Was «no link»: writesTo no longer blocks.
  expect(canReach(south, north, rules)).toEqual({ allowed: true });
  // Was «ask your communicator»: senders are not restricted.
  expect(canReach(member, south, rules)).toEqual({ allowed: true });
  expect(canReach(north, southMember, rules)).toEqual(routed);
  expect(canReach(member, southMember, rules)).toEqual(routed);
  // No section at all: routed too (was a pass).
  expect(canReach(loose, southMember, rules)).toEqual(routed);
  expect(canReach(member, north, rules)).toEqual({ allowed: true });
  expect(canReach(southMember, south, rules)).toEqual({ allowed: true });
  // The personal bot reaches anyone; a section without a communicator is open (AGT-469).
  expect(canReach(bot, south, rules)).toEqual({ allowed: true });
  expect(canReach(bot, { slug: "ordinary", sectionId: B.id }, rules)).toEqual({ allowed: true });
  expect(canReach(south, bot, rules)).toMatchObject({ allowed: false });
  const northMember = { slug: "north-member", sectionId: A.id };
  const variants: Rules[] = [
    { ...rules, sections: [A, { ...B, communicator: null }] },
    { ...rules, sections: [A, { id: B.id, name: B.name, collapsed: false }] },
    { ...rules, isMember: (slug) => slug !== B.communicator },
  ];
  for (const open of variants) {
    for (const [from, to] of [
      [northMember, southMember],
      [north, southMember],
      [southMember, north],
      [bot, southMember],
    ] as const)
      expect(canReach(from, to, open)).toEqual({ allowed: true });
    // The open section's member still meets North's communicator for North's members.
    expect(canReach(southMember, northMember, open)).toEqual({ route: north.slug, circle: A.name });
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

// ---- AGT-507 (D-099, D-102): the live shape, with made-up names ----------
// team: closed, communicator lead (no delegate of maker or designer);
// firm: closed, communicator desk; home: open (None); personal: open (no field).
const TEAM = { id: "team", name: "Team", collapsed: false, communicator: "lead" };
const FIRM = { id: "firm", name: "Firm", collapsed: false, communicator: "desk" };
const HOME = { id: "home", name: "Home", collapsed: false, communicator: null };
const PERSONAL = { id: "personal", name: "Personal", collapsed: false };
const MEMBERS: Array<[string, string | null]> = [
  ["lead", TEAM.id],
  ["maker", TEAM.id],
  ["designer", TEAM.id],
  ["desk", FIRM.id],
  ["cases", FIRM.id],
  ["hub", HOME.id],
  ["chef", HOME.id],
  ["money", PERSONAL.id],
  ["mybot", PERSONAL.id],
  ["loose", null],
];
const entryBase = {
  replyTo: null,
  attachments: [],
  delivery: "sent" as const,
  queuedMessageId: null,
  messageSequence: 1,
  intentSeq: 0,
  stateRange: null,
  historyFor: null,
  tasksHash: null,
};

async function circles(mode: "log-only" | "enforce" = "log-only") {
  const thread = {
    id: "thr_work",
    title: "Maker work",
    visibility: "visible",
    projectId: "proj_personal",
    updatedAt: Date.now(),
  };
  const { rt, store } = await fakeRuntime({ list: async () => [thread], get: async () => thread });
  store.sections = { schema: 1, sections: [TEAM, FIRM, HOME, PERSONAL] };
  for (const [slug, sectionId] of MEMBERS)
    await store.create(newAgentJson({ slug, name: `${slug} agent`, sectionId }), "Rules.");
  rt.settings = { ...rt.settings, circlesMode: mode, personalBot: "mybot" };
  rt.roles.set(thread.id, { slug: "maker", role: "worker", ref: "t_aaaaaa" });
  setReturnScheduler(() => undefined);
  const landed: string[] = [];
  rt.chatSend = (async (
    slug: string,
    input: { text: string; sender: UserEntry["sender"]; clientKey: string },
  ) => {
    landed.push(slug);
    return rt.store.run(slug, async () =>
      rt.store.append(slug, {
        kind: "user",
        text: input.text,
        clientKey: input.clientKey,
        sender: input.sender,
        ...entryBase,
      }),
    );
  }) as unknown as typeof rt.chatSend;
  return { rt, store, landed };
}

const direct = { direct: true } as const;

test("AGT-507 tests 1–7, 10, 11, 16, 17: routed to the communicator, never refused, in both modes", async () => {
  for (const mode of ["log-only", "enforce"] as const) {
    const { rt, store, landed } = await circles(mode);
    const logs = spyOn(rt.bb.log, "info");
    const send = (from: string, to: string) =>
      ask(rt, from, { agent: to, request: `${from} to ${to}.` }, direct);
    // 1, 16: firm → maker goes to lead; the note names only lead and the circle.
    const one = await send("desk", "maker");
    expect(one).toEqual({
      state: "sent",
      note: "Went to «lead agent», who answers for «Team»; its answer comes back to you. Go on with your work.",
    });
    expect(landed.at(-1)).toBe("lead");
    const item = store.require("desk").exchanges.items.at(-1);
    expect(item).toMatchObject({ to: "lead", routedFor: "maker" });
    expect(item?.text).toStartWith("Meant for «maker agent» (Team).");
    // 2: an open section's sender is routed too; 17: so is home (None).
    expect(await send("money", "designer")).toMatchObject({
      state: "sent",
      note: expect.any(String),
    });
    expect(landed.at(-1)).toBe("lead");
    expect(await send("hub", "designer")).toMatchObject({ note: expect.stringContaining("lead") });
    expect(landed.at(-1)).toBe("lead");
    // 3: a closed circle's member asks another circle's communicator directly.
    // 4: inside the circle. 5: the communicator itself. 6, 17: open sections.
    for (const [from, to] of [
      ["cases", "lead"],
      ["maker", "designer"],
      ["desk", "lead"],
      ["maker", "chef"],
      ["desk", "money"],
      ["loose", "hub"],
    ] as const) {
      expect(await send(from, to)).toEqual({ state: "sent" });
      expect(landed.at(-1)).toBe(to);
    }
    // 7: the personal bot reaches anyone directly.
    expect(await send("mybot", "maker")).toEqual({ state: "sent" });
    expect(landed.at(-1)).toBe("maker");
    // 11: no circle refusal or «would refuse» line in either mode.
    expect(logs.mock.calls.filter(([l]) => /circle check would refuse/.test(l))).toHaveLength(0);
    // 10: the communicator archived: Team is open, maker is asked directly.
    store.require("lead").agent.archivedAt = new Date().toISOString();
    expect(await send("cases", "maker")).toEqual({ state: "sent" });
    expect(landed.at(-1)).toBe("maker");
  }
});

test("AGT-507 test 9: the communicator's relay inside its circle is a fresh request", async () => {
  const { rt, store, landed } = await circles();
  await ask(rt, "desk", { agent: "maker", request: "Fix the example." }, direct);
  const inLead = [...store.view("lead")].reverse().find((e) => e.kind === "user") as UserEntry;
  startTurn(store.require("lead").agent.frontDesk, inLead.id);
  expect(store.require("maker").agent.delegates ?? []).not.toContain("lead");
  expect(await ask(rt, "lead", { agent: "maker", request: "Fix the example." })).toEqual({
    state: "sent",
  });
  expect(landed.at(-1)).toBe("maker");
  expect(store.require("lead").exchanges.items.at(-1)).toMatchObject({
    to: "maker",
    depth: 1,
    chain: ["lead", "maker"],
  });
  // Without a routed request behind it, a second hop is sent back as before.
  const inDesigner = await userTurn(store, "designer");
  startTurn(store.require("designer").agent.frontDesk, inDesigner);
  await ask(rt, "money", { agent: "chef", request: "Plan dinner." }, direct);
  const inChef = [...store.view("chef")].reverse().find((e) => e.kind === "user") as UserEntry;
  startTurn(store.require("chef").agent.frontDesk, inChef.id);
  expect(await ask(rt, "chef", { agent: "hub", request: "Plan dinner." })).toMatchObject({
    refused: expect.stringContaining("Sent back"),
  });
});

test("AGT-507 tests 12–15: outsiders see one line per closed circle, no members, cards or threads", async () => {
  const { rt, store } = await circles();
  await userTurn(store, "desk");
  dropTitleCache();
  // 15: in log-only, find from desk does not return maker's worker thread.
  const list = async (slug: string) =>
    (await find(rt, slug, { kinds: ["thread"] })).map((row) => row.handle);
  expect(await list("desk")).not.toContain("src:thread:thr_work");
  expect(await list("designer")).toContain("src:thread:thr_work");
  // 12: a calm pointer naming the communicator, never the member.
  expect(await threadSend(rt, "desk", { source: "src:thread:thr_work" })).toEqual({
    refused:
      "This thread belongs to an agent in «Team»: ask «lead agent» with agents_ask; nothing is lost.",
  });
  // Cards: a member is hidden from outsiders, the communicator is not.
  expect(agentCard(rt, "maker", "desk")).toBeNull();
  expect(agentCard(rt, "maker", "money")).toBeNull();
  expect(agentCard(rt, "lead", "desk")).not.toBeNull();
  expect(agentCard(rt, "maker", "designer")).not.toBeNull();
  expect(agentCard(rt, "chef", "maker")).not.toBeNull();
  // 14: Other agents.
  const roster = (slug: string) => rt.otherAgentsLine(slug, rt.askableAgents(slug)) ?? "";
  const money = roster("money");
  expect(money).toContain("lead agent — Team: ask it for anything in this circle");
  expect(money).toContain("desk agent — Firm: ask it for anything in this circle");
  for (const hidden of ["maker agent", "designer agent", "cases agent"])
    expect(money).not.toContain(hidden);
  expect(money).toContain("chef agent");
  const maker = roster("maker");
  for (const shown of ["lead agent", "designer agent", "desk agent", "chef agent"])
    expect(maker).toContain(shown);
  expect(maker).not.toContain("cases agent");
  expect(maker).not.toContain("Team: ask it");
  // Denis 11.12: a super delegate of a member reaches it directly from any circle.
  Object.assign(store.require("maker").agent, { delegates: ["desk"], superDelegates: ["desk"] });
  expect(agentCard(rt, "maker", "desk")).not.toBeNull();
  expect(await list("desk")).toContain("src:thread:thr_work");
  expect(roster("desk")).toContain("maker agent");
  expect(roster("desk")).not.toContain("designer agent");
  spyOn(rt, "chatSend").mockImplementation(async () => ({}) as never);
  expect(await ask(rt, "desk", { agent: "maker", request: "Fix your setting." }, direct)).toEqual({
    state: "sent",
  });
  expect(store.require("desk").exchanges.items.at(-1)).toMatchObject({ to: "maker" });
  expect(store.require("desk").exchanges.items.at(-1)?.routedFor).toBeUndefined();
  // A plain delegate is still routed.
  store.require("maker").agent.superDelegates = [];
  expect(await ask(rt, "desk", { agent: "maker", request: "Another fix." }, direct)).toMatchObject({
    note: expect.stringContaining("«lead agent»"),
  });
});

test("AGT-507 test 8: a worker's ask and a hand-off are routed the same way", async () => {
  const { rt, store, landed } = await circles();
  const work = {
    ref: "t_bbbbbb",
    title: "Example work",
    state: "running",
    threadId: "thr_deskwork",
    authorised: [],
    brief: "x",
    createdAt: new Date().toISOString(),
  } as unknown as Task;
  store.require("desk").tasks.tasks.push(work);
  const viaWorker = await ask(
    rt,
    "desk",
    { agent: "maker", request: "From work." },
    { worker: work },
  );
  expect(viaWorker).toMatchObject({ state: "sent", note: expect.stringContaining("«lead agent»") });
  expect(landed.at(-1)).toBe("lead");
  Object.assign(work, { state: "done", result: { text: "Done." } });
  const viaHandoff = await ask(
    rt,
    "desk",
    { agent: "designer", request: "A result.", about: work.ref, wake: false },
    { handoff: work },
  );
  expect(viaHandoff).toMatchObject({
    state: "sent",
    note: expect.stringContaining("«lead agent»"),
  });
  expect(landed.at(-1)).toBe("lead");
  expect(store.require("desk").exchanges.items.map((i) => i.routedFor)).toEqual([
    "maker",
    "designer",
  ]);
});
