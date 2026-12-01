// A reloaded plugin's old instance still gets thread events (seen on
// 2026-11-30, commit 1360ab8). Its copy of the state is older than the files:
// a late event must not save it over what the new instance wrote (B-109).

import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { onThreadGone as bindingGone, onThreadCreated } from "./bindings.ts";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { onThreadFailed } from "./routines.ts";
import { StoreClosedError } from "./store.ts";

async function setup() {
  const made = await fakeRuntime({
    events: { list: async () => [] },
    get: async () => ({ id: "thr_fd", status: "idle", queuedMessageCount: 0 }),
    interactions: { list: async () => [] },
    queuedMessages: { list: async () => [] },
  });
  const file = join(made.root, "s", "agent.json");
  const onDisk = async () => JSON.parse(await readFile(file, "utf8"));
  return { ...made, file, onDisk };
}

test("a late thread event after a reload writes nothing over the new instance's files", async () => {
  const { rt, store, file, onDisk } = await setup();
  const id = await userTurn(store, "s", "hello");
  await store.saveAgent("s");
  rt.dispose();
  // The new instance has written the file since; the old one keeps its own memory.
  const fresh = await onDisk();
  fresh.readCursor = "c_000099";
  startTurn(fresh.frontDesk, "c_000042");
  await writeFile(file, JSON.stringify(fresh));
  expect(store.require("s").agent.frontDesk.turnEntryId).toBe(id);
  rt.onThreadSettled({ id: "thr_fd" } as never);
  rt.onThreadGone({ id: "thr_fd" } as never);
  rt.onQueueEvent("cancelled", { id: "qm_1", threadId: "thr_fd", content: [] } as never);
  await store.run("s", async () => undefined);
  const after = await onDisk();
  expect(after.readCursor).toBe("c_000099");
  expect(after.frontDesk.turnEntryId).toBe("c_000042");
});

test("work that was already running when the plugin was reloaded saves nothing, and says so", async () => {
  const { rt, store, onDisk } = await setup();
  await store.saveAgent("s");
  const before = await onDisk();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  // A job of the old instance is in its queue across the reload.
  const job = store.run("s", async () => {
    await gate;
    store.require("s").agent.readCursor = "c_000001";
    await store.saveAgent("s");
  });
  rt.dispose();
  release();
  // Not a silent no-op: a caller that was mid-way must not think its change was kept.
  await expect(job).rejects.toBeInstanceOf(StoreClosedError);
  expect(await onDisk()).toEqual(before);
  for (const write of [
    () => store.saveTasks("s"),
    () => store.saveExchanges("s"),
    () => store.append("s", { kind: "notice", level: "info", text: "late" }),
    () => store.writeFileText("s", "state", "late"),
  ])
    await expect(write()).rejects.toBeInstanceOf(StoreClosedError);
  const chat = await readFile(join(rt.store.dir("s"), "chat.jsonl"), "utf8");
  expect(chat).not.toContain("late");
});

test("a late thread failure or a new thread reaches nothing on the old instance", async () => {
  const { rt } = await setup();
  rt.store.bindings.threads.thr_bound = { agent: "s", by: "user" } as never;
  rt.dispose();
  expect(
    await onThreadFailed(rt, { id: "thr_bound", originPluginId: null } as never, "boom"),
  ).toEqual([]);
  expect(
    await onThreadCreated(rt, {
      id: "thr_new",
      projectId: "proj_personal",
      parentThreadId: "thr_bound",
    } as never),
  ).toBe(false);
  await bindingGone(rt, "thr_bound");
  expect(rt.store.bindings.threads.thr_bound).toBeDefined();
});

test("before a reload the same event does save", async () => {
  const { rt, store, onDisk } = await setup();
  await userTurn(store, "s", "hello");
  await store.saveAgent("s");
  expect((await onDisk()).frontDesk.turnEntryId).not.toBeNull();
  rt.onThreadSettled({ id: "thr_fd" } as never);
  await store.run("s", async () => undefined);
  expect((await onDisk()).frontDesk.turnEntryId).toBeNull();
});
