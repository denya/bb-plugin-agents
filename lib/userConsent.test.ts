// AGT-479 (D-094): one proof of the user's consent for every «only the user» gate.
// Proof A: the user's words (≥20 chars in one message, or a whole short reply),
// 24 h, in the chat of the target or its super delegate, from any turn of the
// acting agent. Proof B: the desk turn, or a worker's latest delivered instruction.
// Never in routine runs or work a routine began.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineCli } from "@get-bb/plugin-sdk";
import { accessFilePath, mergeAccess } from "./access.ts";
import { deskGrantAccess, GRANT_REFUSED } from "./accessGrant.ts";
import { forgetTaint, markReadOthers, markTainted } from "./ask.ts";
import {
  consentNote,
  moreCommands,
  refuseFromAgentWork,
  refuseOtherAgentSetup,
  refuseSelfPromotion,
  userConsent,
} from "./cliMore.ts";
import { fakeRuntime, startTurn, tick, userTurn } from "./fakes.ts";
import { updateAgent } from "./ops.ts";
import { newAgentJson } from "./store.ts";
import { turnAuthority } from "./turnAuthority.ts";

type St = Awaited<ReturnType<typeof fakeRuntime>>["store"];
const CASES = "uc-cases";
const CHIEF = "uc-chief"; // super delegate of CASES
const OTHER = "uc-other"; // no rights over CASES
const HOUR = 3_600_000;
const SAID = "Разрешаю классификатор OpenAI для чатов активных кейсов";
const WORDS = "классификатор OpenAI для чатов";
const REFUSED = "No message of the user proves this. Pass --user-words";
const base = {
  replyTo: null,
  attachments: [],
  delivery: "sent" as const,
  queuedMessageId: null,
  messageSequence: 1,
  intentSeq: 0,
  stateRange: null,
  historyFor: null,
  tasksHash: null,
};

async function world() {
  forgetTaint();
  const { rt, store } = await fakeRuntime({});
  for (const [slug, name] of [
    [CASES, "Cases"],
    [CHIEF, "Chief"],
    [OTHER, "Other"],
  ] as const) {
    await store.create(newAgentJson({ slug, name }), "Rules.");
    store.require(slug).agent.frontDesk.threadId = `thr_${slug}`;
  }
  await updateAgent(rt, { slug: CASES, superDelegates: [CHIEF] });
  const folder = mkdtempSync(join(tmpdir(), "agt479-"));
  store.require(CASES).agent.accessFolder = { environmentId: "env_u", path: folder };
  mergeAccess(accessFilePath(folder), [{ kind: "host", value: "pypi.org" }]);
  const cli = defineCli({ name: "agents", summary: "t", commands: moreCommands(rt, (s) => s) });
  return { rt, store, cli };
}

