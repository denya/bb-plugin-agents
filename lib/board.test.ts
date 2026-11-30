import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentTasks,
  type BuildInput,
  buildBoard,
  columnOf,
  devDir,
  type ThreadInfo,
  threadIdsFor,
  withAnswer,
} from "./board.ts";
import { backlogProblem, checkConfigs, defaultConfigs } from "./boardConfig.ts";
import type { Task } from "./types.ts";

const BACKLOG = `# Backlog

## P0 — blocks

### B-101 Ship the thing
- Priority: P0 · Status: queued (Builder task "x")

## P1 — next

### B-102 Off-section priority
- Priority: P3 · Status: open · Date: 2026-11-30

### B-103 Waiting on the owner
- Priority: P1 · Status: waiting for Ana
- Waiting: Boss
- Thread: thr_waiter
- Ask: Let the money agent write on its own?
- Why you: An outside action on your money.
- Options: Да / Нет

### B-104 Being built
- Priority: P1 · Status: in progress (thr_builds)

### B-105 No status line
- Owner: Painter
- Source: somewhere

### B-105 Duplicate id
- Source: elsewhere
- Priority: P2 · Status: open

## P3 — someday

### B-106 Merged already
- Priority: P1 step 1, P2 step 2 · Status: merged \`abc\`, released

### B-107 Partly merged
- Priority: P1 · Status: (a1) merged; (a2) open

### B-108 Core
- Priority: P3 · Status: waiting for BB core
`;

const NOW = new Date("2026-11-30T12:00:00Z");
const ALL = [
  { slug: "boss", name: "Boss" },
  { slug: "builder", name: "Builder" },
  { slug: "painter", name: "Painter" },
];

function task(over: Partial<Task>): Task {
  return {
    ref: "t_1",
    title: "Work",
    state: "running",
    threadId: "thr_x",
    createdAt: "2026-11-30T10:00:00.000Z",
    startedAt: "2026-11-30T10:00:00.000Z",
    finishedAt: null,
    needsYou: null,
    result: null,
    ...over,
  } as Task;
}

function build(over: Partial<BuildInput> = {}) {
  return buildBoard({
    board: {
      id: "p",
      name: "P",
      backlogPath: null,
      lead: "boss",
      builder: "builder",
      designer: "painter",
    },
    boards: [{ id: "p", name: "P" }],
    backlogMd: BACKLOG,
    doneMd: null,
    backlogAt: null,
    agents: [],
    all: ALL,
    threads: new Map(),
    now: NOW,
    ...over,
  });
}

describe("backlog cards", () => {
  const view = build();
  const by = (key: string) => view.cards.find((c) => c.key === key);

  test("one card per heading, duplicates kept apart", () => {
    expect(view.cards.length).toBe(9);
    expect(by("B-105#4")?.title).toBe("No status line");
    expect(by("B-105#5")?.title).toBe("Duplicate id");
  });
  test("the entry's own priority wins over its section", () => {
    expect(by("B-102#1")?.priority).toBe("P3");
    expect(by("B-106#6")?.priority).toBe("P1");
    expect(by("B-105#4")?.priority).toBe("P1");
  });
  test("columns", () => {
    expect(by("B-101#0")?.column).toBe("next");
    expect(by("B-103#2")?.column).toBe("waiting");
    expect(by("B-104#3")?.column).toBe("progress");
    expect(by("B-105#5")?.column).toBe("backlog");
    expect(by("B-106#6")?.column).toBe("done");
    expect(by("B-107#7")?.column).toBe("next");
    expect(by("B-108#8")?.badge).toBe("waits on BB");
  });
  test("a decision says who waits, what, why, and where the answer goes", () => {
    const ask = by("B-103#2")?.ask;
    expect(ask?.who).toBe("Boss");
    expect(ask?.whoSlug).toBe("boss");
    expect(ask?.threadId).toBe("thr_waiter");
    expect(ask?.question).toBe("Let the money agent write on its own?");
    expect(ask?.whyYou).toBe("An outside action on your money.");
    expect(ask?.options).toEqual(["Да", "Нет"]);
    expect(ask?.target).toBe("chat");
  });
  test("Next: who picks it up and in what order", () => {
    const next = view.cards.filter((c) => c.column === "next");
    expect(next.map((c) => [c.id, c.pick?.order, c.pick?.agent])).toEqual([
      ["B-101", 1, "Builder"],
      ["B-105", 2, "Painter"],
      ["B-107", 3, "Builder"],
    ]);
  });
  test("every card opens something: its thread or the owning agent's chat", () => {
    expect(by("B-104#3")?.openThread).toBe("thr_builds");
    expect(by("B-102#1")?.openThread).toBeNull();
    expect(by("B-102#1")?.openAgent).toBe("boss");
    expect(by("B-105#4")?.openAgent).toBe("painter");
  });
  test("in progress: the worker's thread state; a stale one is stuck", () => {
    const old = NOW.getTime() - 3 * 3_600_000;
    const threads = new Map<string, ThreadInfo>([
      ["thr_builds", { status: "idle", updatedAt: old, pending: false }],
    ]);
    const c = build({ threads }).cards.find((x) => x.key === "B-104#3");
    expect(c?.workers[0]?.state).toBe("stuck");
    expect(c?.badge).toBe("stuck");
    const live = new Map<string, ThreadInfo>([
      ["thr_builds", { status: "active", updatedAt: NOW.getTime(), pending: false }],
    ]);
    const running = build({ threads: live }).cards.find((x) => x.key === "B-104#3");
    expect(running?.workers[0]?.state).toBe("running");
  });
  test("an answered decision leaves Waiting", () => {
    const md = withAnswer(BACKLOG, "B-103", 2, "Да", NOW);
    expect(md).toContain("- Answer (Board, 2026-11-30 12:00 UTC): Да\n\n### B-104");
    const c = build({ backlogMd: md }).cards.find((x) => x.key === "B-103#2");
    expect(c?.column).toBe("next");
    expect(c?.badge).toBe("answered");
    expect(withAnswer(BACKLOG, "B-103", 3, "x", NOW)).toBeNull();
  });
});

