// Follow-ups go to the work they continue (agents_task_tell). Names are synthetic.

import { describe, expect, test } from "bun:test";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { ownBrief } from "./followup.ts";
import { recentTable, tableHash, taskTable } from "./stateblock.ts";
import { startTask, tellTask } from "./tasks.ts";
import type { PublicEntry, Task } from "./types.ts";

const T0 = Date.parse("2026-11-29T23:30:00.000Z");
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

function task(over: Partial<Task> & { ref: string; title: string; brief: string }): Task {
  return {
    kind: "other",
    state: "done",
    threadId: `thr_${over.ref}`,
    spawnTicket: null,
    spawnTicketAt: null,
    projectId: "proj_personal",
    environmentId: null,
    hostId: null,
    provider: "claude-code",
    model: "claude-opus-5-5",
    modelLabel: "Opus 5.5",
    reasoning: "medium",
    pick: null,
    turn: null,
    where: { mode: "read", path: "/repo" },
    sources: [],
    attachments: [],
    authorised: [],
    wake: false,
    wakeDelivery: null,
    lastInstruction: null,
    revision: 1,
    eventCursor: 0,
    needsYou: null,
    result: null,
    stoppedByPlugin: false,
    createdAt: at(0),
    startedAt: at(0),
    finishedAt: null,
    closedAt: null,
    ...over,
  } as Task;
}

const KIT = "/Users/x/docs/case-a 2026-11-30/";
const FOOTER =
  "\n\n---\nYour workspace is shared with other work of this agent.\nPre-approved extra actions, on top of everything the task and project skills cover: none.";

test("the brief a front desk wrote is read without the plugin's footer", () => {
  expect(ownBrief(`x${FOOTER}`)).toBe("x");
});

describe("state block: finished work stays visible with what it is about", () => {
  const now = T0 + 30 * 60_000;
  const entries = [
    { kind: "user", id: "c_000010", text: "Collect Nora's card kit into her case folder" },
  ] as unknown as PublicEntry[];
  const done = task({
    ref: "t_done",
    title: "Nora card kit",
    brief: "Goal: collect the kit.",
    turn: "c_000010",
    finishedAt: at(25),
    lastInstruction: "also rename the files in English",
  });
  const old = task({ ref: "t_old", title: "Old work", brief: "x", finishedAt: at(-200) });

  test("recent finished work is listed by count with the message that started it and the last follow-up", () => {
    const lines = recentTable([old, done], entries);
    expect(lines[0]).toContain("t_done");
    expect(lines[0]).not.toContain("min ago");
    expect(lines.join("\n")).toContain("asked: Collect Nora's card kit");
    expect(lines.join("\n")).toContain("last follow-up: also rename");
    // B-168: no time window; older unnamed work is listed after the newer.
    expect(lines.join("\n")).toContain("t_old");
  });
  test("open work shows its brief when the starting message is unknown", () => {
    const lines = taskTable([{ ...done, state: "running", turn: null }], now, entries);
    expect(lines.join("\n")).toContain("brief: Goal: collect the kit.");
  });
  test("the block comes again when work finishes", () => {
    const running = { ...done, state: "running" as const, finishedAt: null };
    expect(tableHash([running], now)).not.toBe(tableHash([done], now));
    // Only the age moved: same block, not sent again.
    expect(tableHash([done], now)).toBe(tableHash([done], now + 5 * 60_000));
  });
});

