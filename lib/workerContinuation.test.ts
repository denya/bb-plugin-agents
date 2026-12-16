import { expect, spyOn, test } from "bun:test";
import { userConsent } from "./cliMore.ts";
import { workUserSource } from "./exchange.ts";
import { fakeRuntime, userTurn } from "./fakes.ts";
import { Store } from "./store.ts";
import { startTask, tellTask } from "./tasks.ts";
import type { Task } from "./types.ts";

const work = {
  title: "Shopping list",
  kind: "text" as const,
  where: { mode: "scratch" as const },
  matter: "Shopping list",
};

async function setup(pinned = false) {
  const starts: Array<{
    providerId: string;
    model: string;
    reasoningLevel?: string;
    pluginMetadata: { ticket: string };
    input: Array<{ type: string; text?: string; path?: string }>;
  }> = [];
  const sends: Array<Record<string, unknown>> = [];
  let oldStatus = "idle";
  let lookupDown = false;
  let loseSpawnReply = false;
  let loseSendReply = false;
  let deliveredInput:
    | ((input: Array<{ type: string; path?: string; text?: string }>) => unknown[])
    | undefined;
  const { rt, store } = await fakeRuntime(
    {
      get: async ({ threadId }: { threadId: string }) => {
        if (threadId === "thr_old" && lookupDown)
          throw Object.assign(new Error("worker lookup unavailable"), { status: 503 });
        return {
          id: threadId,
          providerId: threadId === "thr_new" ? "codex" : "claude-code",
          status: threadId === "thr_old" ? oldStatus : "idle",
          projectId: "proj_personal",
          environmentId: null,
          queuedMessageCount: 0,
        };
      },
      spawn: async (args: (typeof starts)[number]) => {
        starts.push(args);
        if (loseSpawnReply) throw new Error("transport lost the reply");
        return { id: "thr_new" };
      },
      list: async ({ offset, archived }: { offset: number; archived: boolean }) =>
        loseSpawnReply && !archived && offset === 0 ? [{ id: "thr_new" }] : [],
      experimental_listPluginMetadata: async () => ({
        threads: [{ threadId: "thr_new", metadata: starts[0]?.pluginMetadata }],
      }),
      send: async (args: Record<string, unknown>) => {
        sends.push(args);
        if (loseSendReply) throw new Error("transport lost the send reply");
        return { delivery: "sent", messageSequence: 6 };
      },
      events: {
        list: async ({ afterSeq }: { afterSeq?: string }) =>
          deliveredInput && Number(afterSeq ?? 0) < 6
            ? [
                {
                  type: "client/turn/requested",
                  seq: 6,
                  data: {
                    input: deliveredInput(
                      sends[0]?.input as Array<{ type: string; path?: string; text?: string }>,
                    ),
                    originPluginId: "agents",
                  },
                },
              ]
            : [],
      },
    },
    {
      providers: {
        models: async ({ providerId }: { providerId: string }) => ({
          models: (providerId === "claude-code" ? ["old", "new-claude"] : ["sol"]).map((model) => ({
            id: model,
            model,
            displayName: model,
          })),
        }),
      },
    },
  );
  const task = {
    ...work,
    ref: "t_example",
    state: "done",
    threadId: "thr_old",
    provider: "claude-code",
    model: "old",
    modelLabel: "Old",
    modelSource: pinned ? "explicit" : null,
    ...(pinned
      ? { workerModelPin: { provider: "claude-code", model: "old", reasoning: "medium" } }
      : {}),
    reasoning: "medium",
    revision: 1,
    eventCursor: 4,
    projectId: "proj_personal",
    environmentId: null,
    turn: "c_000000",
    authorised: [],
    attachments: [],
    sources: [],
    brief: "Earlier instruction.",
    lastInstruction: "Earlier instruction.",
    result: { status: "done", text: "Earlier result." },
    createdAt: new Date().toISOString(),
    matter: { key: "shopping list", title: work.title, uses: 1 },
  } as unknown as Task;
  rt.roles.set("thr_old", { slug: "s", role: "worker", ref: task.ref });
  store.require("s").tasks.tasks.push(task);
  const entry = await userTurn(store, "s", "Review the new item.");
  await store.patch("s", entry, {
    attachments: [
      {
        handle: "file:receipt",
        name: "receipt.txt",
        type: "localFile",
        path: "/tmp/fake-receipt.txt",
        mimeType: "text/plain",
        sourceProjectId: "proj_personal",
      },
      {
        handle: "file:second-receipt",
        name: "second-receipt.txt",
        type: "localFile",
        path: "/tmp/fake-second-receipt.txt",
        mimeType: "text/plain",
        sourceProjectId: "proj_personal",
      },
    ],
  });
  const chooseCodex = () => {
    rt.settings = { ...rt.settings, defaultWorkerProvider: "codex", defaultWorkerModel: "sol" };
  };
  chooseCodex();
  const tell = (attachment = "file:receipt", authorised: string[] = []) =>
    store.run("s", () =>
      tellTask(rt, "s", {
        ref: task.ref,
        message: "Review the new item.",
        attachments: [attachment],
        authorised,
        mode: "queue",
      }),
    );
  return {
    rt,
    store,
    task,
    starts,
    sends,
    tell,
    entry,
    busy: () => {
      oldStatus = "active";
      task.state = "running";
    },
    idle: () => {
      oldStatus = "idle";
      task.state = "done";
    },
    unavailable: (value: boolean) => {
      lookupDown = value;
    },
    loseReply: () => {
      loseSpawnReply = true;
    },
    loseDeliveryReply: () => {
      loseSendReply = true;
    },
    confirmDelivery: (transform: NonNullable<typeof deliveredInput> = (input) => input) => {
      deliveredInput = transform;
    },
  };
}