describe("columnOf", () => {
  test("the person before open", () => {
    expect(columnOf("open; needs Ana's list", "P0").column).toBe("waiting");
    expect(columnOf("fixed and reloaded; why stays open", "P1").column).toBe("next");
    expect(columnOf("not landed; parked on a branch", "P3").badge).toBe("parked");
    expect(columnOf("waiting for BB maintainers (PR #1)", "P1").column).toBe("backlog");
    expect(columnOf("waiting for merge", "P1").column).toBe("next");
  });
});

describe("live tasks", () => {
  const agents: AgentTasks[] = [
    {
      slug: "builder",
      name: "Builder",
      tasks: [
        task({ ref: "t_a", title: "B-104 build it" }),
        task({
          ref: "t_b",
          threadId: "thr_b",
          state: "needs_you",
          needsYou: { type: "question", text: "Which one?", interactionId: null },
        }),
        task({
          ref: "t_r",
          threadId: "thr_r",
          state: "review",
          finishedAt: "2026-11-30T11:30:00.000Z",
        }),
        task({
          ref: "t_c",
          threadId: "thr_c",
          state: "done",
          finishedAt: "2026-11-30T11:00:00.000Z",
        }),
        task({
          ref: "t_d",
          threadId: "thr_d",
          state: "done",
          finishedAt: "2026-11-28T11:00:00.000Z",
        }),
      ],
    },
  ];
  const view = build({ agents });
  const card = (id: string) => view.cards.find((c) => c.id === id);

  test("open, waiting and recently finished", () => {
    expect(card("t_a")?.column).toBe("progress");
    expect(card("t_b")?.column).toBe("waiting");
    expect(card("t_r")?.column).toBe("waiting");
    expect(card("t_c")?.column).toBe("done");
    expect(card("t_d")).toBeUndefined();
  });
  test("a worker's question is answered into its thread", () => {
    const ask = card("t_b")?.ask;
    expect(ask?.question).toBe("Which one?");
    expect(ask?.target).toBe("thread");
    expect(ask?.options).toEqual(["Да", "Нет"]);
    expect(card("t_b")?.openThread).toBe("thr_b");
  });
  test("a backlog item lists the task that names it as its worker", () => {
    const c = view.cards.find((x) => x.key === "B-104#3");
    expect(c?.workers.map((w) => w.ref)).toEqual(["t_a", null]);
  });
  test("the loop: what the builder is on and what it delivered last", () => {
    expect(view.loop.builder?.now?.title).toBe("B-104 build it");
    expect(view.loop.builder?.last?.title).toBe("Work");
    expect(view.loop.designer?.now).toBeNull();
    expect(view.loop.next).toBe(3);
  });
  test("thread ids to look up", () => {
    expect(threadIdsFor(BACKLOG, agents).sort()).toEqual(
      ["thr_builds", "thr_waiter", "thr_x", "thr_b", "thr_r"].sort(),
    );
  });
});

describe("devDir and configs", () => {
  const root = mkdtempSync(join(tmpdir(), "board-"));
  const repo = join(root, "repo");
  mkdirSync(join(repo, ".dev"), { recursive: true });
  mkdirSync(join(repo, ".git", "worktrees", "wt"), { recursive: true });
  writeFileSync(join(repo, ".dev", "backlog.md"), BACKLOG);
  const wt = join(root, "wt");
  mkdirSync(wt);
  writeFileSync(join(wt, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "wt")}\n`);

  test("a worktree finds the main checkout's .dev", () => {
    expect(devDir(wt)).toBe(join(repo, ".dev"));
    expect(devDir(repo)).toBe(join(repo, ".dev"));
    expect(devDir(null)).toBeNull();
  });
  test("defaults: the plugin's own board when it has a backlog, and all agents", () => {
    const d = defaultConfigs(join(repo, ".dev"), ["forge", "lead", "money"], "Plugin");
    expect(d.map((b) => b.id)).toEqual(["plugin", "all"]);
    expect(d[0]?.agents).toEqual(["lead", "forge"]);
    expect(d[0]?.designer).toBeNull();
    expect(defaultConfigs(null, [], "Plugin").map((b) => b.id)).toEqual(["all"]);
  });
  test("a backlog path must be an absolute .md file", () => {
    const none = { agents: [], lead: null, builder: null, designer: null, backlog: null };
    expect(backlogProblem(join(repo, ".dev", "backlog.md"))).toBeNull();
    expect(backlogProblem("backlog.md")).toContain("absolute");
    expect(backlogProblem(join(repo, "nope.md"))).toContain("No file");
    expect(() =>
      checkConfigs([
        { id: "a", name: "A", ...none },
        { id: "a", name: "B", ...none },
      ]),
    ).toThrow("share");
  });
});
