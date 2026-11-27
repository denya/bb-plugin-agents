// Regression proofs for the bugs fixed after Neon's review (findings 2, 3, 4, 8).
import { expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fakeRuntime } from "./fakes.ts";
import { Store } from "./store.ts";
import { startTask } from "./tasks.ts";

test("a clearContext with an unknown outcome is recovered from the context_clear event", async () => {
  let cleared = false;
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status: "idle", queuedMessageCount: 0 }),
    context: async () => ({ usage: { usedTokens: 1000, modelContextWindow: 200000 } }),
    queuedMessages: { list: async () => [] },
    interactions: { list: async () => [] },
    clearContext: async () => {
      cleared = true; // BB cleared it, but the answer never came back
      throw new Error("socket hang up");
    },
    events: {
      list: async (args: { types?: string[] }) =>
        cleared && args.types?.includes("system/operation")
          ? [
              {
                seq: 50,
                type: "system/operation",
                data: { operation: "context_clear", status: "completed" },
              },
            ]
          : [],
    },
  });
  const res = await store.run("s", () => rt.resetCheck("s", true));
  expect(res.cleared).toBe(true);
  const fd = store.require("s").agent.frontDesk;
  expect(fd.generation).toBe(1);
  expect(fd.pendingReset).toBeNull();
});

test("read mode refuses '..' and symlinks that reach a denied folder", async () => {
  const { rt, root } = await fakeRuntime(
    {},
    { hosts: { pathsExist: async () => ({ existence: {} }) } },
  );
  const viaDots = await rt.planWhere(
    { mode: "read", path: join(homedir(), "nonexistent-x", "..", ".ssh") },
    "text",
  );
  expect(viaDots).toBe("That folder is not allowed for a task.");
  const links = await mkdtemp(join(tmpdir(), "agents-link-"));
  await mkdir(join(root, "s"), { recursive: true });
  await symlink(root, join(links, "to-agents"));
  const viaLink = await rt.planWhere({ mode: "read", path: join(links, "to-agents", "s") }, "text");
  expect(viaLink).toBe("That folder is not allowed for a task.");
});

test("a turn started by another agent thread cannot authorise outside actions", async () => {
  const { rt, store } = await fakeRuntime({});
  await store.append("s", {
    kind: "user",
    text: "send the email",
    clientKey: "ck_aaaaaaaaaaaaaaaa",
    sender: { kind: "agent-thread", threadId: "thr_other" },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 1,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  });
  await expect(
    startTask(rt, "s", {
      title: "Email",
      brief: "send it",
      kind: "text",
      where: { mode: "scratch" },
      authorised: ["send the email to the client"],
    }),
  ).rejects.toThrow(/cannot authorise outside actions/);
});

test("a corrupt chat line does not hide the lines after it", async () => {
  const root = await mkdtemp(join(tmpdir(), "agents-corrupt-"));
  const store = new Store(root);
  await store.loadAll();
  const { emptyFrontDesk } = await import("./store.ts");
  await store.create(
    {
      schema: 1,
      slug: "s",
      name: "S",
      createdAt: "",
      archivedAt: null,
      frontDesk: emptyFrontDesk(),
      bindings: [],
      stateCursor: null,
      readCursor: null,
    },
    "",
  );
  await store.append("s", { kind: "agent", text: "one" });
  await appendFile(join(root, "s", "chat.jsonl"), '{"id":"c_000002","kind":"ag\n');
  const reopened = new Store(root);
  await reopened.loadAll();
  await reopened.append("s", { kind: "agent", text: "three" });
  const again = new Store(root);
  await again.loadAll();
  expect(again.view("s").map((e) => (e.kind === "agent" ? e.text : ""))).toEqual(["one", "three"]);
});