/** A worker of `owner` whose work `asker` asked for (asker = owner: its own work). */
async function workOf(
  store: St,
  owner: string,
  asker: string,
  task: Record<string, unknown> = {},
  origin = "user",
) {
  const exchange = { id: `x_${asker}`, asker, depth: 1, chain: [asker, owner], origin };
  const e =
    asker === owner
      ? null
      : await store.append(owner, {
          kind: "user",
          text: "Prepare the case files.",
          clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "0")}`,
          sender: { kind: "agent", slug: asker, exchange },
          ...base,
        } as never);
  const ref = `t_w${owner.slice(-3)}${store.require(owner).tasks.tasks.length}`.padEnd(8, "0");
  const thread = `thr_${owner}_w${store.require(owner).tasks.tasks.length}`;
  store.require(owner).tasks.tasks.push({
    ref,
    title: "work",
    state: "running",
    revision: 1,
    threadId: thread,
    turn: e?.id ?? null,
    ...(asker === owner ? {} : { exchange }),
    brief: "x",
    lastInstruction: null,
    ...task,
  } as never);
  return thread;
}

test("2: words in a super delegate's chat pass; in another agent's chat they do not", async () => {
  const w = await world();
  const thr = await workOf(w.store, CASES, CHIEF);
  await userTurn(w.store, CHIEF, SAID);
  expect(userConsent(w.rt, thr, CASES, WORDS)?.path).toBe("words");
  const w2 = await world();
  const thr2 = await workOf(w2.store, CASES, CHIEF);
  await userTurn(w2.store, OTHER, SAID);
  expect(userConsent(w2.rt, thr2, CASES, WORDS)).toBeNull();
  // OTHER's own worker has no rights over CASES, even with words in Cases's chat.
  await userTurn(w2.store, CASES, SAID);
  const thr3 = await workOf(w2.store, OTHER, OTHER);
  expect(userConsent(w2.rt, thr3, CASES, WORDS)).toBeNull();
});

test("3: a desk wake that is tainted and read a result passes with the user's words only", async () => {
  const w = await world();
  await userTurn(w.store, CASES, SAID);
  startTurn(w.store.require(CASES).agent.frontDesk, "wake:t_abcdef:1");
  markTainted(w.rt, CASES);
  markReadOthers(w.rt, CASES);
  const desk = `thr_${CASES}`;
  expect(userConsent(w.rt, desk, CASES)).toBeNull();
  const ok = userConsent(w.rt, desk, CASES, WORDS, Date.now() + 3 * HOUR);
  expect(ok?.path).toBe("words");
  expect(ok?.user?.text).toBe(SAID);
});

test("3b: desk proof B on a wake counts only the user's own fresh work, and never after a read", async () => {
  const w = await world();
  const said = await userTurn(w.store, CASES, SAID);
  w.store.require(CASES).tasks.tasks.push({
    ref: "t_own001",
    title: "work",
    state: "done",
    revision: 1,
    threadId: "thr_own",
    turn: said,
    brief: "x",
    lastInstruction: null,
  } as never);
  const desk = `thr_${CASES}`;
  startTurn(w.store.require(CASES).agent.frontDesk, "wake:t_own001:1");
  expect(userConsent(w.rt, desk, CASES)?.path).toBe("turn");
  markReadOthers(w.rt, CASES);
  expect(userConsent(w.rt, desk, CASES)).toBeNull();
  expect(userConsent(w.rt, desk, CASES, WORDS)?.path).toBe("words");
  // A wake of nothing the user started: the user's newest message does not count.
  startTurn(w.store.require(CASES).agent.frontDesk, "wake:t_abcdef:1");
  expect(userConsent(w.rt, desk, CASES)).toBeNull();
});

test("3c: agents_routine_do probe-approve with userWords passes the turn checks of another agent's request", async () => {
  const w = await world();
  const asked = await w.store.append(CASES, {
    kind: "user",
    text: "Turn the probe on.",
    clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "0")}`,
    sender: {
      kind: "agent",
      slug: OTHER,
      exchange: { id: "x_o1", asker: OTHER, depth: 1, chain: [OTHER, CASES], origin: "user" },
    },
    ...base,
  } as never);
  startTurn(w.store.require(CASES).agent.frontDesk, asked?.id ?? null);
  markTainted(w.rt, CASES);
  const args = { id: "rt_x", action: "probe-approve" };
  expect(turnAuthority(w.rt, CASES, "agents_routine_do", args)).not.toBeNull();
  expect(turnAuthority(w.rt, CASES, "agents_routine_do", { ...args, userWords: WORDS })).toBeNull();
  expect(turnAuthority(w.rt, CASES, "agents_access_add", { userWords: WORDS })).toBeNull();
});

test("4: a desk user turn that then read a result passes only with words", async () => {
  const w = await world();
  await userTurn(w.store, CASES, SAID);
  markReadOthers(w.rt, CASES);
  expect(userConsent(w.rt, `thr_${CASES}`, CASES)).toBeNull();
  expect(userConsent(w.rt, `thr_${CASES}`, CASES, WORDS)?.path).toBe("words");
});

test("5: proof B — the user's message behind a worker's latest delivered instruction, any work", async () => {
  const w = await world();
  const thr = await workOf(w.store, CASES, CHIEF);
  // Started by Chief's ask: no user message behind it yet.
  expect(userConsent(w.rt, thr, CASES)).toBeNull();
  const told = await userTurn(w.store, CASES, "Да, включай мониторинг сам.");
  const task = w.store.require(CASES).tasks.tasks.at(-1) as unknown as Record<string, unknown>;
  task.tellTurn = told;
  expect(userConsent(w.rt, thr, CASES)?.path).toBe("turn");
  // A tell still queued proves nothing until it is delivered.
  task.queuedTellTurns = { q1: { turn: null, contentHash: null } };
  expect(userConsent(w.rt, thr, CASES)).toBeNull();
  delete task.queuedTellTurns;
  // A later tell from a turn that is not the user's nulls it; words still pass.
  task.tellTurn = null;
  expect(userConsent(w.rt, thr, CASES)).toBeNull();
  expect(userConsent(w.rt, thr, CASES, "включай мониторинг сам")?.path).toBe("words");
  // Work that started tainted: no proof B.
  task.tellTurn = told;
  task.startTainted = true;
  expect(userConsent(w.rt, thr, CASES)).toBeNull();
  // Older than 24 h: no proof B.
  delete task.startTainted;
  expect(userConsent(w.rt, thr, CASES, null, Date.now() + 25 * HOUR)).toBeNull();
});

