import { expect, test } from "bun:test";
import { defineCli } from "@get-bb/plugin-sdk";
import { caseRows } from "./caseBinding.ts";
import { sweepCases } from "./caseDelivery.ts";
import { type CaseWorld, caseWorld, HANDLE } from "./caseFakes.ts";
import { RESUME_TEXT, retryMs } from "./caseJournal.ts";
import { caseStep } from "./caseSteps.ts";
import { moreCommands } from "./cliMore.ts";
import { sha256 } from "./ids.ts";

const thread = "thr_root";
const reason = "Updates are on hold after 2 turns without step progress.";
const need = (step: string) => ({ step, evidence: step, input: sha256(step) });

async function delivery(...steps: string[]) {
  const w = await caseWorld();
  w.add(thread);
  await w.save([thread], { steps: steps.map(need) });
  return w;
}

function notice(w: CaseWorld, suffix = "") {
  const id = w.state().pending[0]!.id;
  return `${reason} Check the thread, then run \`bb agents routine case-bind s ${w.key()} --thread ${thread} --retry-unconfirmed ${id}${suffix}\` in a terminal.`;
}

async function start(w: CaseWorld) {
  const before = w.sends.length;
  w.later();
  await w.drive();
  expect(w.sends).toHaveLength(before + 1);
}

async function unchanged(w: CaseWorld) {
  await start(w);
  await w.drive();
}

function bind(w: CaseWorld, id?: string, caller?: string, username?: string) {
  const cli = defineCli({
    name: "agents",
    summary: "test",
    commands: moreCommands(w.rt, (s) => s),
  });
  return cli.run(
    [
      "routine",
      "case-bind",
      "s",
      w.key(),
      "--thread",
      thread,
      ...(id ? ["--retry-unconfirmed", id] : []),
      ...(username ? ["--username", username] : []),
    ],
    { signal: new AbortController().signal, threadId: caller } as never,
  );
}

async function confirm(w: CaseWorld, id: string) {
  const input = w.journal((j) => j.steps![id]!.input);
  const out = await caseStep(w.rt, thread, undefined, { id, phase: "run" }, async () => ({
    text: JSON.stringify({ status: "complete", result: "checked", input }),
    executor: "thr_check",
    model: "one",
    ms: 1,
  }));
  expect(out.state).toBe("confirmed");
}

test("[S1] red different step exceptions across a restart stop two paid turns and notify once", async () => {
  const w = await delivery("validate");
  const head = w.state().pending[0]!;
  const id = head.steps![0]!;
  const step = () => w.journal((j) => j.steps![id]);
  const before = step();
  await start(w);
  const action = { id, phase: "run" };
  w.routine.paused = "user";
  await expect(caseStep(w.rt, thread, undefined, action)).rejects.toThrow("Inactive case scope");
  w.routine.paused = null;
  await w.drive();
  expect(w.notices()).toEqual([]);
  expect(w.state().hold).toBeUndefined();
  w.restart();
  await start(w);
  await expect(
    caseStep(w.rt, thread, undefined, { ...action, evidence: "different" }),
  ).rejects.toThrow("Evidence changed");
  await w.drive();
  expect(step()).toEqual(before);
  expect(w.journal((j) => j.claims)).toEqual({});
  expect(caseRows(w.rt, "s")[0]).toMatchObject({
    reason,
    sending: false,
    pending: 1,
    done: 0,
    unbound: false,
  });
  await w.save([thread]);
  const rt = w.restart();
  w.later();
  await sweepCases(rt);
  await w.drive();
  expect(w.sends).toHaveLength(2);
  expect(w.state().pending.map((f) => f.id)).toEqual([head.id, expect.any(String)]);
  expect(w.notices()).toEqual([notice(w)]);
});

test("[S1] red a missed chat notice survives restart without another delivery", async () => {
  const w = await delivery("extract");
  await unchanged(w);
  await start(w);
  const offline = new Error("chat unavailable");
  w.rt.append = async () => {
    throw offline;
  };
  await w.drive().catch((err) => expect(err).toBe(offline));
  expect(w.notices()).toEqual([]);
  const rt = w.restart();
  await sweepCases(rt);
  await sweepCases(rt);
  expect(w.notices()).toEqual([notice(w)]);
  expect(w.sends).toHaveLength(2);
});

test("[S1] red an owned work stops at the same limit without a step call", async () => {
  const w = await caseWorld();
  const task = w.work(thread);
  await w.save([thread], { steps: [need("extract")] });
  for (const turn of [1, 2]) {
    await start(w);
    await w.rt.processThread("w", thread);
    await w.drive();
    expect(task.revision).toBe(turn + 1);
  }
  w.later();
  await w.drive();
  expect(w.sends).toHaveLength(2);
  expect(w.notices()).toEqual([notice(w)]);
  expect(w.notices("w")).toEqual([]);
});

test("[S1] red only a terminal retry of the full held head restarts its allowance", async () => {
  const w = await delivery("validate");
  await w.save([thread]);
  const ids = w.state().pending.map((f) => f.id);
  const head = ids[0]!;
  await unchanged(w);
  await unchanged(w);
  expect((await bind(w)).exitCode).not.toBe(0);
  expect((await bind(w, ids[1])).exitCode).not.toBe(0);
  expect((await bind(w, head, "thr_run")).exitCode).not.toBe(0);
  expect(w.state().hold).toBe(reason);
  expect((await bind(w, head)).exitCode).toBe(0);
  expect((await bind(w, head)).exitCode).not.toBe(0);
  expect(w.state().hold).toBeUndefined();
  expect(w.sends).toHaveLength(2);
  await w.drive();
  expect(w.sends[2]!.text).toContain(RESUME_TEXT);
  await w.drive();
  expect(w.state().hold).toBeUndefined();
  await unchanged(w);
  expect(w.state().hold).toBe(reason);
  expect(w.notices()).toEqual([notice(w), notice(w)]);
  expect(w.state().pending.map((f) => f.id)).toEqual(ids);
});

