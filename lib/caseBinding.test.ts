import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { bindCase, caseRows, namesClient } from "./caseBinding.ts";
import { saveCaseFact, sweepCases } from "./caseDelivery.ts";
import { caseWorld, HANDLE, TITLE } from "./caseFakes.ts";
import {
  AMBIGUOUS,
  type CaseState,
  caseFile,
  joinCase,
  keyFor,
  NO_BINDING,
  RESUME_TEXT,
} from "./caseJournal.ts";
import { caseProblem, outstanding } from "./caseSteps.ts";

const old = (thread: string | null) => ({
  candidates: undefined,
  handles: undefined,
  project: "project",
  thread,
});

test("a title names the client only by the whole @username", () => {
  expect(namesClient("Case @Ivan_Testov · x", [HANDLE])).toBe(true);
  expect(namesClient("Case (@ivan_testov)", [`@${HANDLE}`])).toBe(true);
  expect(namesClient("Case @ivan_testov2 @ivan_testov_x", [HANDLE])).toBe(false);
  expect(namesClient("Case ivan_testov", [HANDLE])).toBe(false);
});

test("[S1] red a current work wins over an ordinary root in either candidate order", async () => {
  const w = await caseWorld();
  const task = w.work("thr_work");
  expect((await w.save(["thr_work"])).state).toBe("saved");
  expect(w.state()).toMatchObject({ root: "thr_work", work: { slug: "w", ref: task.ref } });
  w.add("thr_root");
  expect((await w.save(["thr_root", "thr_work"])).state).toBe("saved");
  expect(w.state().root).toBe("thr_work");
  expect((await w.save([])).state).toBe("saved");
  expect(w.state().pending).toHaveLength(3);

  const b = await caseWorld();
  const other = b.work("thr_work");
  b.add("thr_root");
  await b.save(["thr_work", "thr_root"]);
  expect(b.state()).toMatchObject({ root: "thr_work", work: { slug: "w", ref: other.ref } });
});

test("two roots, or two works with no root, are saved for a choice, and the command makes it", async () => {
  for (const kind of ["add", "work"] as const) {
    const w = await caseWorld();
    w[kind]("thr_one");
    w[kind]("thr_two");
    expect((await w.save(["thr_one", "thr_two"])).state).toBe("review");
    expect(w.state()).toMatchObject({ hold: AMBIGUOUS, root: "" });
    expect(caseProblem(w.rt, "s", w.run)).toBeNull();
    expect(caseRows(w.rt, "s")[0]?.reason).toContain("Several");
    await expect(bindCase(w.rt, "w", { caseKey: "case-0001", thread: "thr_one" })).rejects.toThrow(
      "no such case",
    );
    await bindCase(w.rt, "s", { caseKey: "case-0001", thread: "thr_two" });
    expect(w.state()).toMatchObject({ root: "thr_two" });
    expect(w.state().hold).toBeUndefined();
    await w.drive();
    expect(w.sends.map((s) => s.thread)).toEqual(["thr_two"]);
  }
});

test("every unfit thread is refused with its reason, takes no path, and the run records the event itself", async () => {
  const w = await caseWorld();
  const reasonOf = async (id: string) => {
    const out = await w.save([id]);
    expect(out).toMatchObject({ state: "none", action: "none" });
    return out.reasons?.[0]?.reason;
  };
  w.add("thr_desk");
  w.rt.roles.set("thr_desk", { slug: "w", role: "front-desk", ref: null });
  expect(await reasonOf("thr_desk")).toContain("own chat");
  w.threads.get("thr_run")!.sectionId = "sec";
  expect(await reasonOf("thr_run")).toContain("routine run");
  w.add("thr_reserve", { originPluginId: "agents" });
  expect(await reasonOf("thr_reserve")).toContain("no current work");
  w.work("thr_now", {
    matter: { prev: ["thr_prev"] } as never,
    attempts: [{ threadId: "thr_try" }] as never,
  });
  w.add("thr_prev");
  w.add("thr_try");
  expect(await reasonOf("thr_prev")).toContain("earlier thread");
  expect(await reasonOf("thr_try")).toContain("earlier thread");
  w.work("thr_stopped", { state: "stopped" });
  expect(await reasonOf("thr_stopped")).toContain("stopped or closed");
  w.add("thr_away", { sectionId: "other" });
  expect(await reasonOf("thr_away")).toContain("section");
  w.add("thr_child", { parentThreadId: "thr_x" });
  expect(await reasonOf("thr_child")).toContain("subthread");
  w.add("thr_hidden", { visibility: "hidden" });
  expect(await reasonOf("thr_hidden")).toContain("hidden");
  w.add("thr_name", { title: "Ivan Testov" });
  expect(await reasonOf("thr_name")).toContain("@username");
  expect(await reasonOf("thr_absent")).toContain("deleted");
  w.store.require("w").agent.archivedAt = new Date().toISOString();
  expect(await reasonOf("thr_now")).toContain("stopped or closed");

  expect(w.journal((j) => [j.cases, j.paths ?? {}, j.steps ?? {}])).toEqual([{}, {}, {}]);
  const f = w.fact([]);
  const { saveCaseFact } = await import("./caseDelivery.ts");
  expect((await saveCaseFact(w.rt, "s", w.run, f)).state).toBe("none");
  const { candidates: _c, handles: _h, ...local } = f;
  const out = await saveCaseFact(w.rt, "s", w.run, {
    ...local,
    project: "unresolved",
    thread: null,
    local: true,
    skip: "not-applicable",
  });
  expect(out.state).toBe("local");
});