test("6: long words in two messages or 25 h old are refused; a short «да» is a whole message", async () => {
  const w = await world();
  const thr = await workOf(w.store, CASES, CHIEF);
  await userTurn(w.store, CASES, SAID);
  expect(userConsent(w.rt, thr, CASES, WORDS, Date.now() + 25 * HOUR)).toBeNull();
  await userTurn(w.store, CHIEF, `${SAID}, ещё раз`);
  expect(userConsent(w.rt, thr, CASES, WORDS)).toBeNull();
  // Short reply: «да» inside a longer message is no consent.
  expect(userConsent(w.rt, thr, CASES, "да")).toBeNull();
  await w.store.append(CASES, { kind: "agent", text: "Включить классификатор OpenAI? Напиши да." });
  const first = await userTurn(w.store, CASES, "Да");
  await tick(5);
  await w.store.append(CHIEF, { kind: "agent", text: "Включить пробу Chief?" });
  const newest = await userTurn(w.store, CHIEF, "да ");
  const ok = userConsent(w.rt, thr, CASES, "да");
  expect(ok?.path).toBe("words");
  expect(ok?.user?.entryId).toBe(newest);
  expect(ok?.label).toContain("Chief");
  expect(first).toBeTruthy();
  expect(ok?.shown?.text).toBe("Включить пробу Chief?");
  expect(consentNote(ok)).toContain("answering: «Включить пробу Chief?»");
});

test("6a, 7: routine runs, routine lineage and work a routine began are refused with words", async () => {
  for (const [task, origin] of [
    [{ startOrigin: "routine" }, "user"],
    [{ fromRoutine: true }, "user"],
    [
      { routine: { id: "rt_x", run: "rr_x", rev: 1, title: "x", report: "when-something" } },
      "user",
    ],
    [{}, "routine"], // one hop: a routine run asked CASES
  ] as const) {
    const w = await world();
    await userTurn(w.store, CASES, SAID);
    const thr = await workOf(w.store, CASES, CHIEF, task, origin);
    expect(userConsent(w.rt, thr, CASES, WORDS)).toBeNull();
  }
  const w = await world();
  await userTurn(w.store, CASES, SAID);
  const thr = await workOf(w.store, CASES, CASES);
  w.rt.roles.set(thr, { slug: CASES, role: "routine", ref: "t_x" } as never);
  // A desk woken by a routine run's work: refused too.
  w.store.require(CASES).tasks.tasks.push({
    ref: "t_rtn001",
    title: "run",
    state: "done",
    revision: 1,
    threadId: "thr_run",
    turn: null,
    fromRoutine: true,
    brief: "x",
    lastInstruction: null,
  } as never);
  startTurn(w.store.require(CASES).agent.frontDesk, "wake:t_rtn001:1");
  expect(userConsent(w.rt, `thr_${CASES}`, CASES, WORDS)).toBeNull();
  // A thread the plugin does not know: nothing.
  expect(userConsent(w.rt, "thr_spawned", CASES, WORDS)).toBeNull();
});

test("6b: agents_access_add with userWords after a read grants user-named with the plugin's quote", async () => {
  const w = await world();
  await userTurn(w.store, CASES, "Добавь доступ к api.example.com для отчётов клиентов");
  markReadOthers(w.rt, CASES);
  const grant = (words?: string) =>
    w.rt.store.run(CASES, () =>
      deskGrantAccess(
        w.rt,
        CASES,
        { hosts: ["api.example.com"], reason: "reports" },
        userConsent(w.rt, `thr_${CASES}`, CASES, words),
      ),
    );
  expect(await grant()).toBe(GRANT_REFUSED);
  const line = await grant("доступ к api.example.com для отчётов");
  expect(line).not.toBe(GRANT_REFUSED);
  const list = await w.cli.run(["access", CASES, "list"], { signal: new AbortController().signal });
  expect(list.stdout).toContain("api.example.com");
});

