// Follow-ups go to the work they continue (agents_task_tell), not to new workers.
// The replay keeps the timings and shape of a burst of nine tasks on one
// client; names are synthetic.

import { describe, expect, test } from "bun:test";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { anchors, findFollowupTarget, followupRefusal, ownBrief } from "./followup.ts";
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

/** The burst: [minute created, minute finished, turn, title, brief]. */
const BURST: Array<[number, number, string, string, string]> = [
  [
    0.5,
    6.2,
    "c_37",
    "@nora_q: kit for the photo appointment — form, fee form, case folder",
    "Goal: prepare the document kit for the photo appointment for client Telegram @nora_q. Resolve @nora_q to the case folder CASE_A_RENEW and the Notion card. Fill form A-1 for both family members.",
  ],
  [
    13.5,
    20,
    "c_56",
    "@nora_q: finished card kit in the inbox folder + what is missing",
    `Context: for the family of client Nora (@nora_q) a card kit was built in the case folder CASE_A_RENEW (form A-1 with [TODO] fields). Copy it to ${KIT} and say what is missing.`,
  ],
  [
    23.6,
    28,
    "c_71",
    "Nora card: download fee form 510-020 as PDF and rename the folders",
    `Context: the card kit for the family of Nora (@nora_q) is in ${KIT}, two subfolders. The previous worker filled fee form 510-020 but stopped at the CAPTCHA. Download it as PDF.`,
  ],
  [
    23.8,
    27.5,
    "c_71",
    "Message to Nora: what else is needed for the card",
    "Goal: write a message to client Nora (@nora_q) in Russian about what else is needed for the card of Vera and Tom. Show the text only.",
  ],
  [
    46.7,
    49.4,
    "c_88",
    "Nora card: rename folders and files in English",
    `Goal: rename the card document set of Nora's family (Vera and Tom) in ${KIT} to English names, following case folder CASE_A_RENEW.`,
  ],
  [
    50.1,
    52.6,
    "c_102",
    "Nora card: drop the old cards, ZIP it and send it to Nora",
    `Goal: update Nora's card kit in ${KIT}, zip it and send the zip to Nora in Telegram. Case folder CASE_A_RENEW.`,
  ],
  [
    52.9,
    60,
    "c_109",
    "Nora card: check the ZIP in the chat and the address record question",
    "Context: client Nora (@nora_q). A previous worker reported sending «Nora card docs.zip» to the chat. Check it is there; check whether Vera's address on the old card matches. Case folder CASE_A_RENEW.",
  ],
  [
    54,
    58,
    "c_111",
    "City Zoo: family pass for 2027",
    "Goal: find the price of a family pass to the City Zoo for 2027 and how to buy it online.",
  ],
];

/** Earlier work as it stood when `minute` came: finished or still running. */
function stateAt(list: Task[], minute: number): Task[] {
  return list.map((t) => {
    const fin = t.finishedAt && Date.parse(t.finishedAt) <= T0 + minute * 60_000;
    return { ...t, state: fin ? "done" : "running", finishedAt: fin ? t.finishedAt : null };
  });
}