test("a thread outside the agent's circle, or one another case holds, is refused", async () => {
  const w = await caseWorld();
  w.add("thr_root");
  w.work("thr_work");
  w.store.require("w").agent.sectionId = "closed";
  w.store.sections.sections.push({ id: "closed", name: "Closed", communicator: "w" } as never);
  expect((await w.save(["thr_work"])).reasons?.[0]?.reason).toContain("circle");
  await w.save(["thr_root"]);
  expect(w.state().root).toBe("thr_root");
  // One thread belongs to one case.
  expect(await w.save(["thr_root"], { caseKey: "case-0002" })).toMatchObject({
    state: "none",
    reasons: [{ thread: "thr_root", reason: "it belongs to another case" }],
  });
});

test("the old form still works, and an old record without usernames goes by the title", async () => {
  const w = await caseWorld();
  w.add("thr_root");
  expect((await w.save([], old("thr_root"))).state).toBe("saved");
  w.journal((j) => delete Object.values(j.cases)[0]!.caseKey);
  w.threads.get("thr_root")!.title = "Renamed";
  await w.drive();
  expect(w.state().stop?.code).toBe("title");
  expect(w.sends).toHaveLength(0);
  // The new form finds the old record by its project and key, and knows the client.
  w.threads.get("thr_root")!.title = `New name @${HANDLE}`;
  expect((await w.save(["thr_root"])).state).toBe("saved");
  expect(w.journal((j) => Object.keys(j.cases))).toEqual([keyFor("project", "case-0001")]);
  await expect(w.save([], old("thr_run"))).rejects.toThrow("not in scope");
  await expect(w.save(["thr_root"], { thread: "thr_root" })).rejects.toThrow();
});

test("renamed with the @username: goes on; without it, moved away, hidden: stops, and clears itself", async () => {
  for (const [patch, code] of [
    [{ title: "Ivan Testov" }, "username"],
    [{ sectionId: "other" }, "section"],
    [{ visibility: "hidden" }, "hidden"],
    [{ projectId: "project2" }, "project"],
  ] as const) {
    const w = await caseWorld();
    const t = w.add("thr_root");
    const was = { ...t };
    await w.save(["thr_root"]);
    t.title = `Other words @${HANDLE}`;
    Object.assign(t, patch);
    await w.drive();
    expect(w.state().stop?.code).toBe(code);
    expect(w.sends).toHaveLength(0);
    expect(t).toMatchObject(patch);
    Object.assign(t, was, { title: `Other words @${HANDLE}` });
    // Looked at again only after five minutes.
    await w.drive();
    expect(w.sends).toHaveLength(0);
    w.later();
    await w.drive();
    expect(w.state().hold).toBeUndefined();
    expect(w.sends).toHaveLength(1);
  }
});

