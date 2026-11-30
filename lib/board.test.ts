import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBoard, columnOf, devDir, parseBacklog, parseDone, taskCards } from "./board.ts";
import type { Task } from "./types.ts";

const BACKLOG = `# Backlog

## P0 — blocks

### B-101 Ship the thing
- Priority: P0 · Status: queued (Forge task "x")

## P1 — next

### B-102 Off-section priority
- Priority: P3 · Status: open · Date: 2026-11-30

### B-103 Waiting on the owner
- Priority: P1 · Status: waiting for Ana

### B-104 Being built
- Priority: P1 · Status: in progress (thr_testowner)

### B-105 No status line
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

describe("parseBacklog", () => {
  const owners = new Map([["thr_testowner", "Forge"]]);
  const cards = parseBacklog(BACKLOG, owners, ["Forge"]);
  const by = (key: string) => cards.find((c) => c.key === key);

  test("one card per heading, duplicates kept apart", () => {
    expect(cards.length).toBe(9);
    expect(by("B-105#4")?.title).toBe("No status line");
    expect(by("B-105#5")?.title).toBe("Duplicate id");
  });
  test("the entry's own priority wins over its section", () => {
    expect(by("B-102#1")?.priority).toBe("P3");
    expect(by("B-102#1")?.column).toBe("backlog");
    expect(by("B-106#6")?.priority).toBe("P1");
    expect(by("B-105#4")?.priority).toBe("P1");
  });
  test("columns", () => {
    expect(by("B-101#0")?.column).toBe("next");
    expect(by("B-103#2")?.column).toBe("waiting");
    expect(by("B-104#3")?.column).toBe("progress");
    expect(by("B-105#4")?.column).toBe("next");
    expect(by("B-105#5")?.column).toBe("backlog");
    expect(by("B-106#6")?.column).toBe("done");
    expect(by("B-107#7")?.column).toBe("next");
    expect(by("B-108#8")?.badge).toBe("waits on BB");
  });
  test("owner from the status only: a task thread or «<agent> task»", () => {
    expect(
      parseBacklog("### B-1 X\n- Status: open\n- Source: thr_testowner\n", owners)[0]?.owner,
    ).toBeNull();
    expect(by("B-104#3")?.owner).toBe("Forge");
    expect(by("B-101#0")?.owner).toBe("Forge");
    expect(by("B-102#1")?.owner).toBeNull();
  });
});

describe("columnOf", () => {
  test("the owner before open", () => {
    expect(columnOf("open; needs Ana's list", "P0").column).toBe("waiting");
    expect(columnOf("fixed and reloaded; why stays open", "P1").column).toBe("next");
    expect(columnOf("not landed; parked on a branch", "P3").badge).toBe("parked");
    expect(columnOf("waiting for BB maintainers (PR #1)", "P1").column).toBe("backlog");
    expect(columnOf("waiting for merge", "P1").column).toBe("next");
  });
});

describe("parseDone", () => {
  test("recent shipped entries with their tag", () => {
    const md = `# Shipped\n\n### S-2 New\n- Commits: \`a\` · tag \`v0.3.1\` · Date: 2026-11-30\n\n### S-1 Old\n- Date: 2026-11-01\n`;
    const cards = parseDone(md, new Date("2026-11-30T12:00:00Z"));
    expect(cards.map((c) => c.id)).toEqual(["S-2"]);
    expect(cards[0]?.status).toBe("shipped · v0.3.1");
  });
});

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
    ...over,
  } as Task;
}

describe("taskCards", () => {
  const now = new Date("2026-11-30T12:00:00Z");
  test("open, waiting and recently finished", () => {
    const cards = taskCards(
      [
        {
          slug: "lead",
          name: "Lead",
          tasks: [
            task({ ref: "t_a" }),
            task({
              ref: "t_b",
              state: "needs_you",
              needsYou: { type: "question", text: "Which one?" } as Task["needsYou"],
            }),
            task({ ref: "t_c", state: "done", finishedAt: "2026-11-30T11:00:00.000Z" }),
            task({ ref: "t_r", state: "review", finishedAt: "2026-11-30T11:30:00.000Z" }),
            task({ ref: "t_d", state: "done", finishedAt: "2026-11-28T11:00:00.000Z" }),
          ],
        },
      ],
      now,
    );
    expect(cards.map((c) => [c.id, c.column])).toEqual([
      ["t_a", "progress"],
      ["t_b", "waiting"],
      ["t_r", "waiting"],
      ["t_c", "done"],
    ]);
    expect(cards[1]?.status).toBe("Which one?");
  });
});

describe("devDir and buildBoard", () => {
  test("a worktree finds the main checkout's .dev", () => {
    const root = mkdtempSync(join(tmpdir(), "board-"));
    const repo = join(root, "repo");
    mkdirSync(join(repo, ".dev"), { recursive: true });
    mkdirSync(join(repo, ".git", "worktrees", "wt"), { recursive: true });
    writeFileSync(join(repo, ".dev", "backlog.md"), BACKLOG);
    const wt = join(root, "wt");
    mkdirSync(wt);
    writeFileSync(join(wt, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "wt")}\n`);
    expect(devDir(wt)).toBe(join(repo, ".dev"));
    expect(devDir(repo)).toBe(join(repo, ".dev"));
    expect(devDir(null)).toBeNull();
    const board = buildBoard(devDir(wt), []);
    expect(board.backlog).toBe(true);
    expect(board.cards.length).toBe(9);
    expect(board.cards[0]?.column).toBe("backlog");
  });
  test("no backlog: the agents' work only", () => {
    const board = buildBoard(null, []);
    expect(board.backlog).toBe(false);
    expect(board.cards).toEqual([]);
  });
});
