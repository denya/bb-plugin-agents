import { describe, expect, test } from "bun:test";
import type { Runtime } from "./runtime.ts";
import {
  agentLanguage,
  archiveCheck,
  conversationLanguage,
  detectLanguage,
  languageOf,
} from "./tasks.ts";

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

test("languageOf: Russian, Spanish, English, and no signal", () => {
  expect(languageOf("Добавь расход")).toBe("Russian");
  expect(languageOf("Taxi это расход")).toBe("Russian");
  expect(languageOf("puedes revisar la factura de mañana")).toBe("Spanish");
  expect(languageOf("vale, gracias")).toBe("Spanish");
  expect(languageOf("¿Cuánto falta?")).toBe("Spanish");
  expect(languageOf("please check the balance")).toBe("English");
  expect(languageOf("what is left on my card")).toBe("English");
  expect(languageOf("BudgetApp redot")).toBeNull();
  expect(languageOf("Bank credit card")).toBeNull();
  expect(languageOf("ok")).toBeNull();
  expect(languageOf("12.50 🙂")).toBeNull();
});

test("conversationLanguage: a chat of no-signal words falls back to the identity, not English", () => {
  expect(conversationLanguage(["BudgetApp redot", "Bank credit"], "# Budget\nЯ веду финансы")).toBe(
    "Russian",
  );
  expect(conversationLanguage(["BudgetApp redot"], "Soy tu asistente para las facturas")).toBe(
    "Spanish",
  );
  expect(conversationLanguage(["vale", "gracias", "please"], "")).toBe("Spanish");
});

describe("agentLanguage", () => {
  const u = (text: string, sender = "user") => ({ kind: "user", text, sender: { kind: sender } });
  const rtWith = (entries: unknown[], identity: string) =>
    ({ store: { view: () => entries }, identityOf: () => identity }) as unknown as Parameters<
      typeof agentLanguage
    >[0];

  test("the user's messages decide", () => {
    expect(agentLanguage(rtWith([u("hola, qué tal")], "# A\nЯ помощник"), "s", "Parse")).toBe(
      "Spanish",
    );
  });

  test("a bare brand name from the user keeps the identity's language", () => {
    expect(agentLanguage(rtWith([u("BudgetApp redot")], "# A\nЯ помощник"), "s", "Parse it")).toBe(
      "Russian",
    );
  });

  test("no message of the user's own: the identity beats another agent's English", () => {
    const entries = [u("Please check the balance", "agent")];
    expect(agentLanguage(rtWith(entries, "# A\nЯ помощник"), "s", "Check")).toBe("Russian");
    expect(agentLanguage(rtWith(entries, ""), "s", "Check")).toBe("English");
  });
});