test.each(["tell", "named"] as const)(
  "%s moves a legacy worker to the configured provider and preserves its instruction",
  async (mode) => {
    const w = await setup();
    const send =
      mode === "tell"
        ? w.tell
        : () =>
            w.store.run("s", () =>
              startTask(w.rt, "s", {
                ...work,
                brief: "Review the new item.",
                attachments: ["file:receipt"],
              }),
            );
    w.loseReply();
    await Promise.all([send(), send()]);
    expect(w.sends).toEqual([]);
    expect(w.starts).toHaveLength(1);
    const prompt = w.starts[0]?.input[0]?.text;
    expect(w.starts[0]).toMatchObject({
      providerId: "codex",
      model: "sol",
      reasoningLevel: "medium",
      input: [
        expect.objectContaining({
          text: expect.stringContaining("Review the new item."),
          visibility: "agent-only",
        }),
        { type: "text", text: "Review the new item.", mentions: [] },
        expect.objectContaining({ path: "/tmp/fake-receipt.txt" }),
      ],
    });
    expect(prompt).toContain("thr_old");
    expect(prompt).toContain("Earlier result.");
    expect(w.task).toMatchObject({
      ref: "t_example",
      threadId: "thr_new",
      revision: 2,
      tellTurn: w.entry,
      matter: { prev: ["thr_old"] },
    });
    expect(w.task.attempts).toBeUndefined();
  },
);