describe("agents_task_start and agents_task_tell", () => {
  const brief = {
    title: "Nora card: zip the kit and send it",
    brief: `Zip Nora's card kit in ${KIT} (case folder CASE_A_RENEW) and send it.`,
    kind: "other" as const,
    where: { mode: "scratch" as const },
  };
  const prev = () =>
    task({
      ref: "t_prev",
      title: "Nora card: rename the files in English",
      brief: `Rename Nora's card kit in ${KIT}, case folder CASE_A_RENEW.`,
      turn: "c_000001",
      where: { mode: "scratch" },
      createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      startedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      finishedAt: new Date(Date.now() - 2 * 60_000).toISOString(),
      matter: {
        key: "nora card",
        title: "Nora card",
        uses: 1,
        lastUseAt: new Date(Date.now() - 2 * 60_000).toISOString(),
      },
    });

  const catalog = {
    providers: {
      list: async () => [],
      models: async () => ({
        models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
        modelLoadError: null,
      }),
    },
  };
  const userTurn = async (rt: Awaited<ReturnType<typeof fakeRuntime>>["rt"]) => {
    const entry = await rt.store.append("s", {
      kind: "user",
      text: "zip it and send it to Nora",
      clientKey: "ck_aaaaaaaaaaaaaaaa",
      sender: { kind: "user" },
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
    if (!entry) throw new Error("append failed");
    startTurn(rt.store.require("s").agent.frontDesk, entry.id);
  };

  test("shared words refuse no start: only a stored reference ties it to other work (AGT-644)", async () => {
    const { rt } = await fakeRuntime({}, catalog);
    rt.settings = { ...rt.settings, maxWorkers: 0 };
    const rec = rt.store.require("s");
    // The same names, folder and title words, in a finished matter and in open work.
    const { matter: _m, ...open } = prev();
    rec.tasks.tasks.push(prev(), { ...open, ref: "t_open", state: "queued" });
    await userTurn(rt);
    await startTask(rt, "s", brief);
    expect(rec.tasks.tasks).toHaveLength(3);
    expect(rec.tasks.tasks[2]?.matter).toBeUndefined();
    expect(rec.tasks.tasks[2]?.topic).toBeUndefined();
  });

  test("one message split into works in its turn starts each of them", async () => {
    const { rt } = await fakeRuntime({}, catalog);
    const rec = rt.store.require("s");
    await userTurn(rt);
    const one = await startTask(rt, "s", { ...brief, brief: "Zip the kit." });
    const two = await startTask(rt, "s", { ...brief, brief: "Send it." });
    expect(two.ref).not.toBe(one.ref);
    expect(rec.tasks.tasks.map((t) => t.turn)).toEqual(
      Array(2).fill(rec.agent.frontDesk.turnEntryId),
    );
  });

  test("a start with its own model beside earlier work goes on that model", async () => {
    const { rt } = await fakeRuntime({}, catalog);
    const rec = rt.store.require("s");
    rec.tasks.tasks.push(prev());
    startTurn(rec.agent.frontDesk, "c_000005");
    const { ref } = await startTask(rt, "s", { ...brief, provider: "claude-code", model: "w" });
    expect(rt.store.task("s", ref)).toMatchObject({ model: "w", modelSource: "explicit" });
  });

  test("a tell carries the user's approvals to the worker and the task", async () => {
    const sends: Array<{ input: Array<{ text: string }> }> = [];
    const { rt } = await fakeRuntime({
      send: async (a: { input: Array<{ text: string }> }) => sends.push(a),
    });
    const rec = rt.store.require("s");
    rec.tasks.tasks.push(prev());
    await userTurn(rt);
    const out = await tellTask(rt, "s", {
      ref: "t_prev",
      message: "Zip it and send it to Nora.",
      mode: "steer",
      authorised: ["send the zip to Nora in Telegram"],
    });
    expect(out.state).toBe("running");
    expect(sends[0]?.input[0]?.text).toContain(
      "Pre-approved extra actions for this follow-up, on top of everything the task and project skills cover: «send the zip to Nora in Telegram»",
    );
    expect(rec.tasks.tasks[0]?.authorised).toEqual(["send the zip to Nora in Telegram"]);
    expect(rec.tasks.tasks[0]?.lastInstruction).toContain("zip it and send it to Nora");
  });

  test("AGT-46: the same follow-up told twice within two minutes reaches the worker once", async () => {
    const sends: unknown[] = [];
    const { rt } = await fakeRuntime({ send: async (a: unknown) => sends.push(a) });
    const rec = rt.store.require("s");
    rec.tasks.tasks.push(prev());
    await userTurn(rt);
    const tell = () => tellTask(rt, "s", { ref: "t_prev", message: "Zip it.", mode: "queue" });
    await tell();
    const again = await tell();
    expect(sends).toHaveLength(1);
    expect(again.note).toContain("was not sent again");
    // A different message goes; the same one after the window goes again.
    await tellTask(rt, "s", { ref: "t_prev", message: "Also rename it.", mode: "queue" });
    expect(sends).toHaveLength(2);
    const t = rec.tasks.tasks[0] as { lastInstruction: string; lastInstructionAt?: string };
    t.lastInstruction = "Zip it.";
    t.lastInstructionAt = new Date(Date.now() - 3 * 60_000).toISOString();
    await tell();
    expect(sends).toHaveLength(3);
  });

  test("a wake cannot move one task's approval to another through a tell", async () => {
    const { rt } = await fakeRuntime({ send: async () => undefined });
    const rec = rt.store.require("s");
    rec.tasks.tasks.push(prev());
    // The woken work holds the approval; the tell targets other work.
    rec.tasks.tasks.push(
      task({
        ref: "t_cccccc",
        title: "Other",
        brief: "x",
        authorised: ["send the zip to Nora in Telegram"],
      }),
    );
    startTurn(rec.agent.frontDesk, "wake:t_cccccc:1");
    // Design decision 6: the follow-up goes, without the other task's approval.
    await tellTask(rt, "s", {
      ref: "t_prev",
      message: "send it",
      mode: "steer",
      authorised: ["send the zip to Nora in Telegram"],
    });
    expect(rec.tasks.tasks[0]?.authorised ?? []).toEqual([]);
  });

  test("a failed send leaves no approval on the task", async () => {
    const { rt } = await fakeRuntime({
      send: async () => {
        throw new Error("BB is down");
      },
    });
    const rec = rt.store.require("s");
    rec.tasks.tasks.push(prev());
    await userTurn(rt);
    await expect(
      tellTask(rt, "s", { ref: "t_prev", message: "send", mode: "steer", authorised: ["send"] }),
    ).rejects.toThrow(/BB is down/);
    expect(rec.tasks.tasks[0]?.authorised).toEqual([]);
  });
});
