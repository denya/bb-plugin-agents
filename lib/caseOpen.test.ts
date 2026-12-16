// AGT-572 (D-138): updates that wait in a case without a thread. All data is made up.
import { expect, test } from "bun:test";
import { bindCase, caseRows, waitingBrief } from "./caseBinding.ts";
import { driveCase, saveCaseFact } from "./caseDelivery.ts";
import { type CaseWorld, caseWorld, HANDLE, TITLE } from "./caseFakes.ts";
import { type Fact, keyFor, NO_BINDING } from "./caseJournal.ts";
import { openCase, releaseCase, restoreCase } from "./caseOpen.ts";
import { caseProblem, outstanding, unverifiedLine } from "./caseSteps.ts";
import { sha256 } from "./ids.ts";

const CASE = "case-0001";
const ask = { caseKey: CASE, username: `@${HANDLE}`, title: TITLE };
const need = (step: "extract" | "validate" | "draft", evidence?: string, input = evidence) => ({
  step,
  input: sha256(input ?? step),
  ...(evidence ? { evidence } : {}),
});
/** A record of an earlier version: updates saved with no thread, no candidates, no event. */
async function stuck(events: Record<string, unknown>[] = [{}, {}]) {
  const w = await caseWorld();
  Object.assign(w.rt.settings, { defaultWorkerProvider: "first", defaultWorkerModel: "one" });
  w.add("thr_old");
  for (const e of events) await w.save(["thr_old"], e);
  w.threads.delete("thr_old");
  w.journal((j) => {
    for (const c of Object.values(j.cases)) {
      Object.assign(c, { root: "", env: "", host: "", hold: NO_BINDING });
      delete c.handles;
      delete c.candidates;
      for (const f of c.pending) delete f.event;
    }
    j.roots = {};
  });
  return w;
}
const open = (w: CaseWorld, over: Partial<typeof ask> = {}) =>
  openCase(w.rt, "s", { ...ask, ...over });
const facts = (w: CaseWorld) =>
  w.sends.map((s) => [s.thread, s.text.match(/fact-\d+/)?.[0] ?? null]);
async function run(w: CaseWorld, times = 8) {
  for (let i = 0; i < times; i++) {
    await w.drive();
    w.later();
  }
}

test("a case without a thread gets one, visible and in its section; the updates arrive once, in order", async () => {
  const w = await stuck();
  const out = await open(w);
  expect(out).toMatchObject({ opened: true, ready: true, pending: 2 });
  expect(w.spawns).toHaveLength(1);
  expect(w.spawns[0]).toMatchObject({
    projectId: "project",
    sectionId: "sec",
    visibility: "visible",
    title: TITLE,
    permissionMode: "auto",
    pluginMetadata: { role: "case-root" },
  });
  expect(w.spawns[0]).not.toHaveProperty("parentThreadId");
  // The client's words go by the queue only.
  expect(JSON.stringify(w.spawns[0]!.input)).not.toContain("fact-");
  await run(w);
  expect(facts(w)).toEqual([
    [out.thread, "fact-1"],
    [out.thread, "fact-2"],
  ]);
  expect(w.state()).toMatchObject({
    root: out.thread,
    pending: [],
    opened: { thread: out.thread },
  });
  expect(w.state().done).toHaveLength(2);
  // The next update takes the same thread, by the binding and by the search alike.
  expect((await w.save([out.thread])).state).toBe("saved");
  await run(w, 3);
  expect(facts(w).at(-1)).toEqual([out.thread, "fact-3"]);
  await expect(open(w)).rejects.toThrow("Nothing waits");
});

test("a lost answer is found by its ticket; a failed search or a fresh loss opens no second thread", async () => {
  const w = await stuck();
  w.on.open = "lost";
  await expect(open(w)).rejects.toThrow("not confirmed");
  const found = w.rt.ownThreadMetadata;
  w.rt.ownThreadMetadata = async () => {
    throw new Error("search failed");
  };
  await expect(open(w)).rejects.toThrow("Repeat the command");
  // BB does not list it yet.
  w.rt.ownThreadMetadata = async () => [];
  await expect(open(w)).rejects.toThrow("not confirmed yet");
  w.rt.ownThreadMetadata = found;
  w.on.open = "ok";
  const out = await open(w);
  expect(out.opened).toBe(false);
  expect(w.spawns).toHaveLength(1);
  await run(w);
  expect(facts(w).map(([t]) => t)).toEqual([out.thread, out.thread]);

  // Two minutes later a search that worked and found nothing proves there is none.
  const b = await stuck();
  b.on.open = "lost";
  await expect(open(b)).rejects.toThrow("not confirmed");
  b.threads.clear();
  b.metadata.length = 0;
  b.journal((j) => {
    Object.values(j.cases)[0]!.opened!.at -= 121_000;
  });
  b.on.open = "ok";
  expect((await open(b)).opened).toBe(true);
  expect(b.spawns).toHaveLength(2);

  // A plain refusal leaves nothing behind.
  const r = await stuck();
  r.on.open = "refuse";
  await expect(open(r)).rejects.toThrow("refused");
  expect(r.state().opened).toBeUndefined();
  r.on.open = "ok";
  expect((await open(r)).opened).toBe(true);
});

