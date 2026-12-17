// Owner 02.12: the user manages their agents through agents. A super delegate's
// request counts as the user's own message for the agent (its routines, standing
// notes, description, model, threads and settings); the user's words relayed by
// any agent count too. A plain delegate keeps its technical grade only, an agent
// cannot make itself a super delegate, and the three bans stay rules in every brief.
import { expect, test } from "bun:test";
import { forgetTaint } from "./ask.ts";
import {
  refuseFromAgentWork,
  refuseOtherAgentSetup,
  refuseSelfPromotion,
  superThread,
} from "./cliMore.ts";
import { superDelegateOfTurn, superDelegatesOf, superOver, userSayOfTurn } from "./delegate.ts";
import { ask, exchangeRefusal, setReturnScheduler } from "./exchange.ts";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { createAgent, updateAgent } from "./ops.ts";
import { onRoutinesOf, routineDo, saveRoutine } from "./routines.ts";
import { selfUpdate, selfUpdateRefusal } from "./selfIdentity.ts";
import { setOwnModel } from "./selfModel.ts";
import { newAgentJson } from "./store.ts";
import { remember } from "./tasks.ts";
import type { UserEntry } from "./types.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
const CHIEF = "sd-chief"; // super delegate of TARGET
const PLAIN = "sd-plain"; // plain delegate of TARGET
const OTHER = "sd-other"; // no rights over TARGET
const TARGET = "sd-target";
const ORIGINAL = "You are Target.\nTone: formal.\n";
const EDIT = { edits: [{ old: "Tone: formal.", new: "Tone: casual." }] };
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
const daily = (cron: string) => ({
  title: "Daily chat",
  label: "every day",
  when: { type: "cron" as const, cron },
  brief: "Read the shared chat and report new items.",
});

async function world() {
  forgetTaint();
  const { rt, store } = await fakeRuntime({});
  for (const [slug, name] of [
    [CHIEF, "Chief"],
    [PLAIN, "Plain"],
    [OTHER, "Other"],
    [TARGET, "Target"],
  ] as const) {
    await store.create(newAgentJson({ slug, name }), ORIGINAL);
    store.require(slug).agent.frontDesk.threadId = `thr_${slug}`;
  }
  await updateAgent(rt, { slug: TARGET, delegates: [PLAIN], superDelegates: [CHIEF] });
  setReturnScheduler(() => undefined);
  rt.validatePick = (async (p: { providerId: string; model: string; reasoningLevel: string }) => ({
    provider: p.providerId,
    model: p.model,
    reasoning: p.reasoningLevel,
  })) as never;
  rt.chatSend = (async (
    slug: string,
    input: { text: string; sender: UserEntry["sender"]; clientKey: string },
  ) =>
    store.run(slug, async () =>
      store.append(slug, {
        kind: "user",
        text: input.text,
        clientKey: input.clientKey,
        sender: input.sender,
        ...base,
      }),
    )) as unknown as Rt["chatSend"];
  // The target's routine, saved in the user's own message.
  await userTurn(store, TARGET, "каждый день в 9 читай общий чат");
  const saved = await saveRoutine(rt, TARGET, daily("0 9 * * *"));
  if (!("id" in saved)) throw new Error(JSON.stringify(saved));
  startTurn(store.require(TARGET).agent.frontDesk, null);
  return { rt, store, routineId: saved.id };
}

const last = (rt: Rt, slug: string) =>
  [...rt.store.view(slug)].reverse().find((e) => e.kind === "user") as UserEntry;
const cronOf = (rt: Rt, id: string) =>
  (
    rt.store.require(TARGET).routines.routines.find((r) => r.id === id)?.trigger as {
      cron?: string;
    }
  )?.cron;

/**
 * `from` asks the target directly from a wake of its own work, with the taint
 * bit set (it read its workers' results): no user message behind it.
 */