describe("replay of a burst", () => {
  const built: Task[] = BURST.map(([c, f, turn, title, brief], i) =>
    task({
      ref: `t_b${i}`,
      title,
      brief: `${brief}${FOOTER}`,
      turn,
      createdAt: at(c),
      startedAt: at(c),
      finishedAt: at(f),
      // B-168: finished work is a place to return to only as a named matter.
      matter: { key: `m${i}`, title, uses: 1, lastUseAt: at(f) },
    }),
  );
  const matches = BURST.map(([c, , turn, title, brief], i) => {
    const m = findFollowupTarget(
      stateAt(built.slice(0, i), c),
      { title, brief, kind: "other", where: { mode: "read", path: "/repo" } },
      turn,
      T0 + c * 60_000,
    );
    return m?.task.ref ?? null;
  });

  test("each follow-up on the client's kit is sent to earlier work on it", () => {
    expect(matches[0]).toBeNull();
    for (const i of [1, 2, 4, 5, 6]) expect(matches[i]).not.toBeNull();
    expect(matches[1]).toBe("t_b0");
  });

  test("a new matter in the same evening starts new work", () => {
    expect(matches[7]).toBeNull();
  });

  test("work started by the same message is a split, not a duplicate", () => {
    // t_b3 came with t_b2 (one message): t_b2 is never its target. Earlier work on
    // the same client still is (the message to her continues the kit work).
    expect(matches[3]).not.toBe("t_b2");
  });

  test("the same kind of work for another client is not a follow-up", () => {
    const nora = built[2] as Task;
    const m = findFollowupTarget(
      [nora],
      {
        title: "Lena card: download fee form 510-020 as PDF",
        brief:
          "Context: the card kit for client Lena (@lena_r), case folder CASE_B_RENEW. Fill form A-1 and fee form 510-020, check Notion and Telegram.",
        kind: "other",
        where: { mode: "read", path: "/repo" },
      },
      "c_200",
      T0 + 30 * 60_000,
    );
    expect(m).toBeNull();
  });
});

describe("findFollowupTarget exemptions", () => {
  const prev = task({
    ref: "t_prev",
    title: "Nora card: rename the files in English",
    brief: `Rename Nora's card kit in ${KIT}, case folder CASE_A_RENEW.`,
    turn: "c_1",
    finishedAt: at(10),
    matter: { key: "nora card", title: "Nora card", uses: 1, lastUseAt: at(10) },
  });
  const args = {
    title: "Nora card: zip the kit and send it",
    brief: `Zip Nora's card kit in ${KIT} (case folder CASE_A_RENEW) and send it.`,
    kind: "other",
    where: { mode: "read", path: "/repo" },
  };
  const now = T0 + 12 * 60_000;

  test("matches a finished matter, however long ago (B-168: no time window)", () => {
    expect(findFollowupTarget([prev], args, "c_2", now)?.task.ref).toBe("t_prev");
    expect(findFollowupTarget([prev], args, "c_2", T0 + 30 * 86_400_000)?.task.ref).toBe("t_prev");
  });
  test("finished unnamed work and a closed matter are not targets", () => {
    const { matter: _m, ...unnamed } = prev;
    expect(findFollowupTarget([unnamed as Task], args, "c_2", now)).toBeNull();
    const closed = {
      ...prev,
      matter: { ...(prev.matter as NonNullable<Task["matter"]>), closedAt: at(20) },
    };
    expect(findFollowupTarget([closed], args, "c_2", now)).toBeNull();
  });
  test("not for a judge, a browser task, closed or still-starting work, or other agents' work", () => {
    expect(findFollowupTarget([prev], { ...args, kind: "judge" }, "c_2", now)).toBeNull();
    expect(findFollowupTarget([prev], { ...args, computer: true }, "c_2", now)).toBeNull();
    expect(findFollowupTarget([{ ...prev, state: "closed" }], args, "c_2", now)).toBeNull();
    expect(
      findFollowupTarget([{ ...prev, state: "starting", threadId: null }], args, "c_2", now),
    ).toBeNull();
    const routed = { ...prev, route: { title: "x" } } as unknown as Task;
    expect(findFollowupTarget([routed], args, "c_2", now)).toBeNull();
  });
  test("not for edit work in another project", () => {
    const edit = { ...prev, where: { mode: "edit" as const, projectId: "proj_a" } };
    expect(
      findFollowupTarget(
        [edit],
        { ...args, where: { mode: "edit", projectId: "proj_b" } },
        "c_2",
        now,
      ),
    ).toBeNull();
  });
  test("the agent's usual repo and tools are its topic, not a shared matter", () => {
    const repo = "/Users/x/code/bb-plugin-agents";
    const old = Array.from({ length: 4 }, (_, i) =>
      task({
        ref: `t_old${i}`,
        title: `Agent page fix ${i}`,
        brief: `Repo ${repo}. Gate: bun run check, Neon review, commit on main.`,
        createdAt: at(-600 + i),
        finishedAt: at(-590 + i),
      }),
    );
    const header = task({
      ref: "t_head",
      title: "Agent header buttons: smaller and clearer",
      brief: `Repo ${repo}. Gate: bun run check, Neon review, commit on main. Make the header buttons smaller.`,
      turn: "c_5",
      finishedAt: at(5),
    });
    const sort = {
      title: "Agent list: sort by the last message",
      brief: `Repo ${repo}. Gate: bun run check, Neon review, commit on main. Sort the agent list by latest message.`,
      kind: "code",
      where: { mode: "read", path: repo },
    };
    expect(findFollowupTarget([...old, header], sort, "c_6", now)).toBeNull();
  });
  test("the refusal names the matter key or the open work, and the override", () => {
    const m = findFollowupTarget([prev], args, "c_2", now);
    expect(m).not.toBeNull();
    const text = followupRefusal(m as NonNullable<typeof m>);
    expect(text).toContain('matter: "nora card"');
    expect(text).toContain("separate: true");
    const open = findFollowupTarget([{ ...prev, state: "running" }], args, "c_2", now);
    const openText = followupRefusal(open as NonNullable<typeof open>);
    expect(openText).toContain("t_prev");
    expect(openText).toContain("agents_task_tell");
    expect(openText).toContain("separate: true");
  });
});