test("a thread whose environment is not there yet is bound by the sweep, never opened twice", async () => {
  const w = await stuck();
  w.on.open = "no environment";
  const out = await open(w);
  expect(out).toMatchObject({ opened: true, ready: false });
  expect(await open(w)).toMatchObject({ thread: out.thread, opened: false, ready: false });
  expect(w.spawns).toHaveLength(1);
  w.threads.get(out.thread)!.environmentId = "env";
  await run(w);
  expect(facts(w).map(([t]) => t)).toEqual([out.thread, out.thread]);
});

test("one client and one procedure: a free thread is bound, another case's thread does not count, several are a choice", async () => {
  const free = await stuck();
  free.add("thr_free");
  expect(await open(free)).toMatchObject({ thread: "thr_free", opened: false });
  expect(free.spawns).toHaveLength(0);
  // The case has its thread now: the same answer again.
  expect(await open(free)).toMatchObject({ thread: "thr_free", opened: false });

  const other = await stuck();
  other.add("thr_other");
  other.journal((j) => {
    j.roots[keyFor("project", "thr_other")] = "another case";
  });
  expect((await open(other)).opened).toBe(true);

  const two = await stuck();
  two.add("thr_one");
  two.add("thr_two");
  await expect(open(two)).rejects.toThrow(/thr_one, thr_two.*case-bind/);
  expect(two.spawns).toHaveLength(0);

  // On request a closed case gets a new thread; the old one stays as it is.
  const gone = await stuck();
  const first = await open(gone);
  gone.threads.get(first.thread)!.archivedAt = 1;
  const next = await open(gone);
  expect(next.opened).toBe(true);
  expect(next.thread).not.toBe(first.thread);
});

test("only the case's own agent opens, for its client; the opened thread is no other case's", async () => {
  const w = await stuck();
  await expect(openCase(w.rt, "w", ask)).rejects.toThrow("no such case");
  await expect(open(w, { username: "" })).rejects.toThrow("--username");
  await expect(open(w, { title: "Case without a name" })).rejects.toThrow("@username");
  const id = w.add("thr_foreign", { originPluginId: "agents" }).id;
  const bind = (caseKey: string, thread: string) =>
    bindCase(w.rt, "s", { caseKey, thread, username: HANDLE });
  await expect(bind(CASE, id)).rejects.toThrow("no current work");
  const { thread } = await open(w);
  // Another case of the client may not take it, even while nobody holds it.
  w.journal((j) => {
    j.roots = {};
  });
  const out = await w.save([thread], { caseKey: "case-0002" });
  expect(out).toMatchObject({ state: "none", reasons: [{ thread }] });
  expect(out.reasons![0]!.reason).toContain("no current work");

  const probe = await stuck();
  probe.routine.threadSendTargets = ["thr_x"];
  probe.journal((j) => {
    Object.values(j.cases)[0]!.pending[0]!.probe = true;
  });
  await expect(open(probe)).rejects.toThrow("approved destinations");
  expect(probe.spawns).toHaveLength(0);
});

test("an open or doubtful send refuses both commands", async () => {
  const w = await caseWorld();
  w.add("thr_root");
  w.on.send = "silent";
  await w.save(["thr_root"]);
  await w.drive();
  const release = () => releaseCase(w.rt, "s", { caseKey: CASE, reason: "handled" });
  await expect(open(w)).rejects.toThrow("being delivered");
  await expect(release()).rejects.toThrow("being delivered");
  w.later();
  await w.drive();
  await expect(open(w)).rejects.toThrow("Unconfirmed");
  await expect(release()).rejects.toThrow("Unconfirmed");
});

