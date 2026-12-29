import { expect, test } from "bun:test";
import { defineCli } from "@get-bb/plugin-sdk";
import { type CaseWorld, caseWorld, HANDLE } from "./caseFakes.ts";
import { keyFor } from "./caseJournal.ts";
import { moreCommands } from "./cliMore.ts";

const held = "Unconfirmed outcome. Check the case before retrying.";
const mismatch = "No matching unconfirmed update. Check the first pending update ID.";
const busy = "An update is being delivered now. Try again after it ends.";

function commands(w: CaseWorld) {
  const cli = defineCli({ name: "agents", summary: "t", commands: moreCommands(w.rt, (s) => s) });
  const run = (args: string[], threadId?: string) =>
    cli.run(["routine", ...args, "--json"], {
      signal: new AbortController().signal,
      ...(threadId ? { threadId } : {}),
    } as never);
  const retry = (id: string, thread = "thr_next", threadId?: string, slug = "s") =>
    run(["case-bind", slug, "case-0001", "--thread", thread, "--retry-unconfirmed", id], threadId);
  return { run, retry };
}

async function silent() {
  const w = await caseWorld();
  w.add("thr_old");
  w.work("thr_next");
  w.on.send = "silent";
  await w.save(["thr_old"]);
  await w.drive();
  expect(w.state().flight?.phase).toBe("queued");
  return w;
}

async function uncertain() {
  const w = await silent();
  w.later();
  await w.drive();
  expect(w.state().hold).toBe(held);
  expect(w.state().flight).toBeUndefined();
  w.threads.get("thr_old")!.archivedAt = 1;
  w.on.send = "answer";
  return w;
}

test("[S2] red the terminal retries the inspected head on the chosen work with its queue intact", async () => {
  const w = await uncertain();
  await w.save(["thr_next"]);
  const { run, retry } = commands(w);
  const [row] = JSON.parse((await run(["cases", "s"])).stdout!);
  expect(row).toMatchObject({ pending: 2, sending: false, reason: held });
  const before = w.state();
  const id = row.updates[0].id;
  const result = await retry(id);
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout!)).toMatchObject({
    key: w.key(),
    thread: "thr_next",
    pending: 2,
  });
  expect(w.state().hold).toBeUndefined();
  expect(w.state()).toMatchObject({
    root: "thr_next",
    work: { slug: "w" },
    done: [],
    pending: before.pending,
  });
  const key = w.key();
  expect(w.journal((j) => j.roots)).toEqual({ [keyFor("project", "thr_next")]: key });
  expect(w.sends).toHaveLength(1);
  expect((await retry(id)).stderr?.trim()).toBe(mismatch);
  w.restart();
  await w.drive();
  await w.drive();
  expect(w.sends.map((s) => s.thread)).toEqual(["thr_old", "thr_next"]);
  expect(w.sends[1]!.text).toContain("fact-1");
  expect(w.state().done).toEqual([id]);
  expect(w.state().pending).toEqual(before.pending.slice(1));
});

test("[S2] red retry requires the full head id and the exact hold, even when a later update waits", async () => {
  const w = await uncertain();
  await w.save(["thr_next"]);
  const { retry } = commands(w);
  const [first, second] = w.state().pending;
  const before = w.journal((j) => j);
  for (const id of [first!.id.slice(0, 12), second!.id]) {
    expect((await retry(id)).stderr?.trim()).toBe(mismatch);
    expect(w.journal((j) => j)).toEqual(before);
  }
  const key = w.key();
  for (const hold of [`${held} More.`, "Account changed. Confirm the case binding.", undefined]) {
    w.journal((j) => {
      if (hold) j.cases[key]!.hold = hold;
      else delete j.cases[key]!.hold;
    });
    const snapshot = w.journal((j) => j);
    expect((await retry(first!.id)).stderr?.trim()).toBe(mismatch);
    expect(w.journal((j) => j)).toEqual(snapshot);
  }
});

test("[S2] red retry checks caller, ownership and destination before clearing anything", async () => {
  const w = await uncertain();
  const { retry } = commands(w);
  const id = w.state().pending[0]!.id;
  const before = w.journal((j) => j);
  for (const caller of ["thr_run", "thr_next", "thr_old"]) {
    expect((await retry(id, "thr_next", caller)).stderr?.trim()).toBe(
      "Retry an unconfirmed update from your terminal only.",
    );
  }
  expect((await retry(id, "thr_next", undefined, "w")).stderr?.trim()).toBe(
    "This agent has no such case.",
  );
  expect((await retry(id, "thr_old")).stderr?.trim()).toBe("Not bound: the thread is archived.");
  expect(w.journal((j) => j)).toEqual(before);
  expect(w.sends).toHaveLength(1);
});