test("anchors: handles, names, ids and path ends; not sentence starts or boilerplate", () => {
  const a = anchors(
    `Goal: rename files for client Nora (@nora_q). Read CLAUDE.md first. Folder ${KIT} case CASE_A_RENEW, fee form 510-020.`,
  );
  for (const w of ["@nora_q", "nora", "case_a_renew", "510-020", "2026-11-30"])
    expect([...a].some((x) => x.startsWith(w.slice(0, 6)))).toBe(true);
  expect(a.has("goal")).toBe(false);
  expect(a.has("read")).toBe(false);
  expect(a.has("claude")).toBe(false);
  // A capital at the start of a line is not a name.
  expect(anchors("Some title\nRepo x and Settings").has("repo")).toBe(false);
  expect(anchors("Some title\nRepo x and Settings").has("settin")).toBe(true);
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

  test("a start that repeats recent work is refused with the ref to tell; separate: true starts it", async () => {
    const { rt } = await fakeRuntime({}, catalog);
    rt.settings = { ...rt.settings, maxWorkers: 0 };
    const rec = rt.store.require("s");
    rec.tasks.tasks.push(prev());
    startTurn(rec.agent.frontDesk, "c_000005");
    await expect(startTask(rt, "s", brief)).rejects.toThrow(/matter: "nora card"/);
    expect(rec.tasks.tasks).toHaveLength(1);
    const out = await startTask(rt, "s", { ...brief, separate: true });
    expect(out.state).toBe("queued");
    expect(rec.tasks.tasks).toHaveLength(2);
  });

  test("work started in the same turn is not refused", async () => {
    const { rt } = await fakeRuntime({}, catalog);
    rt.settings = { ...rt.settings, maxWorkers: 0 };
    const rec = rt.store.require("s");
    rec.tasks.tasks.push(prev());
    startTurn(rec.agent.frontDesk, "c_000001");
    expect((await startTask(rt, "s", brief)).state).toBe("queued");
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

  test("a start with files or its own model is not refused: a follow-up cannot carry them", async () => {
    const { rt } = await fakeRuntime({}, catalog);
    rt.settings = { ...rt.settings, maxWorkers: 0 };
    const rec = rt.store.require("s");
    rec.tasks.tasks.push(prev());
    startTurn(rec.agent.frontDesk, "c_000005");
    const out = await startTask(rt, "s", { ...brief, provider: "claude-code", model: "w" });
    expect(out.state).toBe("queued");
  });
});
