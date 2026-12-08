import { describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tick } from "./fakes.ts";
import { buildFrontDeskInput } from "./stateblock.ts";
import { newAgentJson, Store } from "./store.ts";
import type { AgentJson, Task } from "./types.ts";

function agent(slug: string): AgentJson {
  return newAgentJson({ slug, name: "Sandbox" });
}

describe("Store", () => {
  test("append, dedupe by eventKey, patches, torn last line, reload", async () => {
    const root = await mkdtemp(join(tmpdir(), "agents-store-"));
    const store = new Store(root);
    await store.loadAll();
    await store.create(agent("sandbox"), "role");
    const u = await store.append("sandbox", { kind: "agent", text: "hi", eventKey: "k1" });
    expect(u?.id).toBe("c_000001");
    expect(
      await store.append("sandbox", { kind: "agent", text: "dup", eventKey: "k1" }),
    ).toBeNull();
    await store.patch("sandbox", "c_000001", { text: "patched" }, "p1");
    expect(store.view("sandbox")).toHaveLength(1);
    expect((store.view("sandbox")[0] as { text: string }).text).toBe("patched");
    // Simulate a crash mid-append.
    await appendFile(join(root, "sandbox", "chat.jsonl"), '{"id":"c_000003","kind":"ag');
    const again = new Store(root);
    await again.loadAll();
    expect(again.view("sandbox")).toHaveLength(1);
    expect(again.hasKey("sandbox", "k1")).toBe(true);
    const next = await again.append("sandbox", { kind: "agent", text: "after" });
    expect(next?.id).toBe("c_000003");
    const raw = await readFile(join(root, "sandbox", "chat.jsonl"), "utf8");
    expect(
      raw
        .trim()
        .split("\n")
        .every((l) => JSON.parse(l)),
    ).toBe(true);
  });

  test("a state file that does not parse is kept aside and never overwritten", async () => {
    const root = await mkdtemp(join(tmpdir(), "agents-broken-"));
    const first = new Store(root);
    await first.loadAll();
    await first.create(agent("sandbox"), "role");
    for (const name of ["notes.json", "tasks.json", "exchanges.json"])
      await writeFile(join(root, "sandbox", name), `{ "broken": ${name}`);
    await writeFile(join(root, "sandbox", "starred.json"), "null");
    await writeFile(join(root, "bindings.json"), "{ broken bindings");
    const store = new Store(root);
    await store.loadAll();
    await store.saveNotes("sandbox");
    await store.saveTasks("sandbox");
    await store.saveExchanges("sandbox");
    await store.saveStarred("sandbox");
    await store.saveBindings();
    const files = await readdir(join(root, "sandbox"));
    for (const name of ["notes.json", "tasks.json", "exchanges.json", "starred.json"]) {
      const aside = files.find((n) => n.startsWith(`${name}.broken-`));
      expect(aside).toBeDefined();
      expect(await readFile(join(root, "sandbox", aside ?? ""), "utf8")).toBe(
        name === "starred.json" ? "null" : `{ "broken": ${name}`,
      );
    }
    const top = await readdir(root);
    expect(top.some((n) => n.startsWith("bindings.json.broken-"))).toBe(true);
    expect(store.quarantined).toHaveLength(5);
  });

  test("unsupported top-level state is kept byte for byte before empty defaults are used", async () => {
    const root = await mkdtemp(join(tmpdir(), "agents-root-shape-"));
    const originals = { "sections.json": '{"schema":2,"sections":[]}', "bindings.json": "{}" };
    for (const [file, text] of Object.entries(originals)) await writeFile(join(root, file), text);
    const store = new Store(root);
    await store.loadAll();
    expect(store.sections).toEqual({ schema: 1, sections: [] });
    expect(store.bindings).toEqual({ schema: 1, threads: {}, projects: {} });
    expect(store.quarantined).toHaveLength(2);
    for (const [file, text] of Object.entries(originals)) {
      const aside = store.quarantined.find((path) =>
        path.startsWith(`${join(root, file)}.broken-`),
      );
      if (!aside) throw new Error(`expected ${file} to be kept aside`);
      expect(await readFile(aside, "utf8")).toBe(text);
    }
  });

  // AGT-36 (L8): the doctor names the agent whose chat had broken lines.
  test("broken chat lines are counted per agent", async () => {
    const root = await mkdtemp(join(tmpdir(), "agents-skipped-"));
    const first = new Store(root);
    await first.loadAll();
    await first.create(agent("sandbox"), "role");
    await first.create(agent("sandbox-two"), "role");
    await appendFile(join(root, "sandbox", "chat.jsonl"), "{ broken\n{ also broken\n");
    const store = new Store(root);
    await store.loadAll();
    expect(store.skippedBySlug.get("sandbox")).toBe(2);
    expect(store.skippedBySlug.has("sandbox-two")).toBe(false);
  });

  test("an agent whose agent.json does not parse keeps its folder and slug", async () => {
    const root = await mkdtemp(join(tmpdir(), "agents-broken-agent-"));
    const first = new Store(root);
    await first.loadAll();
    await first.create(agent("sandbox"), "the old role\n");
    await writeFile(join(root, "sandbox", "agent.json"), "{ torn");
    const store = new Store(root);
    await store.loadAll();
    expect(store.get("sandbox")).toBeUndefined();
    expect(store.taken("sandbox")).toBe(true);
    expect(store.unreadable).toEqual(["sandbox"]);
    expect(await readFile(join(root, "sandbox", "agent.json"), "utf8")).toBe("{ torn");
  });

  test("an agent.json that is null, or names another slug, keeps its slug too; the other agents load", async () => {
    const root = await mkdtemp(join(tmpdir(), "agents-odd-agent-"));
    const first = new Store(root);
    await first.loadAll();
    for (const slug of ["sandbox-a", "sandbox-b", "sandbox-c"]) await first.create(agent(slug), "");
    await writeFile(join(root, "sandbox-a", "agent.json"), "null");
    await writeFile(join(root, "sandbox-b", "agent.json"), JSON.stringify(agent("other")));
    const store = new Store(root);
    await store.loadAll();
    expect(store.unreadable.sort()).toEqual(["sandbox-a", "sandbox-b"]);
    expect(store.taken("sandbox-a") && store.taken("sandbox-b")).toBe(true);
    expect(store.get("sandbox-c")).toBeDefined();
  });

  test("one agent whose folder cannot be read does not stop the others loading", async () => {
    const root = await mkdtemp(join(tmpdir(), "agents-eisdir-"));
    const first = new Store(root);
    await first.loadAll();
    await first.create(agent("sandbox-a"), "");
    await first.create(agent("sandbox-b"), "");
    // A directory where notes.json should be: reading it fails with EISDIR, not ENOENT.
    const { rm, mkdir: mk } = await import("node:fs/promises");
    await rm(join(root, "sandbox-a", "notes.json"));
    await mk(join(root, "sandbox-a", "notes.json"));
    const store = new Store(root);
    await store.loadAll();
    expect(store.unreadable).toEqual(["sandbox-a"]);
    expect(store.get("sandbox-b")).toBeDefined();
  });

  test("B-220: old exchanges.json is migrated at load (receipt vs answer), the old file kept", async () => {
    const root = await mkdtemp(join(tmpdir(), "agents-mig-"));
    const first = new Store(root);
    await first.loadAll();
    await first.create(agent("sandbox-a"), "");
    await first.create(agent("sandbox-b"), "");
    const askedAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const old = (id: string, state: string, over: Record<string, unknown> = {}) => ({
      id,
      to: "sandbox-b",
      text: "q",
      depth: 1,
      chain: ["sandbox-a", "sandbox-b"],
      wake: true,
      state,
      askedAt,
      answered: state === "answered",
      results: 0,
      ...over,
    });
    await writeFile(
      join(root, "sandbox-a", "exchanges.json"),
      JSON.stringify({
        schema: 1,
        items: [old("x_receipt", "answered"), old("x_answer", "answered"), old("x_stale", "sent")],
      }),
    );
    await writeFile(
      join(root, "sandbox-b", "tasks.json"),
      JSON.stringify({
        schema: 1,
        tasks: [{ ref: "t_live01", state: "running", exchange: { id: "x_receipt" } }],
      }),
    );
    const store = new Store(root);
    await store.loadAll();
    const items = store.require("sandbox-a").exchanges.items;
    expect(items.map((i) => [i.id, i.state, i.resolution ?? null])).toEqual([
      ["x_receipt", "accepted", null],
      ["x_answer", "resolved", "answered"],
      ["x_stale", "resolved", "returned"],
    ]);
    expect(items.every((i) => i.root === i.id && i.visited.length === 2)).toBe(true);
    expect(JSON.stringify(items)).not.toContain('"answered":');
    const backup = await readFile(join(root, "sandbox-a", "exchanges.pre-b220.json"), "utf8");
    expect(backup).toContain('"x_stale"');
    // On disk too, and a second load changes nothing.
    const again = new Store(root);
    await again.loadAll();
    expect(again.require("sandbox-a").exchanges.items).toEqual(items);
  });

  test("trimming exchanges keeps every open one and the last day's", async () => {
    const root = await mkdtemp(join(tmpdir(), "agents-ex-"));
    const store = new Store(root);
    await store.loadAll();
    await store.create(agent("sandbox"), "");
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const item = (id: string, state: "sent" | "resolved", askedAt: string) =>
      ({
        id,
        to: "o",
        text: "q",
        depth: 1,
        chain: ["o"],
        wake: true,
        state,
        askedAt,
        results: 0,
        due: Date.now() + 60_000,
        root: id,
        visited: ["o"],
      }) as never;
    const items = store.require("sandbox").exchanges.items;
    items.push(item("x_open", "sent", old));
    for (let i = 0; i < 60; i++) items.push(item(`x_${i}`, "resolved", old));
    await store.saveExchanges("sandbox");
    const kept = store.require("sandbox").exchanges.items.map((x) => x.id);
    expect(kept).toContain("x_open");
    expect(kept).not.toContain("x_0");
    expect(kept).toContain("x_59");
    expect(kept).toHaveLength(51);
  });

  test("queue serialises work", async () => {
    const store = new Store(await mkdtemp(join(tmpdir(), "agents-q-")));
    const order: number[] = [];
    await Promise.all([
      store.run("a", async () => {
        await tick(20);
        order.push(1);
      }),
      store.run("a", async () => {
        order.push(2);
      }),
    ]);
    expect(order).toEqual([1, 2]);
  });

  test("file limits", async () => {
    const store = new Store(await mkdtemp(join(tmpdir(), "agents-f-")));
    await store.loadAll();
    await store.create(agent("x"), "");
    await expect(store.writeFileText("x", "state", "a".repeat(3000))).rejects.toThrow();
  });
});

