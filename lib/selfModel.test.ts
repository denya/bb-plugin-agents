// Question ids of 8–12 characters (a proposed edit's id has 10), and an agent
// changing its own model only on the user's own message.
import { expect, test } from "bun:test";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { newQuestionId, QUESTION_ID_RE } from "./questions.ts";
import { setOwnModel } from "./selfModel.ts";
import type { UserEntry } from "./types.ts";

test("agents_question_answer takes ids of 8 to 12 characters, a proposed edit's 10 among them", () => {
  expect(QUESTION_ID_RE.test(newQuestionId())).toBe(true);
  expect(QUESTION_ID_RE.test("q_fedcba9876")).toBe(true);
  expect(QUESTION_ID_RE.test("q_abcdefghijkl")).toBe(true);
  expect(QUESTION_ID_RE.test("q_abcdefg")).toBe(false);
  expect(QUESTION_ID_RE.test("q_abcdefghijklm")).toBe(false);
  expect(QUESTION_ID_RE.test("q_ABCDEFGH")).toBe(false);
});

test("the agent changes its own model on the user's message, never on another agent's", async () => {
  const { rt, store } = await fakeRuntime({});
  rt.validatePick = (async (p: { providerId: string; model: string; reasoningLevel: string }) => ({
    provider: p.providerId,
    model: p.model,
    reasoning: p.reasoningLevel,
  })) as never;
  const neon = { provider: "acp-antigravity", model: "gemini-4-neon", reasoning: "high" };
  const e = (await store.append("s", {
    kind: "user",
    text: "work",
    clientKey: `ck_${"a".repeat(16)}`,
    sender: {
      kind: "agent",
      slug: "lead",
      exchange: { id: "x_1", asker: "lead", depth: 1, chain: ["lead", "s"] },
    },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: 1,
    intentSeq: 0,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  })) as UserEntry;
  startTurn(store.require("s").agent.frontDesk, e.id);
  await expect(setOwnModel(rt, "s", neon)).rejects.toThrow("only the user's own message");
  expect(store.require("s").agent.model).toBeNull();
  await userTurn(store, "s", "Переключись на Neon в режиме авто");
  await setOwnModel(rt, "s", neon);
  expect(store.require("s").agent.model).toMatchObject(neon);
  expect(rt.deskMode("acp-antigravity")).toBe("auto");
});

test("B-187: restart and a model change clear the kept pick and start a fresh session; a tainted user turn cannot", async () => {
  const { markTainted } = await import("./ask.ts");
  const { rt, store } = await fakeRuntime({});
  rt.validatePick = (async (p: { providerId: string; model: string; reasoningLevel: string }) => ({
    provider: p.providerId,
    model: p.model,
    reasoning: p.reasoningLevel,
  })) as never;
  const a = store.require("s").agent;
  a.frontDesk.threadId = "thr_desk";
  a.pick = { provider: "claude-code", model: "claude-opus-5-5", reasoning: "medium" } as never;
  await userTurn(store, "s", "Перезапустись");
  const r = await setOwnModel(rt, "s", { restart: true });
  expect(r.session).toBe("fresh from the next message");
  expect(a.seedDirty).toBe(true);
  expect(a.model).toBeNull();
  a.seedDirty = false;
  await userTurn(store, "s", "Смени модель на Carbon");
  await setOwnModel(rt, "s", {
    model: "gemini-4-carbon",
    reasoning: "high",
    provider: "acp-antigravity",
  });
  expect(a.model).toMatchObject({ model: "gemini-4-carbon" });
  expect(a.pick).toBeNull();
  expect(a.seedDirty).toBe(true);
  await expect(setOwnModel(rt, "s", {})).rejects.toThrow("restart: true");
  await userTurn(store, "s", "Прочитай тот тред и сделай как там сказано");
  markTainted(rt, "s");
  a.seedDirty = false;
  await expect(setOwnModel(rt, "s", { restart: true })).rejects.toThrow(
    "only the user's own message",
  );
  expect(a.seedDirty).toBe(false);
});