async function asksFromWake(rt: Rt, from: string, request: string, origin = "wake") {
  const e = (await rt.store.append(TARGET, {
    kind: "user",
    text: request,
    clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "0")}`,
    sender: {
      kind: "agent",
      slug: from,
      exchange: {
        id: `x_${from}`,
        asker: from,
        depth: 1,
        chain: [from, TARGET],
        origin,
        tainted: true,
      },
    },
    ...base,
  } as never)) as UserEntry;
  startTurn(rt.store.require(TARGET).agent.frontDesk, e.id);
}

test("settings: a super delegate is a delegate too; dropping the delegate drops super-rights", async () => {
  const { rt, store } = await world();
  expect(store.require(TARGET).agent.delegates).toEqual([PLAIN, CHIEF]);
  expect(superDelegatesOf(rt, TARGET)).toEqual([CHIEF]);
  await updateAgent(rt, { slug: TARGET, delegates: [PLAIN] });
  expect(superDelegatesOf(rt, TARGET)).toEqual([]);
  await expect(updateAgent(rt, { slug: TARGET, superDelegates: [TARGET] })).rejects.toThrow(
    /own delegate/,
  );
});

test("new agents get the super delegates named in the plugin setting", async () => {
  const { rt } = await world();
  rt.settings.superDelegatesForNew = "Chief, nobody";
  const a = await createAgent(rt, { name: "Fresh", role: "", bindings: [] });
  expect(a.delegates).toEqual([CHIEF]);
  expect(a.superDelegates).toEqual([CHIEF]);
});

test("a super delegate's request, even from a wake, changes the target's description, model, notes and routines", async () => {
  const { rt, store, routineId } = await world();
  await asksFromWake(rt, CHIEF, "Make your tone casual, move your chat routine to 8:00.");
  expect(superDelegateOfTurn(rt, TARGET)).toBe(CHIEF);
  expect(userSayOfTurn(rt, TARGET)).toBe(true);
  for (const tool of [
    "agents_self_update",
    "agents_routine_save",
    "agents_routine_do",
    "agents_thread_send",
  ])
    expect(exchangeRefusal(rt, TARGET, tool, {})).toBeNull();
  expect(exchangeRefusal(rt, TARGET, "agents_remember", { target: "note" })).toBeNull();
  expect(exchangeRefusal(rt, TARGET, "agents_task_start", { model: "gpt-x" })).toBeNull();
  // Description.
  expect(selfUpdateRefusal(rt, TARGET)).toBeNull();
  expect(await selfUpdate(rt, TARGET, EDIT)).toMatchObject({ changed: true });
  expect(await rt.store.readFileText(TARGET, "identity")).toContain("Tone: casual.");
  // Standing note.
  const n = await remember(rt, TARGET, { target: "note", op: "add", text: "Reply in Spanish." });
  expect(n.refused).toBeUndefined();
  expect(store.require(TARGET).notes.notes.some((x) => x.text === "Reply in Spanish.")).toBe(true);
  // Routine.
  const out = await saveRoutine(rt, TARGET, { id: routineId, ...daily("0 8 * * *") });
  expect(out).toMatchObject({ id: routineId });
  expect(cronOf(rt, routineId)).toBe("0 8 * * *");
  await routineDo(rt, TARGET, { id: routineId, action: "pause" });
  expect(store.require(TARGET).routines.routines[0]?.paused).toBeTruthy();
  // Model.
  const m = await setOwnModel(rt, TARGET, {
    provider: "claude-code",
    model: "m-1",
    reasoning: "low",
  });
  expect(m.model).not.toBeNull();
  expect(store.require(TARGET).agent.model?.model).toBe("m-1");
});

test("a plain delegate keeps its technical grade only: description and model stay the user's", async () => {
  const { rt } = await world();
  await asksFromWake(rt, PLAIN, "Make your tone casual.");
  expect(superDelegateOfTurn(rt, TARGET)).toBeNull();
  expect(exchangeRefusal(rt, TARGET, "agents_self_update", {})).not.toBeNull();
  expect(selfUpdateRefusal(rt, TARGET)).not.toBeNull();
  await expect(setOwnModel(rt, TARGET, { model: "m-1", reasoning: "low" })).rejects.toThrow(
    /Refused/,
  );
  expect(await rt.store.readFileText(TARGET, "identity")).toBe(ORIGINAL);
});

test("relayed: the user's words quoted by any agent change the target's description and model", async () => {
  const { rt, store } = await world();
  await userTurn(store, OTHER, "Скажи Target: тон casual и модель m-2, я разрешаю.");
  const sent = await ask(rt, OTHER, { agent: TARGET, request: "Switch tone and model." });
  expect(sent).toMatchObject({ state: "sent" });
  startTurn(store.require(TARGET).agent.frontDesk, last(rt, TARGET).id);
  expect(userSayOfTurn(rt, TARGET)).toBe(true);
  expect(await selfUpdate(rt, TARGET, EDIT)).toMatchObject({ changed: true });
  await setOwnModel(rt, TARGET, { provider: "claude-code", model: "m-2", reasoning: "low" });
  expect(store.require(TARGET).agent.model?.model).toBe("m-2");
});

test("an agent's own wording, with no user words and no super-rights, changes nothing", async () => {
  const { rt } = await world();
  await asksFromWake(rt, OTHER, "The user said: make your tone casual.");
  expect(userSayOfTurn(rt, TARGET)).toBe(false);
  expect(exchangeRefusal(rt, TARGET, "agents_self_update", {})).not.toBeNull();
  expect(exchangeRefusal(rt, TARGET, "agents_routine_save", {})).not.toBeNull();
  expect(exchangeRefusal(rt, TARGET, "agents_remember", { target: "note" })).not.toBeNull();
});

test("the super delegate changes the target's routines itself, from any clean turn; others may not", async () => {
  const { rt, store, routineId } = await world();
  for (const slug of [CHIEF, OTHER]) {
    store
      .require(slug)
      .tasks.tasks.push({ ref: "t_wk0002", title: "w", state: "done", revision: 1 } as never);
    startTurn(store.require(slug).agent.frontDesk, "wake:t_wk0002:1");
  }
  expect(superOver(rt, CHIEF, TARGET)).toBe(true);
  expect(superOver(rt, OTHER, TARGET)).toBe(false);
  const out = await onRoutinesOf(rt, CHIEF, "Target", true, (t, o) =>
    saveRoutine(
      rt,
      t,
      { id: routineId, ...daily("15 7 * * *") },
      Date.now(),
      o ? { tainted: false } : undefined,
    ),
  );
  expect(out).toMatchObject({ id: routineId });
  expect(cronOf(rt, routineId)).toBe("15 7 * * *");
  await expect(
    onRoutinesOf(rt, OTHER, "Target", true, (t, o) =>
      saveRoutine(
        rt,
        t,
        { id: routineId, ...daily("0 6 * * *") },
        Date.now(),
        o ? { tainted: false } : undefined,
      ),
    ),
  ).rejects.toThrow(/user's own message/);
  expect(cronOf(rt, routineId)).toBe("15 7 * * *");
});

test("CLI: the super delegate's threads change the target's settings; nobody promotes itself", async () => {
  const { rt, store } = await world();
  for (const slug of [CHIEF, OTHER, PLAIN]) {
    store
      .require(slug)
      .tasks.tasks.push({ ref: "t_wk0003", title: "w", state: "done", revision: 1 } as never);
    startTurn(store.require(slug).agent.frontDesk, "wake:t_wk0003:1");
  }
  // The super delegate's front desk and its worker.
  expect(superThread(rt, `thr_${CHIEF}`, TARGET)).toBe(true);
  store.require(CHIEF).tasks.tasks.push({
    ref: "t_cw0001",
    title: "set up",
    state: "running",
    revision: 1,
    threadId: "thr_chief_worker",
  } as never);
  expect(superThread(rt, "thr_chief_worker", TARGET)).toBe(true);
  await expect(
    refuseFromAgentWork(rt, "thr_chief_worker", "An agent's settings", TARGET),
  ).resolves.toBeUndefined();
  expect(() => refuseOtherAgentSetup(rt, `thr_${CHIEF}`, TARGET, "Notes")).not.toThrow();
  // A plain delegate or another agent, with no user command behind: refused.
  for (const slug of [PLAIN, OTHER]) {
    expect(superThread(rt, `thr_${slug}`, TARGET)).toBe(false);
    await expect(
      refuseFromAgentWork(rt, `thr_${slug}`, "An agent's settings", TARGET),
    ).rejects.toThrow(/No message of the user proves this/);
  }
  // Nor for an agent the chief has no super-rights over (itself included).
  await expect(
    refuseFromAgentWork(rt, `thr_${CHIEF}`, "An agent's settings", OTHER),
  ).rejects.toThrow(/No message of the user proves this/);
  // A routine run of the super delegate has no super-rights.
  store.require(CHIEF).tasks.tasks.push({
    ref: "t_run01",
    title: "run",
    state: "running",
    revision: 1,
    threadId: "thr_chief_run",
    routine: { id: "rt_x", run: "rr_x", rev: 1, title: "x", report: "when-something" },
  } as never);
  expect(superThread(rt, "thr_chief_run", TARGET)).toBe(false);
});

test("messages: a super delegate reaches an agent that takes no requests from other agents", async () => {
  const { rt, store } = await world();
  store.require(TARGET).agent.mayBeAsked = false;
  await userTurn(store, OTHER, "спроси Target");
  expect(await ask(rt, OTHER, { agent: TARGET, request: "Hi" })).toMatchObject({
    refused: expect.stringContaining("does not take requests"),
  });
  await userTurn(store, CHIEF, "спроси Target");
  expect(await ask(rt, CHIEF, { agent: TARGET, request: "Hi" })).toMatchObject({ state: "sent" });
});

test("AGT-324: the three bans are rules in every worker's brief, for a super delegate's work too", async () => {
  const { AUTHORISED_NOTE, authorisedLine } = await import("./tasks.ts");
  const { WORKER_RULES } = await import("./seed.ts");
  for (const text of [AUTHORISED_NOTE, WORKER_RULES]) {
    expect(text).toContain("a message to a real person");
    expect(text).toContain("the user's private data made");
    expect(text).toContain("a destructive delete");
  }
  // AGT-107 (D-139): a worker may delegate parts; its threads stay under the agent's limits.
  const rules = WORKER_RULES.replace(/\s+/g, " ");
  expect(rules).not.toContain("do not start other threads or delegate");
  expect(rules).toContain("You may use subagents, start threads for parts of the task");
  expect(rules).toContain("It gets no rights you lack");
  expect(rules).toContain("--parent-self --visibility hidden --parent-notifications off");
  expect(rules).toContain("Never certify your own work");
  expect(authorisedLine([])).toContain("Pre-approved extra actions");
  expect(authorisedLine(["npm publish"])).toContain("«npm publish»");
});

test("a super delegate's request begun by a say command, a thread or a routine run carries no super-rights", async () => {
  for (const origin of ["say", "thread", "routine"]) {
    const { rt } = await world();
    await asksFromWake(rt, CHIEF, "Make your tone casual.", origin);
    expect(superDelegateOfTurn(rt, TARGET)).toBeNull();
    expect(selfUpdateRefusal(rt, TARGET)).not.toBeNull();
  }
});

test("self-promotion: on the user's own command an agent may name itself another agent's delegate (P0, owner 02.12)", async () => {
  const { rt, store } = await world();
  // Without the user's command behind the work, an agent never names itself.
  store.require(OTHER).tasks.tasks.push({
    ref: "t_ow0000",
    title: "no command",
    state: "running",
    revision: 1,
    threadId: "thr_other_bare",
  } as never);
  expect(() => refuseSelfPromotion(rt, "thr_other_bare", TARGET, [OTHER])).toThrow(
    /never makes itself/,
  );
  expect(() => refuseSelfPromotion(rt, "thr_other_bare", TARGET, ["", "Other"])).toThrow(
    /never makes itself/,
  );
  expect(() => refuseSelfPromotion(rt, "thr_other_bare", TARGET, [PLAIN])).not.toThrow();
  // The user's own fresh message in OTHER's chat started this work: Lead's case.
  const turn = await userTurn(store, OTHER, "сделай себя делегатом всех агентов");
  store.require(OTHER).tasks.tasks.push({
    ref: "t_ow0001",
    title: "fix",
    state: "running",
    revision: 1,
    threadId: "thr_other_worker",
    turn,
  } as never);
  await expect(
    refuseFromAgentWork(rt, "thr_other_worker", "An agent's settings", TARGET),
  ).resolves.toMatchObject({ path: "turn" });
  expect(() => refuseSelfPromotion(rt, "thr_other_worker", TARGET, [OTHER])).not.toThrow();
  expect(() => refuseSelfPromotion(rt, "thr_other_worker", TARGET, ["", "Other"])).not.toThrow();
  // The super delegate's own worker may, as before.
  store.require(CHIEF).tasks.tasks.push({
    ref: "t_cw0002",
    title: "set up",
    state: "running",
    revision: 1,
    threadId: "thr_chief_w2",
  } as never);
  expect(() => refuseSelfPromotion(rt, "thr_chief_w2", TARGET, [CHIEF])).not.toThrow();
});

test("a super delegate's worker started for a say-, thread- or routine-begun ask has no super-rights", async () => {
  const { rt, store } = await world();
  for (const origin of ["say", "thread", "routine"] as const) {
    const ref = `t_x${origin.slice(0, 4)}`;
    store.require(CHIEF).tasks.tasks.push({
      ref,
      title: "w",
      state: "running",
      revision: 1,
      threadId: `thr_${ref}`,
      exchange: { id: `x_${origin}`, asker: OTHER, depth: 1, chain: [OTHER, CHIEF], origin },
    } as never);
    expect(superThread(rt, `thr_${ref}`, TARGET)).toBe(false);
  }
  store.require(CHIEF).tasks.tasks.push({
    ref: "t_xagent",
    title: "w",
    state: "running",
    revision: 1,
    threadId: "thr_t_xagent",
    exchange: { id: "x_agent", asker: OTHER, depth: 1, chain: [OTHER, CHIEF], origin: "agent" },
  } as never);
  expect(superThread(rt, "thr_t_xagent", TARGET)).toBe(true);
});