test("an active old worker and a subsequent lookup outage defer the instruction without mutating its authority", async () => {
  const w = await setup();
  w.busy();
  expect((await w.tell()).note).toContain("still active");
  expect(w.task.tellTurn).toBeUndefined();
  expect(w.task.lastInstruction).toBe("Earlier instruction.");
  expect(w.sends).toEqual([]);
  expect(w.starts).toEqual([]);
  w.idle();
  w.unavailable(true);
  await w.rt.drain("s");
  expect(w.task.pendingTell?.files[0]?.path).toBe("/tmp/fake-receipt.txt");
  expect(w.starts).toEqual([]);
  w.unavailable(false);
  const save = spyOn(w.store, "saveTasks").mockRejectedValueOnce(new Error("disk unavailable"));
  await expect(w.rt.drain("s")).rejects.toThrow("disk unavailable");
  save.mockRestore();
  expect(w.task.threadId).toBe("thr_old");
  expect(w.task.pendingTell?.text).toContain("Review the new item.");
  expect(w.starts).toEqual([]);
  await w.rt.drain("s");
  await w.rt.drain("s");
  expect(w.task.tellTurn).toBe(w.entry);
  expect(w.starts).toHaveLength(1);
  expect(w.sends).toEqual([]);
  expect(w.task.pendingTell).toBeNull();
});

test("deferred continuation keeps a marked work's refusal of user approval", async () => {
  const w = await setup();
  const words = "Confirm the approval for this test fixture";
  await userTurn(w.store, "s", words);
  expect(userConsent(w.rt, "thr_old", "s", words)?.path).toBe("words");
  w.task.startOrigin = "thread";
  w.task.startTainted = true;
  w.busy();
  await w.tell();
  w.idle();
  await w.rt.drain("s");
  expect(w.task).toMatchObject({ threadId: "thr_new", startOrigin: "thread", startTainted: true });
  // AGT-479 (D-094): the user's words count from tainted work; the turn alone does not.
  expect(userConsent(w.rt, "thr_new", "s", words)?.path).toBe("words");
  expect(userConsent(w.rt, "thr_new", "s")).toBeNull();
});

test("a direct send with a lost reply preserves its marker and does not repeat the attachment", async () => {
  const w = await setup(true);
  w.loseDeliveryReply();
  await expect(w.tell()).rejects.toThrow("transport lost the send reply");
  const reloaded = new Store(w.store.root);
  await reloaded.loadAll();
  expect(reloaded.task("s", w.task.ref)?.pendingTell?.submitted?.threadId).toBe("thr_old");
  await expect(w.tell()).rejects.toThrow("still being verified");
  w.confirmDelivery();
  expect((await w.tell()).note).toContain("was not sent again");
  expect(w.task.tellTurn).toBe(w.entry);
  expect(w.sends).toHaveLength(1);
  expect(w.sends[0]?.input).toContainEqual(
    expect.objectContaining({ path: "/tmp/fake-receipt.txt" }),
  );
});

test("held follow-ups with identical text keep distinct attachments and suppress an exact repeat", async () => {
  const w = await setup();
  w.busy();
  await w.tell();
  await w.tell("file:second-receipt");
  expect((await w.tell()).note).toContain("already saved");
  w.idle();
  await w.rt.drain("s");
  expect(w.starts).toHaveLength(1);
  expect(w.starts[0]?.input.flatMap((item) => item.path ?? [])).toEqual([
    "/tmp/fake-receipt.txt",
    "/tmp/fake-second-receipt.txt",
  ]);
  const reloaded = new Store(w.store.root);
  await reloaded.loadAll();
  expect(reloaded.task("s", w.task.ref)?.lastTellEarlierHashes).toHaveLength(1);
  expect((await w.tell()).note).toContain("was not sent again");
  expect(w.sends).toHaveLength(0);
  expect(w.starts).toHaveLength(1);
});

test("a lost reply for a direct send including a held follow-up remembers both parts", async () => {
  const w = await setup(true);
  w.unavailable(true);
  await w.tell();
  w.unavailable(false);
  w.loseDeliveryReply();
  await expect(w.tell("file:second-receipt")).rejects.toThrow("transport lost the send reply");
  w.confirmDelivery();
  expect((await w.tell()).note).toContain("was not sent again");
  expect((await w.tell("file:second-receipt")).note).toContain("was not sent again");
  expect(w.sends).toHaveLength(1);
  expect(w.sends[0]?.input).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ path: "/tmp/fake-receipt.txt" }),
      expect.objectContaining({ path: "/tmp/fake-second-receipt.txt" }),
    ]),
  );
});

