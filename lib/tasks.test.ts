import { describe, expect, test } from "bun:test";
import type { Runtime } from "./runtime.ts";
import { archiveCheck, conversationLanguage, detectLanguage } from "./tasks.ts";

function fakeRt(opts: { env: Record<string, unknown>; git: () => Promise<unknown> }): Runtime {
  return {
    sdk: {
      threads: { get: async () => ({ id: "thr_w", environmentId: "env_1" }) },
      environments: { get: async () => opts.env },
      plugins: { callRpc: opts.git },
    },
  } as unknown as Runtime;
}

const worktree = {
  workspaceProvisionType: "managed-worktree",
  isWorktree: true,
  managed: true,
  path: "/wt",
};

describe("archiveCheck", () => {
  test("not a worktree → may archive", async () => {
    const rt = fakeRt({
      env: { workspaceProvisionType: "personal", isWorktree: false, managed: false, path: "/p" },
      git: async () => {
        throw new Error("unused");
      },
    });
    expect(await archiveCheck(rt, "thr_w")).toEqual({ ok: true });
  });
  test("git plugin disabled → fails closed", async () => {
    const rt = fakeRt({
      env: worktree,
      git: async () => {
        throw Object.assign(new Error("plugin not running"), { status: 503 });
      },
    });
    expect(await archiveCheck(rt, "thr_w")).toEqual({
      ok: false,
      reason: "could not verify git status",
      path: "/wt",
    });
  });
  test("uncommitted changes → kept", async () => {
    const rt = fakeRt({
      env: worktree,
      git: async () => ({ outcome: "available", workspace: { workingTree: { fileCount: 2 } } }),
    });
    expect(await archiveCheck(rt, "thr_w")).toEqual({
      ok: false,
      reason: "uncommitted changes",
      path: "/wt",
    });
  });
  test("clean worktree → may archive", async () => {
    const rt = fakeRt({
      env: worktree,
      git: async () => ({ outcome: "available", workspace: { workingTree: { fileCount: 0 } } }),
    });
    expect(await archiveCheck(rt, "thr_w")).toEqual({ ok: true });
  });
  test("other outcome → fails closed", async () => {
    const rt = fakeRt({ env: worktree, git: async () => ({ outcome: "unavailable" }) });
    expect((await archiveCheck(rt, "thr_w")).ok).toBe(false);
  });
});

test("detectLanguage", () => {
  expect(detectLanguage("Привет")).toBe("Russian");
  expect(detectLanguage("hola, qué tal")).toBe("Spanish");
  expect(detectLanguage("hello")).toBe("English");
});

test("conversationLanguage: the majority of recent messages, not the latest", () => {
  const ru = ["внеси траты", "по категориям", "да"];
  expect(conversationLanguage([...ru, "BudgetApp redot"], "")).toBe("Russian");
  expect(conversationLanguage([...ru, "", "🙂", "12.50"], "")).toBe("Russian");
  expect(conversationLanguage(["hello there", "please add", "внеси"], "")).toBe("English");
  // A tie goes to the latest decisive message.
  expect(conversationLanguage(["hello", "привет"], "")).toBe("Russian");
  // No text at all: the fallback decides.
  expect(conversationLanguage(["", "1"], "Сделай отчёт")).toBe("Russian");
  expect(conversationLanguage([], "make a report")).toBe("English");
});