describe("buildFrontDeskInput", () => {
  const task: Task = {
    ref: "t_zz1701",
    title: "Compare quotes",
    kind: "text",
    state: "done",
    threadId: "thr_w",
    spawnTicket: null,
    spawnTicketAt: null,
    projectId: null,
    environmentId: null,
    hostId: null,
    provider: "claude-code",
    model: "m",
    modelLabel: "M",
    reasoning: null,
    where: { mode: "scratch" },
    sources: [],
    attachments: [],
    authorised: [],
    wake: false,
    wakeDelivery: null,
    brief: "b",
    lastInstruction: null,
    revision: 1,
    eventCursor: 0,
    needsYou: null,
    result: null,
    stoppedByPlugin: false,
    createdAt: "2026-11-27T00:00:00Z",
    startedAt: null,
    finishedAt: null,
    closedAt: null,
  };
  const entries = [
    {
      id: "c_000001",
      ts: "",
      kind: "user" as const,
      text: "compare",
      clientKey: "ck_1",
      sender: { kind: "user" as const },
      replyTo: null,
      attachments: [],
      delivery: "sent" as const,
      queuedMessageId: null,
      messageSequence: 1,
      intentSeq: null,
      stateRange: null,
      historyFor: 0,
      tasksHash: null,
    },
    {
      id: "c_000002",
      ts: "",
      kind: "task" as const,
      task: "t_zz1701",
      thread: "thr_w",
      event: "result" as const,
      title: "Compare quotes",
      model: "M",
      text: "B is cheapest",
    },
  ];
  test("first send of a generation carries history; later sends carry only unseen state", () => {
    const a = agent("s");
    const first = buildFrontDeskInput({
      agent: a,
      entries,
      tasks: [task],
      tailEntries: 12,
      now: Date.now(),
      sender: { kind: "user" },
      replyToRef: null,
      attachments: [],
      correlationKey: "ck_x",
      wakeRef: null,
      userText: "hello",
      agentOnly: true,
    });
    expect(first.items[0]?.text).toContain("<agents-history>");
    expect(first.items[0]?.text).toContain("Result «Compare quotes»: B is cheapest");
    expect(first.items.at(-1)).toEqual({ type: "text", text: "hello", mentions: [] });
    expect(first.historyFor).toBe(0);
    expect(first.stateRange).toEqual(["c_000001", "c_000002"]);
    a.frontDesk.historySentForGeneration = 0;
    a.stateCursor = "c_000001";
    a.frontDesk.lastOpenTasksHash = first.tasksHash;
    const second = buildFrontDeskInput({
      agent: a,
      entries,
      tasks: [task],
      tailEntries: 12,
      now: Date.now(),
      sender: { kind: "agent-thread", threadId: "thr_o" },
      replyToRef: "t_zz1701",
      attachments: [],
      correlationKey: "ck_y",
      wakeRef: null,
      userText: "shorter",
      agentOnly: true,
    });
    const state = second.items[0]?.text ?? "";
    expect(state).toContain("<agents-state>");
    expect(state).toContain("Sender: another agent thread");
    expect(state).toContain("Reply target: t_zz1701");
    expect(state).toContain("- result · «Compare quotes» (ref t_zz1701): B is cheapest");
    expect(state).not.toContain("Open tasks:");
    expect(second.historyFor).toBeNull();
  });
});