test.each(["text", "attachment"])(
  "a lost reply with edited %s settles without restoring the original authority",
  async (change) => {
    const w = await setup(true);
    w.loseDeliveryReply();
    await expect(w.tell("file:receipt", ["test approval"])).rejects.toThrow(
      "transport lost the send reply",
    );
    expect(w.task.pendingTell?.instruction).toMatchObject({
      turn: w.entry,
      authorised: ["test approval"],
    });
    w.confirmDelivery((input) =>
      input.map((item, index) => {
        if (change === "text" && index === 0) return { ...item, text: "Edited follow-up." };
        if (change === "attachment" && item.type === "localFile")
          return { ...item, path: "/tmp/fake-edited-receipt.txt" };
        return item;
      }),
    );
    await w.rt.drain("s");
    expect(w.task.pendingTell).toBeNull();
    expect(w.task.lastInstruction).toBe("Earlier instruction.");
    expect(w.task.tellTurn).toBeNull();
    expect(w.task.authorised).toEqual([]);
    expect(workUserSource(w.rt, "s", w.task)).toBeNull();
    expect(w.sends).toHaveLength(1);
  },
);

test("a held send with a lost reply is confirmed by its recorded key without a resend", async () => {
  const w = await setup(true);
  w.unavailable(true);
  await w.tell();
  w.unavailable(false);
  w.loseDeliveryReply();
  await w.rt.drain("s");
  await w.rt.drain("s");
  expect(w.task.pendingTell?.submitted?.threadId).toBe("thr_old");
  expect(w.sends).toHaveLength(1);
  w.confirmDelivery();
  await w.rt.drain("s");
  expect(w.task.pendingTell).toBeNull();
  expect(w.sends).toHaveLength(1);
});

test("an old explicit pin stays put while a new model and reasoning on the same provider reuse the thread", async () => {
  const pinned = await setup(true);
  await pinned.tell();
  expect(pinned.sends[0]).toMatchObject({
    threadId: "thr_old",
    model: "old",
    reasoningLevel: "medium",
  });
  expect(pinned.starts).toEqual([]);

  const inherited = await setup();
  inherited.rt.settings = {
    ...inherited.rt.settings,
    defaultWorkerProvider: "claude-code",
    defaultWorkerModel: "new-claude",
    defaultWorkerReasoning: "high",
  };
  await inherited.tell();
  expect(inherited.sends[0]).toMatchObject({
    threadId: "thr_old",
    model: "new-claude",
    reasoningLevel: "high",
  });
  expect(inherited.starts).toEqual([]);
});

test("a permanent follow-up uses the successful reserve after reload and quota reset unless explicitly changed", async () => {
  const w = await setup(true);
  const { workerChoice } = await import("./tasks.ts");
  Object.assign(w.task, {
    threadId: "thr_new",
    model: "sol",
    provider: "codex",
    modelLabel: "Sol",
    workerModelPin: { provider: "claude-code", model: "old", reasoning: "medium" },
    attempts: [
      { provider: "claude-code", model: "old", cause: "limit", step: "restart", revision: 1 },
    ],
  });
  await w.store.saveTasks("s");
  const reloaded = new Store(w.store.root);
  await reloaded.loadAll();
  const t = reloaded.task("s", w.task.ref)!;
  expect(await workerChoice(w.rt, "s", t)).toMatchObject({ provider: "codex", model: "sol" });
  expect(
    await workerChoice(w.rt, "s", t, { provider: "claude-code", model: "new-claude" }),
  ).toMatchObject({ provider: "claude-code", model: "new-claude" });
  await w.tell();
  expect(w.starts).toHaveLength(0);
  expect(w.sends[0]).toMatchObject({ threadId: "thr_new", model: "sol" });
});