test("a section the routine's brief names is followed; a new environment and mode are taken over", async () => {
  const w = await caseWorld();
  const t = w.add("thr_root");
  await w.save(["thr_root"]);
  Object.assign(t, { sectionId: "sec2", environmentId: "env2", mode: "full" });
  w.envs.env2!.status = "provisioning";
  await w.drive();
  expect(w.sends).toHaveLength(0);
  expect(w.state().wait).toContain("not ready");
  w.envs.env2!.status = "ready";
  w.later();
  await w.drive();
  expect(w.state()).toMatchObject({ section: "sec2", env: "env2", mode: "full" });
  expect(w.sends).toHaveLength(1);
});

test("an archived root: one notice, the run neither fails nor waits; back again, delivered once", async () => {
  const w = await caseWorld();
  const t = w.add("thr_root");
  await w.save(["thr_root"]);
  t.archivedAt = 1;
  for (let i = 0; i < 3; i++) {
    await w.drive();
    w.later();
  }
  expect(w.notices().filter((n) => n.includes("archived"))).toHaveLength(1);
  expect(caseProblem(w.rt, "s", w.run)).toBeNull();
  expect(outstanding(w.rt, "s", w.run)).toEqual([]);
  expect(t.archivedAt).toBe(1);
  t.archivedAt = null;
  for (let i = 0; i < 3; i++) {
    w.later();
    await w.drive();
  }
  expect(w.sends).toHaveLength(1);
  expect(w.state()).toMatchObject({ pending: [], done: [expect.any(String)] });
  // Archived once more: that is news again.
  await w.save(["thr_root"]);
  t.archivedAt = 2;
  await w.drive();
  expect(w.notices().filter((n) => n.includes("archived"))).toHaveLength(2);
});

test("a successor in another project binds itself; each waiting fact goes once, in order, in its own words", async () => {
  const w = await caseWorld();
  const t = w.add("thr_root");
  await w.save(["thr_root"]);
  await w.drive();
  await w.drive();
  expect(w.state().done).toHaveLength(1);
  await w.save(["thr_root"]);
  await w.save(["thr_root"]);
  const key = w.key();
  w.journal((j) => {
    const f = j.cases[key]!.pending[0]!;
    f.original = f.text;
    f.text = RESUME_TEXT;
    // Keeps the resume request alive: one of its checks is still owed.
    j.steps ??= {};
    j.steps.step1 = { step: "extract", evidence: "e", input: "i", route: "thread" } as never;
    f.steps = ["step1"];
  });
  t.deletedAt = 5;
  await w.drive();
  expect(w.state().stop?.code).toBe("deleted");
  w.add("thr_next", { projectId: "project2", environmentId: "env2" });
  expect((await w.save(["thr_next"])).state).toBe("saved");
  expect(w.state()).toMatchObject({ root: "thr_next", project: "project2", env: "env2" });
  expect(w.key()).toBe(key);
  expect(w.journal((j) => j.roots)).toEqual({ [keyFor("project2", "thr_next")]: key });
  w.journal((j) => {
    j.steps!.step1!.receipt = { kind: "extracted", executor: "x", input: "i", hash: "h" };
  });
  for (let i = 0; i < 8; i++) {
    await w.drive();
    w.later();
  }
  const sent = w.sends.slice(1);
  expect(sent.map((s) => [s.thread, s.text.match(/fact-\d/)?.[0]])).toEqual([
    ["thr_next", "fact-2"],
    ["thr_next", "fact-3"],
    ["thr_next", "fact-4"],
  ]);
  expect(sent.every((s) => !s.text.includes("Resume only"))).toBe(true);
  expect(w.state().done).toHaveLength(4);
});

test("an open or doubtful send is never rebound, by the sweep or by the command", async () => {
  const w = await caseWorld();
  w.add("thr_root");
  w.add("thr_next");
  w.on.send = "silent";
  await w.save(["thr_root"]);
  await w.drive();
  expect(w.state().flight).toBeDefined();
  const bind = () => bindCase(w.rt, "s", { caseKey: "case-0001", thread: "thr_next" });
  await expect(bind()).rejects.toThrow("being delivered");
  w.later();
  await w.drive();
  expect(w.state().hold).toContain("Unconfirmed outcome");
  w.threads.get("thr_root")!.archivedAt = 1;
  await w.save(["thr_next"]);
  w.later();
  await w.drive();
  expect(w.state().root).toBe("thr_root");
  await expect(bind()).rejects.toThrow("Unconfirmed");
  expect(w.sends).toHaveLength(1);
});