test("[S1] red an old resume with no history gets two fresh turns and preserves the username check", async () => {
  const w = await delivery("validate");
  const key = w.key();
  w.journal((j) => {
    const c = j.cases[key]!;
    const head = c.pending[0]!;
    c.generation = 40;
    head.original = head.text;
    head.text = RESUME_TEXT;
    delete c.handles;
  });
  w.restart();
  await unchanged(w);
  expect(w.state().hold).toBeUndefined();
  await unchanged(w);
  expect(w.notices()).toEqual([notice(w, " --username @HANDLE")]);
  const id = w.state().pending[0]!.id;
  expect((await bind(w, id)).exitCode).not.toBe(0);
  expect((await bind(w, id, undefined, HANDLE)).exitCode).toBe(0);
});

test("[S1] red a partial receipt earns two fresh turns for the remaining step", async () => {
  const w = await delivery("extract", "validate");
  const [first, next] = w.state().pending[0]!.steps!;
  await unchanged(w);
  await start(w);
  await confirm(w, first!);
  await w.drive();
  expect(w.state().hold).toBeUndefined();
  await unchanged(w);
  expect(w.sends[2]!.text).toContain(next!);
  expect(w.sends[2]!.text).not.toContain(first!);
  expect(w.notices()).toEqual([]);
  await unchanged(w);
  expect(w.state().hold).toBe(reason);
});

test("[S1] red a recorded miss advances the same step, changing its reason or due time does not", async () => {
  const w = await delivery("extract");
  const id = w.state().pending[0]!.steps![0]!;
  await unchanged(w);
  await start(w);
  // Persist the interval between a check's first miss and its next executor.
  w.journal((j) => {
    j.steps![id]!.attempts = 1;
  });
  await w.drive();
  expect(w.state().hold).toBeUndefined();
  for (const n of [1, 2]) {
    await start(w);
    w.journal((j) => Object.assign(j.steps![id]!, { reason: `waiting ${n}`, due: Date.now() + n }));
    await w.drive();
    expect(w.state().hold).toBe(n === 1 ? undefined : reason);
  }
  expect(w.journal((j) => j.steps![id]!.attempts)).toBe(1);
});

test("[S1] red preparation advances a draft but repeated reads with no write do not", async () => {
  const w = await delivery("draft");
  const id = w.state().pending[0]!.steps![0]!;
  let observed = Date.now() - 100;
  const act = (phase: string) =>
    caseStep(w.rt, thread, undefined, {
      id,
      phase,
      live: {
        account: "archive",
        chat: "10",
        observed: ++observed,
        slot: "",
        journal: sha256("log"),
        current: true,
        answered: false,
        reacted: false,
      },
    });
  await start(w);
  expect((await act("prepare")).state).toBe("prepare-here");
  await w.drive();
  for (const n of [1, 2]) {
    await start(w);
    expect((await act("readback")).state).toBe("reconcile");
    await w.drive();
    expect(w.state().hold).toBe(n === 1 ? undefined : reason);
  }
});

test("[S1] keep one refusal waits the usual interval, then a confirmed step drains the queue", async () => {
  const w = await delivery("validate");
  const head = w.state().pending[0]!;
  await start(w);
  const action = { id: head.steps![0]!, phase: "run", evidence: "changed" };
  for (let n = 0; n < 2; n++)
    await expect(caseStep(w.rt, thread, undefined, action)).rejects.toThrow("Evidence changed");
  const now = Date.now();
  await w.drive();
  expect(w.state().due).toBeGreaterThanOrEqual(now + retryMs);
  expect(w.state().due).toBeLessThanOrEqual(Date.now() + retryMs);
  await w.drive();
  expect(w.sends).toHaveLength(1);
  await start(w);
  await confirm(w, action.id);
  await w.drive();
  expect(w.state()).toMatchObject({ pending: [], done: [head.id] });
  expect(w.notices()).toEqual([]);
});

test("[S1] keep polls and unrelated turns spend no retries while the second turn is outstanding", async () => {
  const w = await delivery("validate");
  await unchanged(w);
  w.on.send = "silent";
  await start(w);
  w.turn(thread, [{ text: "unrelated" }], "answer", "");
  await w.drive();
  await w.drive();
  expect(w.state().flight).toBeDefined();
  expect(w.notices()).toEqual([]);
  await confirm(w, w.state().pending[0]!.steps![0]!);
  const input = { type: "text", text: w.sends[1]!.text };
  w.turn(thread, [input]);
  await w.drive();
  expect(w.state().pending).toHaveLength(0);
  expect(w.sends).toHaveLength(2);
});

test("[S1] keep two unusable check results end the step within one delivery turn", async () => {
  const w = await delivery("extract");
  await start(w);
  const id = w.state().pending[0]!.steps![0]!;
  let calls = 0;
  const out = await caseStep(w.rt, thread, undefined, { id, phase: "run" }, async () => {
    calls++;
    return { text: "invalid", executor: "thr_check", model: "one", ms: 1 };
  });
  expect(out.state).toBe("insufficient");
  expect(calls).toBe(2);
  await w.drive();
  expect(w.state().pending).toHaveLength(0);
  expect(w.notices()).toEqual([]);
});
