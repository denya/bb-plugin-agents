// AGT-519 (D-109): an approval card reaches the user whole: a clean one-line
// summary (no word cut in half, no broken code span) and the full command as
// the card's detail, never cut at 200 or 600 characters.

import { expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import {
  APPROVAL_INLINE_MAX,
  approvalSummary,
  clipWords,
  extractApprovalDetail,
  inlineCode,
} from "./approvalFormat.ts";
import { cardBans } from "./bans.ts";
import { cardAsk } from "./cardAsk.ts";
import { choiceView, readChoiceDetail } from "./choices.ts";
import { drainReturns, setReturnScheduler } from "./exchange.ts";
import { fakeRuntime } from "./fakes.ts";
import { answerQuestion } from "./questionRoute.ts";
import { cardDetail, cardTooLong, describeInteraction } from "./runtime.ts";
import { newAgentJson } from "./store.ts";
import type { Task } from "./types.ts";

const LEAD = "sandbox-lead";
const BUILDER = "sandbox-forge";

const card = (command: string, id = "pint_agt519a") => ({
  id,
  status: "pending",
  origin: { kind: "provider", providerId: "claude-code" },
  payload: {
    kind: "approval",
    subject: { kind: "command", command, cwd: "/work/ws" },
    reason: "Needs the local BB port",
    availableDecisions: null,
  },
});

/** A comment body like the one Denis approved blind: Cyrillic, blank lines, a fence. */
function longComment(total: number): string {
  const head =
    'bb tasks comment AGT-511 --body "VERDICT: info\nИсследование кэширования завершено.\n\n1. Root cause:\n\n```\nПравка routineRunFile сработала побайтово\n```\n';
  let body = head;
  let i = 0;
  while (body.length < total - 1) body += `строка ${i++} слово `;
  return `${body.slice(0, total - 1)}"`;
}

async function world() {
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({ id: a.threadId, environmentId: null }),
    storageLocation: async () => ({ storageRootPath: "/nowhere" }),
    send: async () => ({ delivery: "sent", messageSequence: 1 }),
    interactions: { list: async () => [] },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
  });
  for (const [slug, name] of [
    [LEAD, "Chief"],
    [BUILDER, "Builder"],
  ] as const)
    await rt.store.create(newAgentJson({ slug, name }), "Rules.");
  setReturnScheduler(() => undefined);
  const pushes: string[] = [];
  rt.notify = async (slug, _task, text) => {
    pushes.push(`${slug}: ${text}`);
  };
  const task = {
    ref: "t_agt519",
    revision: 1,
    title: "Caching research",
    kind: "scratch",
    state: "running",
    threadId: "thr_w519",
    environmentId: "env_x",
    eventCursor: 0,
    wake: false,
    pick: null,
    brief: "b",
    model: "m",
    modelLabel: "M",
    provider: "claude-code",
    reasoning: null,
    authorised: [],
    needsYou: null,
    result: null,
    createdAt: new Date().toISOString(),
    exchange: { id: "x_t_agt519", depth: 1, chain: [LEAD, BUILDER], asker: LEAD, origin: "user" },
  } as unknown as Task;
  rt.store.require(BUILDER).tasks.tasks.push(task);
  await rt.store.saveTasks(BUILDER);
  rt.roles.set("thr_w519", { slug: BUILDER, role: "worker", ref: task.ref });
  const raise = async (c: ReturnType<typeof card>) => {
    rt.onInteractionPending({ id: "thr_w519" } as never, c as never);
    await rt.store.run(BUILDER, async () => undefined);
    await drainReturns(rt);
  };
  return { rt, task, pushes, raise };
}