/** Old-form handovers: the thread each names, and what is true of it. */
const NAMED: Record<string, (w: Awaited<ReturnType<typeof caseWorld>>) => string> = {
  "a thread of another client": (w) => w.add("thr_else", { title: "Case @other_client" }).id,
  "a thread with no settings": (w) => w.add("thr_bare", { environmentId: "" }).id,
  "the same thread": () => "thr_root",
  "the same thread in another mode": (w) => {
    w.threads.get("thr_root")!.mode = "full";
    return "thr_root";
  },
  "another fitting thread": (w) => w.add("thr_next").id,
  "a fitting thread in another project": (w) => w.add("thr_away", { projectId: "project2" }).id,
};

test("an unconfirmed send stays held whatever thread the old form names, and goes out once", async () => {
  const sent: Record<string, unknown> = {};
  const checks: (() => void)[] = [];
  for (const [name, thread] of Object.entries(NAMED)) {
    const w = await caseWorld();
    w.add("thr_root");
    w.on.send = "silent";
    await w.save([], old("thr_root"));
    await w.drive();
    w.later();
    await w.drive();
    const before = w.state();
    const roots = w.journal((j) => j.roots);
    expect(before.hold).toContain("Unconfirmed outcome");
    expect(w.sends).toHaveLength(1);

    w.on.send = "answer";
    const id = thread(w);
    const { projectId: project } = w.threads.get(id)!;
    expect(await w.save([], { ...old(id), project }), name).toEqual({ state: "review" });
    const after = w.state();
    // The run that handed it over hears of the hold, as with the new form.
    expect(caseProblem(w.rt, "s", w.run), name).not.toBeNull();
    for (let i = 0; i < 4; i++) {
      w.later();
      await w.drive();
    }
    sent[name] = w.sends.map((s) => s.text.match(/fact-\d/)?.[0]).join();
    checks.push(() => {
      // Held as it was; the new update waits behind the one in doubt.
      const pending = [...before.pending, expect.objectContaining({ event: "10|2" })];
      expect(after, name).toEqual({ ...before, pending });
      expect(w.state(), name).toEqual({ ...before, checked: 0, pending });
      expect(w.journal((j) => j.roots)).toEqual(roots);
      expect(w.notices().filter((n) => n.includes("Unconfirmed outcome"))).toHaveLength(1);
    });
  }
  expect(sent).toEqual(Object.fromEntries(Object.keys(NAMED).map((name) => [name, "fact-1"])));
  for (const check of checks) check();
});

test("any other hold still gives way to the old form as before", async () => {
  for (const hold of [
    AMBIGUOUS,
    NO_BINDING,
    "Case destination is outside this routine's approved scope.",
    "Account changed. Confirm the case binding.",
    "No fitting thread: the thread is archived.",
  ]) {
    const w = await caseWorld();
    w.add("thr_root");
    w.add("thr_next");
    await w.save([], old("thr_root"));
    w.journal((j) => {
      const c = Object.values(j.cases)[0]!;
      c.hold = hold;
      if (hold.startsWith("No fitting")) c.stop = { code: "archived", n: 1 };
    });
    await w.save([], old("thr_root"));
    expect(w.state().hold).toBe(hold);
    await w.save([], old("thr_next"));
    expect(w.state().hold).toBe(AMBIGUOUS);
    for (let i = 0; i < 8; i++) {
      w.later();
      await w.drive();
    }
    expect(w.state()).toMatchObject({ root: "thr_root", pending: [] });
    expect(w.sends.map((s) => s.thread)).toEqual(["thr_root", "thr_root", "thr_root"]);
  }
});

test("the command binds an archived old case only to a thread of the same client", async () => {
  const w = await caseWorld();
  const t = w.add("thr_root");
  await w.save([], old("thr_root"));
  w.journal((j) => delete Object.values(j.cases)[0]!.caseKey);
  t.archivedAt = 1;
  w.add("thr_next", { projectId: "project2" });
  w.add("thr_else", { title: "Case @other_client" });
  const short = w.key().slice(0, 12);
  const bind = (thread: string, username?: string) =>
    bindCase(w.rt, "s", { caseKey: short, thread, username });
  await expect(bind("thr_next")).rejects.toThrow("--username");
  await expect(bind("thr_else", "other_client")).rejects.toThrow("another client");
  await expect(bind("thr_else", HANDLE)).rejects.toThrow("@username");
  expect(await bind("thr_next", `@${HANDLE}`)).toMatchObject({ pending: 1 });
  await w.drive();
  await w.drive();
  expect(w.sends.map((s) => s.thread)).toEqual(["thr_next"]);
  expect(w.state().done).toHaveLength(1);
});