test("one event told twice in other words waits once and keeps its first words and place", async () => {
  const w = await caseWorld();
  w.add("thr_root");
  const event = { event: "10|77" };
  await w.save(["thr_root"], {
    ...event,
    text: "[Case update] first words",
    steps: [need("extract")],
  });
  await w.save(["thr_root"]);
  w.run.routine!.run = "run2";
  const again = await w.save(["thr_root"], {
    ...event,
    text: "[Case update] other words",
    // The kind without saved text is replaced; a new kind is added.
    steps: [need("extract", "page text"), need("validate", "page text")],
  });
  expect(again.state).toBe("saved");
  const [first, second] = w.state().pending;
  expect(w.state().pending).toHaveLength(2);
  expect(first!.text).toContain("first words");
  expect(second!.text).toContain("fact-");
  const steps = w.journal((j) =>
    first!.steps!.map((id) => [j.steps![id]!.step, !!j.steps![id]!.evidence]),
  );
  expect(steps).toEqual([
    ["extract", true],
    ["validate", true],
  ]);
  expect(w.journal((j) => Object.keys(j.steps!))).toHaveLength(2);
  // A third run brings the same kinds again: nothing is registered.
  w.run.routine!.run = "run3";
  await w.save(["thr_root"], { ...event, steps: [need("validate", "yet another text")] });
  expect(w.journal((j) => Object.keys(j.steps!))).toHaveLength(2);
  // A repeat waits for what the waiting update holds.
  expect(
    w.journal((j) => Object.values(j.runs!).map((r) => r[keyFor("archive", "10|77", "1")])),
  ).toEqual([first!.steps!.slice(0, 1), first!.steps, first!.steps]);
  // An edit of the message is another update.
  await w.save(["thr_root"], { ...event, version: "2" });
  expect(w.state().pending).toHaveLength(3);
});

test("a delivered event told again is confirmed, registers nothing and keeps no run waiting", async () => {
  for (const legacy of [false, true]) {
    const w = await caseWorld();
    w.add("thr_root");
    const steps = [need("draft")];
    await w.save(["thr_root"], { event: "10|5", steps: legacy ? steps : [] });
    w.journal((j) => {
      const c = Object.values(j.cases)[0]!;
      const f = c.pending.shift()!;
      // An earlier version made the id of the steps too, and kept nothing else.
      c.done.push(
        legacy ? keyFor(Object.keys(j.cases)[0]!, "archive", "10|5", "1", ...f.steps!) : f.id,
      );
      for (const s of Object.values(j.steps ?? {}))
        s.receipt = { kind: "saved", executor: "x", input: s.input, hash: "h" };
    });
    const count = () => w.journal((j) => Object.keys(j.steps ?? {}).length);
    const before = count();
    w.run.routine!.run = "run2";
    const out = await w.save(["thr_root"], {
      event: "10|5",
      text: "[Case update] said differently",
      steps: legacy ? steps : [need("validate", "new text")],
    });
    expect(out.state).toBe("confirmed");
    expect(count()).toBe(before);
    expect(w.state().pending).toHaveLength(0);
    expect(caseProblem(w.rt, "s", w.run)).toBeNull();
    expect(outstanding(w.rt, "s", w.run)).toEqual([]);
  }
});

test("an old pair of one event becomes one when the case is opened; its steps and runs follow", async () => {
  const w = await stuck([
    { event: "10|1", steps: [need("draft", undefined, "a")] },
    { event: "10|3" },
  ]);
  // The second record of the event: another id, other words, another draft.
  w.journal((j) => {
    const c = Object.values(j.cases)[0]!;
    const f = c.pending[0]!;
    const id = f.steps![0]!;
    j.steps!.twin = { ...structuredClone(j.steps![id]!), input: sha256("b") };
    c.pending.push({
      ...structuredClone(f),
      id: "twin",
      text: "[Case update] twin",
      steps: ["twin"],
    });
    j.runs!.other = { e: ["twin"] };
    j.deliveries!.other = [{ key: Object.keys(j.cases)[0]!, id: "twin" }];
  });
  expect((await open(w)).pending).toBe(2);
  const [first] = w.state().pending as [Fact];
  expect(first.text).toContain("fact-1");
  expect(
    w.journal((j) => [j.runs!.other!.e, j.deliveries!.other![0]!.id, !!j.steps!.twin]),
  ).toEqual([first.steps, first.id, false]);
  await run(w);
  expect(facts(w).map(([, f]) => f)).toEqual(["fact-1", "fact-2"]);
});