test("1: a 6 600-character multi-line command: B-195 sends it to the user, the card carries it whole and a clean summary", async () => {
  const command = longComment(6600);
  expect(command.length).toBe(6600);
  const c = card(command);
  expect(cardTooLong(c as never)).toBe(true);
  const w = await world();
  await w.raise(c);
  expect(w.task.needsYou?.askedOf).toBe(LEAD);
  const choices = w.rt.store.require(LEAD).exchanges.choices ?? [];
  expect(choices).toHaveLength(1);
  const choice = choices[0];
  if (!choice) throw new Error("no card");
  // The whole command, byte for byte, and its folder and reason.
  expect(choice.detail?.command).toBe(command);
  expect(choice.detail?.cwd).toBe("/work/ws");
  expect(choice.detail?.reason).toBe("Needs the local BB port");
  expect(choice.detail?.totalLines).toBe(command.split("\n").length);
  // One line, a valid code span, cut at a word with «…».
  expect(choice.question).not.toContain("\n");
  expect(choice.question.startsWith("approval: run `")).toBe(true);
  expect(choice.question).toMatch(/… ?`+ \(\d+ lines, 6600 chars\)$/);
  expect(choice.question).not.toContain("побайт`");
  // The chat view has the detail, never a file path.
  expect(choiceView(choice).detail?.command).toBe(command);
  // The push is the one line, not a 6 600-character wall.
  expect(w.pushes.at(-1)).toBe(`${LEAD}: ${choice.question}`);
});

test("2: a 700-character command the asker passes to the user is not cut at 600", async () => {
  const command = `git commit -m "${"word ".repeat(136)}"`;
  expect(command.length).toBeGreaterThan(600);
  expect(command.length).toBeLessThanOrEqual(1500);
  const w = await world();
  w.rt.store.require(LEAD).agent.frontDesk.threadId = "thr_desk_lead";
  await w.raise(card(command, "pint_agt519b"));
  const q = w.task.needsYou;
  expect(q?.askedOf).toBe(LEAD);
  expect(q?.text).toContain(`\nFull command: ${command}`);
  await answerQuestion(w.rt, LEAD, { id: q?.questionId as string, pass: true });
  await drainReturns(w.rt);
  const choice = (w.rt.store.require(LEAD).exchanges.choices ?? []).at(-1);
  expect(choice?.detail?.command).toBe(command);
  expect(choice?.question).not.toContain("\n");
});

test("3: a short command with a backtick: a valid code span, no cut word; cardBans reads the raw command", () => {
  const command = "echo `date` && rm -rf ~/Documents/x";
  const c = card(command);
  const line = describeInteraction(c as never);
  expect(line).toBe("approval: run ``echo `date` && rm -rf ~/Documents/x``");
  expect(cardAsk(c as never, "English")).toContain("``echo `date` && rm -rf ~/Documents/x``");
  const detail = cardDetail(c as never);
  expect(detail).toContain(`\nFull command: ${command}`);
  expect(cardBans(extractApprovalDetail(c as never)?.detail)).toEqual(["destroy"]);
  // A multi-line command is never an inline code span over lines.
  const multi = card("echo ok\nrm -rf ~/Documents");
  expect(describeInteraction(multi as never)).toBe(
    "approval: run `echo ok rm -rf ~/Documents` (2 lines, 26 chars)",
  );
  expect(cardBans(extractApprovalDetail(multi as never)?.detail)).toEqual(["destroy"]);
});

test("4: a 45 000-character command: head inline, the whole text in a private file the card loads", async () => {
  const command = `bb tasks comment AGT-1 --body "${"x ".repeat(22_484)}"`;
  expect(command.length).toBeGreaterThan(APPROVAL_INLINE_MAX);
  const total = command.length;
  const w = await world();
  await w.raise(card(command, "pint_agt519c"));
  const choice = (w.rt.store.require(LEAD).exchanges.choices ?? [])[0];
  if (!choice) throw new Error("no card");
  // The task keeps the summary only: the whole text never reaches a chat or a prompt.
  expect(w.task.needsYou?.text.length).toBeLessThan(300);
  expect(choice.detail?.truncated).toBe(true);
  expect(choice.detail?.totalChars).toBe(total);
  expect(choice.detail?.command?.length).toBe(APPROVAL_INLINE_MAX);
  expect(choice.detailFullFile).toBeTruthy();
  expect(JSON.stringify(choiceView(choice))).not.toContain(choice.detailFullFile as string);
  const mode = (await stat(choice.detailFullFile as string)).mode & 0o777;
  expect(mode).toBe(0o600);
  const got = await readChoiceDetail(w.rt, LEAD, choice.id);
  expect(got).toEqual({ ok: true, command });
  // A path outside the handoff folder is never read.
  choice.detailFullFile = "/etc/hosts";
  expect(await readChoiceDetail(w.rt, LEAD, choice.id)).toEqual({
    ok: false,
    expired: true,
    status: 410,
  });
  // A pruned file: expired, the card keeps its head.
  choice.detailFullFile = `${w.rt.store.root}-handoffs/${BUILDER}/t_agt519.${"0".repeat(64)}.txt`;
  expect(await readChoiceDetail(w.rt, LEAD, choice.id)).toEqual({
    ok: false,
    expired: true,
    status: 410,
  });
  expect(await readChoiceDetail(w.rt, LEAD, "c_0000000000")).toEqual({ ok: false, status: 404 });
});

test("5: clipWords and inlineCode keep words, code points and code spans whole", () => {
  expect(clipWords("short", 10)).toBe("short");
  expect(clipWords("Правка routineRunFile сработала побайтово", 37)).toBe(
    "Правка routineRunFile сработала…",
  );
  // A token without spaces is cut inside, never inside an emoji.
  const emoji = "😀".repeat(20);
  const cut = clipWords(emoji, 10);
  expect([...cut]).toHaveLength(10);
  expect(cut.endsWith("…")).toBe(true);
  expect(cut).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  expect(inlineCode("ls")).toBe("`ls`");
  expect(inlineCode("a ``` b")).toBe("````a ``` b````");
  expect(inlineCode("`x`")).toBe("`` `x` ``");
  expect(inlineCode("a\n\nb")).toBe("`a b`");
  // The summary of a tool and a plan, and the detail of a tool card.
  const tool = {
    payload: {
      kind: "approval",
      subject: { kind: "tool_use", tool: "Write", input: { file_path: "/a" } },
    },
  };
  expect(approvalSummary(tool)).toBe("approval: use Write");
  expect(extractApprovalDetail(tool)?.detail).toMatchObject({
    subjectKind: "tool_use",
    tool: "Write",
  });
  expect(extractApprovalDetail(tool)?.detail.details).toContain('"file_path": "/a"');
});