test("an archived reserve is forgotten and a new one may be made", async () => {
  const w = await caseWorld();
  w.add("thr_root");
  w.on.blocked = "first";
  await w.save(["thr_root"]);
  await w.drive();
  await w.drive();
  const first = w.state().active!.thread;
  expect(w.state().done).toHaveLength(1);
  w.threads.get(first)!.archivedAt = 1;
  await w.save(["thr_root"]);
  await w.drive();
  await w.drive();
  expect(w.state().active!.thread).not.toBe(first);
  expect(w.state().done).toHaveLength(2);
  expect(TITLE).toContain(HANDLE);
});

test("two records of a case that changed project become one: oldest first, nothing sent twice", async () => {
  const w = await caseWorld();
  // The old handover form: one record per project, the second holds the new thread.
  w.add("thr_root");
  const first = w.fact([], old("thr_root"));
  await saveCaseFact(w.rt, "s", w.run, first);
  await w.drive();
  await w.drive();
  await w.save([], old("thr_root"));
  w.threads.get("thr_root")!.archivedAt = 1;
  const before = w.journal((j) => {
    const [[k, c]] = Object.entries(j.cases) as [[string, CaseState]];
    const key = keyFor("project2", "case-0001");
    j.cases[key] = {
      ...structuredClone(c),
      project: "project2",
      root: "thr_next",
      // The waiting event was saved again after the move, under this record's own id.
      pending: [
        { ...c.pending[0]!, id: "twin", text: "the same event, another run" },
        { ...c.pending[0]!, id: "later", text: "later fact", event: "10|900" },
      ],
      done: [],
    };
    j.roots[keyFor("project2", "thr_next")] = key;
    j.deliveries!.other = [{ key, id: "twin" }];
    c.pending[0]!.original = c.pending[0]!.text;
    c.pending[0]!.text = RESUME_TEXT;
    c.lease = { token: "t", until: Date.now() + 60000 };
    return { k, key, text: c.pending[0]!.original };
  });
  w.add("thr_next", { projectId: "project2" });
  const join = (slug = "s") => w.journal((j) => joinCase(j, "case-0001", slug));
  const count = () => w.journal((j) => Object.keys(j.cases).length);
  join();
  expect(count()).toBe(2);
  w.journal((j) => delete j.cases[before.k]!.lease);
  join("w");
  expect(count()).toBe(2);
  await bindCase(w.rt, "s", { caseKey: "case-0001", thread: "thr_next", username: HANDLE });
  expect(count()).toBe(1);
  expect(w.key()).toBe(before.key);
  expect(w.state().pending.map((f) => f.text)).toEqual([before.text, "later fact"]);
  expect(w.journal((j) => j.deliveries!.other![0])).toEqual({
    key: before.key,
    id: w.state().pending[0]!.id,
  });
  expect(w.journal((j) => Object.values(j.roots))).toEqual([before.key]);
  // The event the old thread already took is known by its old id.
  const again = { ...first, project: undefined, thread: undefined };
  const out = await saveCaseFact(w.rt, "s", w.run, {
    ...again,
    candidates: ["thr_next"],
    handles: [HANDLE],
  });
  expect(out.state).toBe("confirmed");
  expect(w.state().pending).toHaveLength(2);
  for (let i = 0; i < 4; i++) await w.drive();
  expect(w.sends.map((s) => s.thread)).toEqual(["thr_root", "thr_next", "thr_next"]);
  expect(w.sends[1]!.text).toContain(before.text);
  expect(w.sends[2]!.text).toContain("later fact");
});

