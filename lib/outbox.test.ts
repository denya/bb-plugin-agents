// Regression test for "two messages back to back get one answer": each
// message must reach the front desk on its own turn, in order.
import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Roles } from "./roles.ts";
import { Runtime } from "./runtime.ts";
import { emptyFrontDesk, Store } from "./store.ts";
import type { Settings, UserEntry } from "./types.ts";

const settings: Settings = {
  agentsRoot: "",
  frontDeskProvider: "claude-code",
  frontDeskModel: "m",
  frontDeskReasoning: "low",
  frontDeskPermissionMode: "accept-edits",
  defaultWorkerProvider: "claude-code",
  defaultWorkerModel: "w",
  workerPermissionMode: "auto",
  maxWorkers: 2,
  resetAtTokens: 128000,
  chatTailEntries: 12,
  notifyResults: false,
  notifyNeedsYou: false,
  showDiagnostics: false,
};

test("messages sent while the front desk works each get their own turn, in order", async () => {
  const store = new Store(await mkdtemp(join(tmpdir(), "agents-outbox-")));
  await store.loadAll();
  const fd = { ...emptyFrontDesk(), threadId: "thr_fd", historySentForGeneration: 0 };
  await store.create(
    {
      schema: 1,
      slug: "s",
      name: "S",
      createdAt: "",
      archivedAt: null,
      frontDesk: fd,
      bindings: [],
      stateCursor: null,
      readCursor: null,
    },
    "",
  );
  const roles = new Roles();
  roles.set("thr_fd", { slug: "s", role: "front-desk", ref: null });
  let status = "idle";
  const sent: string[] = [];
  const sdk = {
    projects: { list: async () => [{ id: "proj_personal", name: "Personal", kind: "personal" }] },
    system: { config: async () => ({ primaryHostId: "host_1" }) },
    threads: {
      get: async () => ({ id: "thr_fd", status, queuedMessageCount: 0 }),
      send: async (args: { input: Array<{ text: string; visibility?: string }> }) => {
        sent.push(
          args.input
            .filter((i) => !i.visibility)
            .map((i) => i.text)
            .join(""),
        );
        status = "active";
        return { ok: true, delivery: "sent", messageSequence: sent.length };
      },
      events: { list: async () => [] },
    },
  };
  const bb = {
    sdk,
    pluginId: "agents",
    log: { info() {}, warn() {}, error() {}, debug() {} },
    rpc: { experimental_invalidate() {} },
    realtime: { publish() {} },
  } as unknown as BbPluginApi;
  const rt = new Runtime(bb, store, roles, settings);
  const say = (n: number) =>
    rt.chatSend("s", {
      clientKey: `ck_${String(n).padStart(16, "0")}`,
      text: `m${n}`,
      attachments: [],
      replyTo: null,
      sender: { kind: "user" },
    });

  await say(1);
  await say(2);
  await say(3);
  expect(sent).toEqual(["m1"]);
  const held = store.view("s").filter((e): e is UserEntry => e.kind === "user" && e.held === true);
  expect(held.map((e) => [e.text, e.delivery])).toEqual([
    ["m2", "queued"],
    ["m3", "queued"],
  ]);

  const settle = async () => {
    status = "idle";
    rt.onThreadSettled({ id: "thr_fd" } as never);
    await store.run("s", async () => undefined);
  };
  await settle();
  expect(sent).toEqual(["m1", "m2"]);
  await settle();
  expect(sent).toEqual(["m1", "m2", "m3"]);
  await settle();
  expect(sent).toEqual(["m1", "m2", "m3"]);
  const users = store.view("s").filter((e): e is UserEntry => e.kind === "user");
  expect(users.map((e) => [e.text, e.delivery, e.held ?? false])).toEqual([
    ["m1", "sent", false],
    ["m2", "sent", false],
    ["m3", "sent", false],
  ]);
});
