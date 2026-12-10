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

type St = Awaited<ReturnType<typeof fakeRuntime>>["store"];
const Cases = "uc-cases";
const CHIEF = "uc-chief"; // super delegate of Cases
const OTHER = "uc-other"; // no rights over Cases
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
    [Cases, "Cases"],
    [CHIEF, "Chief"],
    [OTHER, "Other"],
  ] as const) {
    await store.create(newAgentJson({ slug, name }), "Rules.");
    store.require(slug).agent.frontDesk.threadId = `thr_${slug}`;
  }
  await updateAgent(rt, { slug: Cases, superDelegates: [CHIEF] });
  const folder = mkdtempSync(join(tmpdir(), "agt479-"));
  store.require(Cases).agent.accessFolder = { environmentId: "env_u", path: folder };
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
  const thr = await workOf(w.store, Cases, CHIEF);
  await userTurn(w.store, CHIEF, SAID);
  expect(userConsent(w.rt, thr, Cases, WORDS)?.path).toBe("words");
  const w2 = await world();
  const thr2 = await workOf(w2.store, Cases, CHIEF);
  await userTurn(w2.store, OTHER, SAID);
  expect(userConsent(w2.rt, thr2, Cases, WORDS)).toBeNull();
  // OTHER's own worker has no rights over Cases, even with words in Cases's chat.
  await userTurn(w2.store, Cases, SAID);
  const thr3 = await workOf(w2.store, OTHER, OTHER);
  expect(userConsent(w2.rt, thr3, Cases, WORDS)).toBeNull();
});

test("3: a desk wake that is tainted and read a result passes with the user's words only", async () => {
  const w = await world();
  await userTurn(w.store, Cases, SAID);
  startTurn(w.store.require(Cases).agent.frontDesk, "wake:t_abcdef:1");
  markTainted(w.rt, Cases);
  markReadOthers(w.rt, Cases);
  const desk = `thr_${Cases}`;
  expect(userConsent(w.rt, desk, Cases)).toBeNull();
  const ok = userConsent(w.rt, desk, Cases, WORDS, Date.now() + 3 * HOUR);
  expect(ok?.path).toBe("words");
  expect(ok?.user?.text).toBe(SAID);
});

test("4: a desk user turn that then read a result passes only with words", async () => {
  const w = await world();
  await userTurn(w.store, Cases, SAID);
  markReadOthers(w.rt, Cases);
  expect(userConsent(w.rt, `thr_${Cases}`, Cases)).toBeNull();
  expect(userConsent(w.rt, `thr_${Cases}`, Cases, WORDS)?.path).toBe("words");
});

test("5: proof B — the user's message behind a worker's latest delivered instruction, any work", async () => {
  const w = await world();
  const thr = await workOf(w.store, Cases, CHIEF);
  // Started by Chief's ask: no user message behind it yet.
  expect(userConsent(w.rt, thr, Cases)).toBeNull();
  const told = await userTurn(w.store, Cases, "Да, включай мониторинг сам.");
  const task = w.store.require(Cases).tasks.tasks.at(-1) as unknown as Record<string, unknown>;
  task.tellTurn = told;
  expect(userConsent(w.rt, thr, Cases)?.path).toBe("turn");
  // A tell still queued proves nothing until it is delivered.
  task.queuedTellTurns = { q1: { turn: null, contentHash: null } };
  expect(userConsent(w.rt, thr, Cases)).toBeNull();
  delete task.queuedTellTurns;
  // A later tell from a turn that is not the user's nulls it; words still pass.
  task.tellTurn = null;
  expect(userConsent(w.rt, thr, Cases)).toBeNull();
  expect(userConsent(w.rt, thr, Cases, "включай мониторинг сам")?.path).toBe("words");
  // Work that started tainted: no proof B.
  task.tellTurn = told;
  task.startTainted = true;
  expect(userConsent(w.rt, thr, Cases)).toBeNull();
  // Older than 24 h: no proof B.
  delete task.startTainted;
  expect(userConsent(w.rt, thr, Cases, null, Date.now() + 25 * HOUR)).toBeNull();
});