test("a case with an empty queue stays its agent's, and the next update goes to its thread", async () => {
  // "before": a record of an earlier version, still waiting; "after": already emptied by it.
  for (const when of ["before", "after"] as const) {
    const w = await caseWorld();
    const forget = () => w.journal((j) => delete Object.values(j.cases)[0]!.from);
    const stored = () => new Database(caseFile(w.root)).query("SELECT body FROM journal").get();
    w.add("thr_root");
    await w.save([], old("thr_root"));
    if (when === "before") forget();
    await w.drive();
    await w.drive();
    if (when === "after") forget();
    expect(JSON.stringify(stored()).includes("from")).toBe(when === "before");
    expect(caseRows(w.rt, "s")).toMatchObject([{ thread: "thr_root", pending: 0, done: 1 }]);
    expect(caseRows(w.rt, "w")).toEqual([]);

    // Bound by the command while nothing waits.
    w.threads.get("thr_root")!.archivedAt = 1;
    w.add("thr_next");
    const a = { caseKey: "case-0001", thread: "thr_next", username: HANDLE };
    await expect(bindCase(w.rt, "w", a)).rejects.toThrow("no such case");
    expect(await bindCase(w.rt, "s", a)).toMatchObject({ pending: 0 });
    expect(caseRows(w.rt, "s")).toMatchObject([{ thread: "thr_next", pending: 0 }]);

    // The next update names no thread at all: the binding alone carries it, once.
    expect((await w.save([])).state).toBe("saved");
    for (let i = 0; i < 3; i++) await w.drive();
    expect(w.sends.map((s) => s.thread)).toEqual(["thr_root", "thr_next"]);
    expect(w.sends[1]!.text).toContain("fact-2");
    expect(caseRows(w.rt, "s")).toMatchObject([{ thread: "thr_next", pending: 0, done: 2 }]);
  }
});

test("an emptied old case whose section two agents name is nobody's until its next update", async () => {
  const w = await caseWorld();
  w.add("thr_root");
  await w.save(["thr_root"]);
  await w.drive();
  await w.drive();
  w.journal((j) => delete Object.values(j.cases)[0]!.from);
  w.store.require("w").routines.routines.push({ ...w.routine, id: "other" });
  expect([...caseRows(w.rt, "s"), ...caseRows(w.rt, "w")]).toEqual([]);
  await w.save(["thr_root"]);
  expect(caseRows(w.rt, "s")).toMatchObject([{ thread: "thr_root", pending: 1 }]);
  expect(caseRows(w.rt, "w")).toEqual([]);
});

test("[S1] keep a manual case with no work skips section reads at dispatch", async () => {
  const w = await caseWorld();
  w.add("thr_old");
  await w.save(["thr_old"]);
  let bad = false;
  const list = w.rt.sdk.threadSections.list;
  w.rt.sdk.threadSections.list = async () => {
    if (bad) throw Object.assign(new Error("unavailable"), { status: 503 });
    return list();
  };
  const send = w.rt.sdk.threads.send;
  w.rt.sdk.threads.send = async (a) => {
    bad = true;
    try {
      return await send(a);
    } finally {
      bad = false;
    }
  };
  await sweepCases(w.rt);
  for (let i = 0; i < 4; i++) {
    w.later();
    await sweepCases(w.rt);
  }
  expect({ hold: w.state().hold, sends: w.sends.length, done: w.state().done.length }).toEqual({
    hold: undefined,
    sends: 1,
    done: 1,
  });
});

test("[S1] keep a bound manual root ignores an unreadable ordinary candidate on delivery", async () => {
  const w = await caseWorld();
  w.add("thr_old");
  await w.save(["thr_old"]);
  w.add("thr_other", { environmentId: "env2" });
  await w.save(["thr_old", "thr_other"]);
  const get = w.rt.sdk.environments.get;
  w.rt.sdk.environments.get = async (a) => {
    if (a.environmentId === "env2") throw Object.assign(new Error("missing"), { status: 404 });
    return get(a);
  };
  for (let i = 0; i < 6; i++) {
    w.later();
    await sweepCases(w.rt);
  }
  expect(w.sends.map((s) => s.thread)).toEqual(["thr_old", "thr_old"]);
});

test("[S1] keep a handover to a bound manual root ignores another ordinary candidate read error", async () => {
  const w = await caseWorld();
  w.add("thr_old");
  await w.save(["thr_old"]);
  w.add("thr_other");
  const get = w.rt.sdk.threads.get;
  w.rt.sdk.threads.get = async (a) => {
    if (a.threadId === "thr_other") throw Object.assign(new Error("failed"), { status: 500 });
    return get(a);
  };
  await w.save(["thr_old", "thr_other"]);
  expect(w.state().pending).toHaveLength(2);
});