describe("B-115: view cache", () => {
  test("a write to agent A rebuilds no other agent's chat; patches and appends show at once", async () => {
    const root = await mkdtemp(join(tmpdir(), "agents-view-"));
    const store = new Store(root);
    await store.loadAll();
    await store.create(agent("sandbox-a"), "");
    await store.create(agent("sandbox-b"), "");
    const note = (text: string) => ({ kind: "notice" as const, level: "info" as const, text });
    const e = (await store.append("sandbox-a", note("one"))) as { id: string };
    await store.append("sandbox-b", note("b"));
    const b1 = store.view("sandbox-b");
    await store.append("sandbox-a", note("two"));
    // B's chat is served from the cache: the same entry objects, a new array.
    const b2 = store.view("sandbox-b");
    expect(b2).not.toBe(b1);
    expect(b2[0]).toBe(b1[0] as never);
    expect(store.view("sandbox-a").map((x) => (x as { text?: string }).text)).toEqual([
      "one",
      "two",
    ]);
    await store.patch("sandbox-a", e.id, { text: "one, edited" });
    expect((store.entry("sandbox-a", e.id) as { text?: string }).text).toBe("one, edited");
    // A caller changing its array does not change the next view.
    store.view("sandbox-a").reverse();
    expect((store.view("sandbox-a")[0] as { text?: string }).text).toBe("one, edited");
  });
});