test("released updates leave with a reason, are not delivered, are told once and answer «held»", async () => {
  for (const kind of ["no thread", "a thread"] as const) {
    const event = { event: "10|9", steps: [need("validate", "text")] };
    const w = kind === "no thread" ? await stuck([event]) : await caseWorld();
    if (kind === "a thread") {
      w.add("thr_root");
      await w.save(["thr_root"], event);
    }
    const out = await releaseCase(w.rt, "s", { caseKey: CASE, reason: "no-case" });
    expect(out.released).toHaveLength(1);
    expect(w.state()).toMatchObject({ pending: [], done: [], released: [{ reason: "no-case" }] });
    const told = w.store.view("s").filter((e) => e.kind === "notice" && e.details);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ level: "info", details: expect.stringContaining("fact-1") });
    expect(caseProblem(w.rt, "s", w.run)).toBeNull();
    expect(outstanding(w.rt, "s", w.run)).toEqual([]);
    expect(unverifiedLine(w.rt, "s", w.run)).toBeNull();

    const steps = () => w.journal((j) => Object.keys(j.steps!).length);
    const before = steps();
    w.run.routine!.run = "run2";
    const ids = kind === "a thread" ? ["thr_root"] : [];
    const again = { event: "10|9", text: "[Case update] again", steps: [need("extract", "more")] };
    expect((await w.save(ids, again)).state).toBe("held");
    expect([steps(), w.state().pending.length]).toEqual([before, 0]);
    expect(caseProblem(w.rt, "s", w.run)).toBeNull();
    // A new event and a new version go as usual.
    const next = await w.save(ids, { event: "10|9", version: "2" });
    expect(next.state).toBe(kind === "a thread" ? "saved" : "none");
  }
});

test("a step that has begun refuses the release; one update is named by its id", async () => {
  const w = await stuck([{ steps: [need("draft")] }, {}]);
  w.journal((j) => {
    Object.values(j.steps!)[0]!.expected = "a write in doubt";
  });
  const release = (updates?: string[]) =>
    releaseCase(w.rt, "s", { caseKey: CASE, reason: "duplicate", updates });
  await expect(release()).rejects.toThrow("has begun");
  expect(w.state().pending).toHaveLength(2);
  const [, second] = w.state().pending;
  await expect(release(["nothing-like-it"])).rejects.toThrow("No such update");
  await release([second!.id.slice(0, 12)]);
  expect(w.state().pending).toHaveLength(1);
  await expect(releaseCase(w.rt, "w", { caseKey: CASE, reason: "handled" })).rejects.toThrow(
    "no such case",
  );
});

test("released updates come back whole: into the same case, or into the one the lead became", async () => {
  const same = await stuck([{ steps: [need("validate", "text")] }, {}]);
  await releaseCase(same.rt, "s", { caseKey: CASE, reason: "no-case" });
  expect(await restoreCase(same.rt, "s", { caseKey: CASE })).toMatchObject({ restored: 2 });
  expect(same.state().released).toBeUndefined();
  expect(same.journal((j) => Object.values(j.steps!).some((s) => s.dropped))).toBe(false);
  expect((await open(same)).pending).toBe(2);

  const w = await stuck([{ event: "10|1", steps: [need("draft")] }, { event: "10|2" }]);
  await releaseCase(w.rt, "s", { caseKey: CASE, reason: "no-case" });
  const to = { caseKey: CASE, to: "case-0009" };
  expect(await restoreCase(w.rt, "s", to)).toMatchObject({ restored: 2 });
  await expect(restoreCase(w.rt, "s", to)).rejects.toThrow("no released");
  const opened = await openCase(w.rt, "s", { ...ask, caseKey: "case-0009" });
  const key = opened.key;
  for (let i = 0; i < 6; i++) {
    await driveCase(w.rt, key);
    w.later();
  }
  expect(facts(w)[0]).toEqual([opened.thread, "fact-1"]);
  // The old key still knows the event; the new one knows it as its own.
  expect((await w.save([], { event: "10|1" })).state).toBe("held");
  const known = await w.save([opened.thread], { event: "10|2", caseKey: "case-0009" });
  expect(["saved", "confirmed"]).toContain(known.state);
  expect(w.journal((j) => j.cases[key]!.pending.length + j.cases[key]!.done.length)).toBe(2);
});

test("a run's brief lists what waits for a thread, and only then; the list shows one event in two cases", async () => {
  const w = await stuck();
  const [list, rules] = waitingBrief(w.rt, "s");
  expect(list).toContain("- case-0001: 2 waiting.");
  expect(rules).toContain("case-open");
  expect(rules).toContain("case-release");
  expect(waitingBrief(w.rt, "w")).toEqual([]);
  w.add("thr_two", { title: "Case @second_client" });
  await saveCaseFact(w.rt, "s", w.run, {
    ...w.fact(["thr_two"]),
    caseKey: "case-0002",
    handles: ["second_client"],
    event: "10|500",
  });
  w.journal((j) => {
    const [a, b] = Object.values(j.cases);
    a!.pending[0]!.event = "10|500";
    a!.pending[0]!.version = b!.pending[0]!.version;
  });
  const rows = caseRows(w.rt, "s");
  expect(rows[0]!.updates[0]!.alsoIn).toEqual([rows[1]!.key]);
  expect(rows[0]!.updates[1]!.alsoIn).toEqual([]);
  await releaseCase(w.rt, "s", { caseKey: CASE, reason: "no-case" });
  expect(waitingBrief(w.rt, "s")).toEqual([]);
});