test("[S2] red retry refuses a flight, a live lease and a changed generation during validation", async () => {
  const w = await silent();
  const { retry } = commands(w);
  const id = w.state().pending[0]!.id;
  const sending = w.state();
  expect((await retry(id)).stderr?.trim()).toBe(busy);
  expect(w.state()).toEqual(sending);
  w.later();
  await w.drive();
  const key = w.key();
  w.journal((j) => {
    j.cases[key]!.lease = { token: "other", until: Date.now() + 60000 };
  });
  expect((await retry(id)).stderr?.trim()).toBe(busy);
  w.journal((j) => delete j.cases[key]!.lease);
  const before = w.state();
  const get = w.rt.sdk.threads.get;
  let changed = false;
  w.rt.sdk.threads.get = async (args) => {
    if (!changed) {
      changed = true;
      w.journal((j) => j.cases[key]!.generation++);
    }
    return get(args);
  };
  expect((await retry(id)).stderr?.trim()).toBe(mismatch);
  expect(w.state()).toEqual({ ...before, generation: before.generation + 1 });
});

test("[S2] red an older hold without handles requires the usual username and accepts its journal key", async () => {
  const w = await uncertain();
  const key = w.key();
  w.journal((j) => {
    const c = j.cases[key]!;
    delete c.caseKey;
    delete c.handles;
    delete c.candidates;
    delete c.from;
  });
  const { run } = commands(w);
  const args = [
    "case-bind",
    "s",
    key.slice(0, 12),
    "--thread",
    "thr_next",
    "--retry-unconfirmed",
    w.state().pending[0]!.id,
  ];
  expect((await run(args)).stderr?.trim()).toBe("Name the client: --username.");
  expect(w.state().hold).toBe(held);
  expect((await run([...args, "--username", HANDLE])).exitCode).toBe(0);
  expect(w.state().hold).toBeUndefined();
  expect(w.state().root).toBe("thr_next");
});

test("[S2] keep plain bind, release, another handover and the sweep cannot retry an uncertain send", async () => {
  const w = await uncertain();
  const { run } = commands(w);
  await w.save(["thr_next"]);
  const before = w.state();
  for (const args of [
    ["case-bind", "s", "case-0001", "--thread", "thr_next"],
    ["case-release", "s", "case-0001", "--reason", "handled"],
  ]) {
    expect((await run(args)).stderr?.trim()).toBe(held);
  }
  w.restart();
  w.later();
  await w.drive();
  expect(w.state()).toMatchObject({
    hold: held,
    root: "thr_old",
    pending: before.pending,
    done: [],
  });
  expect(w.sends).toHaveLength(1);
});

test("[S2] keep ordinary case-bind works without an acknowledgement on a normal ambiguity", async () => {
  const w = await caseWorld();
  w.add("thr_left");
  w.add("thr_right");
  await w.save(["thr_left", "thr_right"]);
  const { run } = commands(w);
  expect((await run(["case-bind", "s", "case-0001", "--thread", "thr_right"])).exitCode).toBe(0);
  expect(w.state().hold).toBeUndefined();
  await w.drive();
  expect(w.sends.map((s) => s.thread)).toEqual(["thr_right"]);
});

test("[S2] red an unconfirmed work revision retries on the same thread only after acknowledgement", async () => {
  const w = await caseWorld();
  const task = w.work("thr_next");
  w.on.send = "silent";
  await w.save(["thr_next"]);
  await w.drive();
  task.state = "failed";
  w.later();
  await w.drive();
  expect(w.state().hold).toBe(held);
  const id = w.state().pending[0]!.id;
  const { retry } = commands(w);
  expect((await retry(id)).exitCode).toBe(0);
  expect(w.state().hold).toBeUndefined();
  expect(w.sends).toHaveLength(1);
  w.on.send = "answer";
  await w.drive();
  await w.drive();
  expect(w.sends.map((s) => s.thread)).toEqual(["thr_next", "thr_next"]);
  expect(task.revision).toBe(3);
  expect(w.state()).toMatchObject({ pending: [], done: [id] });
});