test("R13: an agent.json of a newer schema is not loaded and not written over", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-future-"));
  const first = new Store(root);
  await first.loadAll();
  await first.create(agent("sandbox-new"), "");
  const file = join(root, "sandbox-new", "agent.json");
  const future = { ...JSON.parse(await readFile(file, "utf8")), schema: 3, futureField: true };
  await writeFile(file, JSON.stringify(future));
  const store = new Store(root);
  await store.loadAll();
  expect(store.get("sandbox-new")).toBeUndefined();
  expect(store.unreadable).toContain("sandbox-new");
  expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({ schema: 3, futureField: true });
});

test("R13: a state file without its list, or of a newer schema, is moved aside, not used", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-shape-"));
  const first = new Store(root);
  await first.loadAll();
  await first.create(agent("sandbox-s"), "");
  const dir = join(root, "sandbox-s");
  await writeFile(join(dir, "exchanges.json"), "{}");
  await writeFile(join(dir, "starred.json"), JSON.stringify({ schema: 9, items: [{ x: 1 }] }));
  const store = new Store(root);
  await store.loadAll();
  expect(store.require("sandbox-s").exchanges.items).toEqual([]);
  expect(store.require("sandbox-s").starred.items).toEqual([]);
  const names = await readdir(dir);
  expect(names.filter((n) => n.startsWith("exchanges.json.broken-"))).toHaveLength(1);
  const kept = names.find((n) => n.startsWith("starred.json.broken-")) as string;
  expect(JSON.parse(await readFile(join(dir, kept), "utf8"))).toMatchObject({ schema: 9 });
});

test("R12: saveExchanges removes orphaned archived reply files when old items rotate", async () => {
  const store = new Store(await mkdtemp(join(tmpdir(), "agents-r12-")));
  await store.loadAll();
  await store.create(agent("sandbox"), "");
  const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const items = store.require("sandbox").exchanges.items;
  const handoff = await store.handoffText("sandbox", "full body", 4, "t_work");
  const path = handoff.slice(handoff.indexOf(": ") + 2);
  expect(path.startsWith(`${store.root}/`)).toBe(false);
  expect(await readFile(path, "utf8")).toBe("full body");
  items.push({
    id: "x_old",
    to: "o",
    text: "q",
    depth: 1,
    chain: ["o"],
    wake: true,
    state: "resolved",
    askedAt: old,
    results: 1,
    due: Date.now() + 60_000,
    root: "x_old",
    visited: ["o"],
    replies: [{ key: "r_old_key", from: "o", text: "z".repeat(500), at: old }],
  } as never);
  await store.saveExchanges("sandbox");
  const dir = store.dir("sandbox");
  expect((await readdir(dir)).some((n) => n.startsWith("exchange-reply."))).toBe(true);
  await writeFile(join(dir, "exchange-reply.notes.txt"), "keep");
  for (let i = 0; i < 51; i++)
    items.push({
      id: `x_${i}`,
      to: "o",
      text: "q",
      depth: 1,
      chain: ["o"],
      wake: true,
      state: "resolved",
      askedAt: new Date().toISOString(),
      results: 0,
      due: Date.now() + 60_000,
      root: `x_${i}`,
      visited: ["o"],
    } as never);
  await store.saveExchanges("sandbox");
  expect((await readdir(dir)).filter((n) => n.startsWith("exchange-reply."))).toEqual([
    "exchange-reply.notes.txt",
  ]);
});
