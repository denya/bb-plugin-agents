import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { deleteAgent, listDeleted, restoreAgent } from "./deepArchive.ts";
import { fakeRuntime, startTurn, testSettings } from "./fakes.ts";
import { newClientKey } from "./ids.ts";
import { listAgents, unarchiveAgent } from "./ops.ts";
import { MINUTE } from "./routine-time.ts";
import { saveRoutine, settleRun, sweepRoutines } from "./routines.ts";
import { newAgentJson, Store } from "./store.ts";

async function setup() {
  const f = await fakeRuntime({});
  // A second, live agent: the deleted one must vanish from its view too.
  await f.store.create(newAgentJson({ slug: "b", name: "B" }), "");
  f.store.bindings.threads.thr_user = { agent: "s", by: "user", at: "2026-11-29T00:00:00Z" };
  f.store.bindings.projects.proj_x = { agent: "s", since: "2026-11-29T00:00:00Z" };
  await f.store.saveBindings();
  await f.store.append("s", {
    kind: "agent",
    text: "the old chat line",
    eventKey: "k1",
  });
  return f;
}

async function archive(store: Store, slug = "s") {
  store.require(slug).agent.archivedAt = "2026-11-29T10:00:00Z";
  await store.saveAgent(slug);
}

describe("delete (deep archive)", () => {
  test("refuses an agent that is not archived", async () => {
    const { rt } = await setup();
    await expect(deleteAgent(rt, "s")).rejects.toThrow("Archive the agent first.");
    expect(rt.store.get("s")).toBeDefined();
  });

  test("gone from every list, kept on disk, not loaded again", async () => {
    const { rt, store, root } = await setup();
    await archive(store);
    await deleteAgent(rt, "s");
    expect(listAgents(rt).map((a) => a.slug)).toEqual(["b"]);
    expect(store.slugs()).toEqual(["b"]);
    expect(rt.askableAgents("b")).toEqual([]);
    // The folder and chat stay; agent.json carries the mark.
    const agent = JSON.parse(await readFile(join(root, "s", "agent.json"), "utf8"));
    expect(agent.deletedAt).toBeString();
    expect(await readFile(join(root, "s", "chat.jsonl"), "utf8")).toContain("the old chat line");
    // A restart does not bring it back.
    const again = new Store(root);
    await again.loadAll();
    expect(again.slugs()).toEqual(["b"]);
    expect(again.deleted()).toEqual(["s"]);
    expect(again.taken("s")).toBe(true);
    expect((await listDeleted(rt)).map((a) => [a.slug, a.name])).toEqual([["s", "S"]]);
  });

  test("its threads lead nowhere and its bindings are dropped", async () => {
    const { rt, store, root } = await setup();
    await archive(store);
    await deleteAgent(rt, "s");
    expect(rt.roles.get("thr_fd")).toBeUndefined();
    // Still the plugin's thread: it is never offered as a user thread.
    expect(rt.roles.allThreadIds()).toContain("thr_fd");
    expect(store.bindings.threads.thr_user).toBeUndefined();
    expect(store.bindings.projects.proj_x).toBeUndefined();
    const saved = JSON.parse(await readFile(join(root, "bindings.json"), "utf8"));
    expect(saved.threads.thr_user).toBeUndefined();
    // Work queued for it afterwards fails instead of running.
    await expect(rt.store.run("s", async () => rt.store.require("s"))).rejects.toThrow();
  });

  test("a new agent with the same name gets its own folder", async () => {
    const { rt, store, root } = await setup();
    await archive(store);
    await deleteAgent(rt, "s");
    expect(store.taken("s")).toBe(true);
    await store.create(newAgentJson({ slug: "s-2", name: "S" }), "");
    expect(await readFile(join(root, "s", "chat.jsonl"), "utf8")).toContain("the old chat line");
  });

  test("restore brings it back archived, with its bindings", async () => {
    const { rt, store, root } = await setup();
    await archive(store);
    await deleteAgent(rt, "s");
    store.bindings.projects.proj_x = { agent: "b", since: "2026-11-30T00:00:00Z" };
    const back = await restoreAgent(rt, "s");
    expect(back.archived).toBe(true);
    expect(store.deleted()).toEqual([]);
    expect(listAgents(rt).map((a) => a.slug)).toEqual(["b", "s"]);
    expect(rt.roles.get("thr_fd")?.slug).toBe("s");
    expect(store.bindings.threads.thr_user?.agent).toBe("s");
    // Taken by another agent meanwhile: stays with that agent.
    expect(store.bindings.projects.proj_x?.agent).toBe("b");
    expect(store.view("s").some((e) => e.kind === "agent")).toBe(true);
    const again = new Store(root);
    await again.loadAll();
    expect(again.slugs()).toEqual(["b", "s"]);
  });

  test("restore refuses a slug that is not deleted", async () => {
    const { rt } = await setup();
    await expect(restoreAgent(rt, "b")).rejects.toThrow('No deleted agent "b".');
  });
});

describe("routines of a deleted agent", () => {
  const NOW = Date.parse("2026-11-29T12:00:00Z");
  test("a due routine never fires; after restore and unarchive it does", async () => {
    const spawned: string[] = [];
    const f = await fakeRuntime(
      {
        spawn: async (a: { title: string }) => {
          spawned.push(a.title);
          return { id: `thr_w${spawned.length}` };
        },
        get: async ({ threadId }: { threadId: string }) => ({
          id: threadId,
          environmentId: null,
          projectId: "proj_personal",
          status: "active",
        }),
        archive: async () => ({}),
      },
      {
        providers: {
          list: async () => [],
          models: async () => ({
            models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
          }),
        },
      },
    );
    const { rt, store } = f;
    rt.settings = {
      ...testSettings,
      maxWorkers: 3,
      routineRunsPerAgentDay: 100,
      routineRunsPerDay: 100,
    };
    rt.onRoutineSettled = (slug, task) => settleRun(rt, slug, task);
    const e = await store.append("s", {
      kind: "user",
      text: "каждые 15 минут проверяй почту",
      clientKey: newClientKey(),
      sender: { kind: "user" },
      replyTo: null,
      attachments: [],
      delivery: "sent",
      queuedMessageId: null,
      messageSequence: null,
      intentSeq: null,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
    });
    startTurn(store.require("s").agent.frontDesk, e?.id ?? null);
    await saveRoutine(
      rt,
      "s",
      {
        title: "Почта",
        label: "каждые 15 минут",
        when: { type: "cron", cron: "*/15 * * * *" },
        brief: "Check the inbox.",
        confirmed: true,
      },
      NOW,
    );
    await archive(store);
    await deleteAgent(rt, "s");
    await sweepRoutines(rt, NOW + 16 * MINUTE);
    await sweepRoutines(rt, NOW + 31 * MINUTE);
    expect(spawned).toEqual([]);
    // The check above can fail: the same routine fires once the agent is back.
    await restoreAgent(rt, "s");
    await unarchiveAgent(rt, "s");
    await sweepRoutines(rt, NOW + 46 * MINUTE);
    expect(spawned).toHaveLength(1);
  });
});