test("6: long words in two messages or 25 h old are refused; a short «да» is a whole message", async () => {
  const w = await world();
  const thr = await workOf(w.store, Cases, CHIEF);
  await userTurn(w.store, Cases, SAID);
  expect(userConsent(w.rt, thr, Cases, WORDS, Date.now() + 25 * HOUR)).toBeNull();
  await userTurn(w.store, CHIEF, `${SAID}, ещё раз`);
  expect(userConsent(w.rt, thr, Cases, WORDS)).toBeNull();
  // Short reply: «да» inside a longer message is no consent.
  expect(userConsent(w.rt, thr, Cases, "да")).toBeNull();
  await w.store.append(Cases, { kind: "agent", text: "Включить классификатор OpenAI? Напиши да." });
  const first = await userTurn(w.store, Cases, "Да");
  await tick(5);
  await w.store.append(CHIEF, { kind: "agent", text: "Включить пробу Chief?" });
  const newest = await userTurn(w.store, CHIEF, "да ");
  const ok = userConsent(w.rt, thr, Cases, "да");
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
    [{}, "routine"], // one hop: a routine run asked Cases
  ] as const) {
    const w = await world();
    await userTurn(w.store, Cases, SAID);
    const thr = await workOf(w.store, Cases, CHIEF, task, origin);
    expect(userConsent(w.rt, thr, Cases, WORDS)).toBeNull();
  }
  const w = await world();
  await userTurn(w.store, Cases, SAID);
  const thr = await workOf(w.store, Cases, Cases);
  w.rt.roles.set(thr, { slug: Cases, role: "routine", ref: "t_x" } as never);
  // A desk woken by a routine run's work: refused too.
  w.store.require(Cases).tasks.tasks.push({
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
  startTurn(w.store.require(Cases).agent.frontDesk, "wake:t_rtn001:1");
  expect(userConsent(w.rt, `thr_${Cases}`, Cases, WORDS)).toBeNull();
  // A thread the plugin does not know: nothing.
  expect(userConsent(w.rt, "thr_spawned", Cases, WORDS)).toBeNull();
});

test("6b: agents_access_add with userWords after a read grants user-named with the plugin's quote", async () => {
  const w = await world();
  await userTurn(w.store, Cases, "Добавь доступ к api.example.com для отчётов клиентов");
  markReadOthers(w.rt, Cases);
  const grant = (words?: string) =>
    w.rt.store.run(Cases, () =>
      deskGrantAccess(
        w.rt,
        Cases,
        { hosts: ["api.example.com"], reason: "reports" },
        userConsent(w.rt, `thr_${Cases}`, Cases, words),
      ),
    );
  expect(await grant()).toBe(GRANT_REFUSED);
  const line = await grant("доступ к api.example.com для отчётов");
  expect(line).not.toBe(GRANT_REFUSED);
  const list = await w.cli.run(["access", Cases, "list"], { signal: new AbortController().signal });
  expect(list.stdout).toContain("api.example.com");
});

test("9: setup gates from a worker of another agent's ask pass with --user-words", async () => {
  const w = await world();
  // OTHER's worker, started by Cases's ask; the user agreed in OTHER's own chat.
  const thr = await workOf(w.store, OTHER, Cases);
  expect(() => refuseOtherAgentSetup(w.rt, thr, Cases, "Notes")).toThrow();
  expect(() => refuseSelfPromotion(w.rt, thr, Cases, [OTHER])).toThrow();
  const words = "сделай Other делегатом Cases и добавь ему заметку";
  await userTurn(w.store, OTHER, `Ок, ${words}.`);
  expect(() => refuseOtherAgentSetup(w.rt, thr, Cases, "Notes", words)).not.toThrow();
  expect(() => refuseSelfPromotion(w.rt, thr, Cases, [OTHER], words)).not.toThrow();
  // The CLI path of the same gate (notes of another agent) from that worker.
  const create = (extra: string[]) =>
    w.cli.run(["notes", Cases, "add", "x", ...extra], {
      signal: new AbortController().signal,
      threadId: thr,
    } as never);
  expect((await create(["--user-words", words])).exitCode).toBe(0);
});

test("10: every consent refusal names --user-words; a proof-A notice quotes the message and its time", async () => {
  const w = await world();
  const thr = await workOf(w.store, Cases, CHIEF);
  await expect(refuseFromAgentWork(w.rt, thr, "Routines", Cases)).rejects.toThrow(REFUSED);
  await expect(refuseFromAgentWork(w.rt, thr, "Routines", Cases, WORDS)).rejects.toThrow("Chief");
  await expect(
    refuseFromAgentWork(w.rt, thr, "An agent's access", Cases, null, { proofRequired: true }),
  ).rejects.toThrow(REFUSED);
  const said = await userTurn(w.store, Cases, SAID);
  const ok = userConsent(w.rt, thr, Cases, WORDS);
  const at = w.store.entry(Cases, said)?.ts.slice(0, 16).replace("T", " ") ?? "";
  expect(consentNote(ok)).toContain(`On the user's message of ${at} UTC: «${SAID}»`);
});