test("9: setup gates from a worker of another agent's ask pass with --user-words", async () => {
  const w = await world();
  // OTHER's worker, started by Cases's ask; the user agreed in OTHER's own chat.
  const thr = await workOf(w.store, OTHER, CASES);
  expect(() => refuseOtherAgentSetup(w.rt, thr, CASES, "Notes")).toThrow();
  expect(() => refuseSelfPromotion(w.rt, thr, CASES, [OTHER])).toThrow();
  const words = "сделай Other делегатом CASES и добавь ему заметку";
  await userTurn(w.store, OTHER, `Ок, ${words}.`);
  expect(() => refuseOtherAgentSetup(w.rt, thr, CASES, "Notes", words)).not.toThrow();
  expect(() => refuseSelfPromotion(w.rt, thr, CASES, [OTHER], words)).not.toThrow();
  // The CLI path of the same gate (notes of another agent) from that worker.
  const create = (extra: string[]) =>
    w.cli.run(["notes", CASES, "add", "x", ...extra], {
      signal: new AbortController().signal,
      threadId: thr,
    } as never);
  expect((await create(["--user-words", words])).exitCode).toBe(0);
});

test("10: every consent refusal names --user-words; a proof-A notice quotes the message and its time", async () => {
  const w = await world();
  const thr = await workOf(w.store, CASES, CHIEF);
  await expect(refuseFromAgentWork(w.rt, thr, "Routines", CASES)).rejects.toThrow(REFUSED);
  await expect(refuseFromAgentWork(w.rt, thr, "Routines", CASES, WORDS)).rejects.toThrow("Chief");
  await expect(
    refuseFromAgentWork(w.rt, thr, "An agent's access", CASES, null, { proofRequired: true }),
  ).rejects.toThrow(REFUSED);
  const said = await userTurn(w.store, CASES, SAID);
  const ok = userConsent(w.rt, thr, CASES, WORDS);
  const at = w.store.entry(CASES, said)?.ts.slice(0, 16).replace("T", " ") ?? "";
  expect(consentNote(ok)).toContain(`On the user's message of ${at} UTC: «${SAID}»`);
});

// Live case, 10.12 (AGT-480): CEO's worker began on the user's own message (add a skill
// to another agent); CEO then told it, from a turn that was not the user's, to re-add
// the same skill from a permanent folder, and the worker's --user-words missed. The old
// gate refused although CEO is that agent's super delegate. Now it passes with no new
// message from the user.
test("AGT-480 replay: a follow-up from the agent's own wake passes without a new message", async () => {
  const w = await world();
  const said = "Запиши агенту Cases в роль и скиллы: гипотезы проверяй на синтетических данных";
  const words = "гипотезы проверяй на синтетических данных";
  const first = await userTurn(w.store, CHIEF, said);
  const thr = await workOf(w.store, CHIEF, CHIEF, { turn: first });
  expect((await refuseFromAgentWork(w.rt, thr, "Skills", CASES))?.path).toBe("turn");
  // CEO's follow-up from a wake nulls the instruction turn.
  const task = w.store.require(CHIEF).tasks.tasks.at(-1) as unknown as Record<string, unknown>;
  task.tellTurn = null;
  task.lastTellHash = "h1";
  await expect(refuseFromAgentWork(w.rt, thr, "Skills", CASES)).resolves.toBeUndefined();
  await expect(
    refuseFromAgentWork(w.rt, thr, "Skills", CASES, "переподключи из постоянной папки"),
  ).resolves.toBeUndefined();
  const ok = await refuseFromAgentWork(w.rt, thr, "Skills", CASES, words);
  expect(ok?.path).toBe("words");
  expect(ok?.user?.text).toBe(said);
  // No super delegate: refused without words; its own chat holds the user's words.
  await updateAgent(w.rt, { slug: CASES, superDelegates: [] });
  await expect(refuseFromAgentWork(w.rt, thr, "Skills", CASES)).rejects.toThrow(REFUSED);
  expect((await refuseFromAgentWork(w.rt, thr, "Skills", CASES, words))?.path).toBe("words");
});
