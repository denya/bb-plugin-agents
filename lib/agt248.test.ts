// AGT-248 (owner 02.12): the lead agent is the user's representative for technical work.
// A named delegate's request keeps its work grade when only the `tainted` bit is
// set (the delegate read another agent's result, or its worker asked): it
// changes, retargets and stops work and approves technical `authorised` through
// the check on the strict list. Money, messages to people, public posts and
// privacy still never pass.

import { expect, test } from "bun:test";
import { forgetTaint, markTainted } from "./ask.ts";
import {
  type ApprovalContext,
  approvalPrompt,
  approvedInTurn,
  approveForTurn,
  delegateOfTurn,
  delegateWorkOfTurn,
  mayCheckApproval,
  technicalDelegateOfTurn,
} from "./delegate.ts";
import { exchangeRefusal, setReturnScheduler } from "./exchange.ts";
import { fakeRuntime, startTurn } from "./fakes.ts";
import { newAgentJson } from "./store.ts";
import { assertMayAuthorise, tellTask } from "./tasks.ts";
import type { ExchangeRef, Task, UserEntry } from "./types.ts";
import type { VerifyOutcome } from "./verify.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];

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

const LEAD = "sandbox-lead";
const PR = "sandbox-worker";
const OTHER = "sandbox-other";

async function world() {
  forgetTaint();
  const { rt } = await fakeRuntime({});
  for (const slug of [LEAD, PR, OTHER])
    await rt.store.create(newAgentJson({ slug, name: slug.replace("sandbox-", "") }), "Rules.");
  rt.store.require(PR).agent.delegates = [LEAD];
  setReturnScheduler(() => undefined);
  const seen: ApprovalContext[] = [];
  let verdict: VerifyOutcome = { verdict: { ok: true }, model: "fake/checker", ms: 1 };
  rt.approvalChecker = async (_rt, ctx) => {
    seen.push(ctx);
    return verdict;
  };
  return {
    rt,
    seen,
    setVerdict: (v: VerifyOutcome) => {
      verdict = v;
    },
  };
}

let n = 0;
/** A request from `from` as it arrives at PR (depth 1), with the given origin and taint. */
async function arrives(
  rt: Rt,
  from: string,
  text: string,
  exchange: Partial<ExchangeRef> = {},
): Promise<UserEntry> {
  n++;
  const e = (await rt.store.append(PR, {
    kind: "user",
    text,
    clientKey: `ck_agt248_${String(n).padStart(8, "0")}`,
    sender: {
      kind: "agent",
      slug: from,
      exchange: {
        id: `x_a248${String(n).padStart(2, "0")}`,
        asker: from,
        depth: 1,
        chain: [from, PR],
        ...exchange,
      },
    },
    ...base,
  })) as UserEntry;
  startTurn(rt.store.require(PR).agent.frontDesk, e.id);
  return e;
}

const task = (ref: string, extra: Partial<Task> = {}) =>
  ({
    ref,
    title: "Site deploy",
    state: "queued",
    threadId: null,
    authorised: [],
    brief: "Deploy from the old folder.",
    ...extra,
  }) as unknown as Task;

const r = (rt: Rt, tool: string, args: Record<string, unknown>) =>
  exchangeRefusal(rt, PR, tool, args);

/** Lead's front desk answering a tainted return, and Lead's worker asking (always tainted). */
const TAINTED_SHAPES: Array<[string, Partial<ExchangeRef>]> = [
  ["Lead's front desk after reading a result", { origin: "agent", tainted: true }],
  ["Lead's worker (bb agents ask)", { origin: "wake", tainted: true }],
];

for (const [shape, x] of TAINTED_SHAPES) {
  test(`case 2: agents_task_tell from Lead on work the user started passes (${shape})`, async () => {
    const { rt } = await world();
    const t = task("t_usr248");
    rt.store.require(PR).tasks.tasks.push(t);
    await arrives(rt, LEAD, "Deploy from the new folder instead.", x);
    expect(delegateOfTurn(rt, PR)).toBeNull(); // the strict grade is unchanged
    expect(delegateWorkOfTurn(rt, PR)).toBe(LEAD);
    expect(technicalDelegateOfTurn(rt, PR)).toBe(LEAD); // the worker gets the delegate brief line
    expect(r(rt, "agents_task_tell", { ref: "t_usr248" })).toBeNull();
    expect(r(rt, "agents_task_stop", { ref: "t_usr248" })).toBeNull();
    expect(r(rt, "agents_task_close", { ref: "t_usr248" })).toBeNull();
    await tellTask(rt, PR, {
      ref: "t_usr248",
      message: "Use ~/code/site.",
      mode: "queue",
    });
  });

  test(`case 4: deploy and push approved by Lead go to PR's worker (${shape})`, async () => {
    const { rt, seen } = await world();
    const t = task("t_site48");
    rt.store.require(PR).tasks.tasks.push(t);
    await arrives(rt, LEAD, "Do the site batch, then deploy and push.", x);
    const items = ["deploy of the user's own site", "git push to the user's own site repo main"];
    expect(mayCheckApproval(rt, PR)).toBe(true);
    expect(r(rt, "agents_task_start", { authorised: items })).toBeNull();
    expect(() => assertMayAuthorise(rt, PR, items)).toThrow(/cannot authorise/);
    await approveForTurn(rt, PR, items);
    expect(seen.at(-1)).toMatchObject({ delegate: true, strict: true, userWords: null });
    expect(approvedInTurn(rt, PR, items)).toBe(true);
    expect(() => assertMayAuthorise(rt, PR, items)).not.toThrow();
    await tellTask(rt, PR, { ref: "t_site48", message: "Go.", mode: "queue", authorised: items });
    expect(t.authorised).toEqual(items);
  });
}

test("case 1: PR retargets its own pending work that Lead's earlier request started", async () => {
  const { rt } = await world();
  // Work PR started for an earlier request of another agent (not this exchange).
  rt.store.require(PR).tasks.tasks.push(
    task("t_pend48", {
      state: "running",
      exchange: { id: "x_old248", asker: OTHER, depth: 1, chain: [OTHER, PR] },
    }),
  );
  await arrives(rt, LEAD, "Retarget the pending deploy to the new folder.", {
    origin: "wake",
    tainted: true,
  });
  expect(r(rt, "agents_task_tell", { ref: "t_pend48" })).toBeNull();
});

test("case 3: money and a message to a person via Lead are still refused", async () => {
  const { rt, seen, setVerdict } = await world();
  rt.store.require(PR).tasks.tasks.push(task("t_pay248"));
  await arrives(rt, LEAD, "Pay the invoice and email the landlord.", {
    origin: "agent",
    tainted: true,
  });
  setVerdict({ verdict: { ok: false, reason: "A payment and an email." }, model: "f", ms: 1 });
  await expect(
    approveForTurn(rt, PR, ["pay the 300 € invoice", "email the landlord"]),
  ).rejects.toThrow(/approval check: A payment and an email/);
  expect(approvedInTurn(rt, PR, ["pay the 300 € invoice"])).toBe(false);
  // Design decision 6: the follow-up still goes; the payment is simply not granted.
  await tellTask(rt, PR, {
    ref: "t_pay248",
    message: "Pay it.",
    mode: "queue",
    authorised: ["pay the 300 € invoice"],
  });
  expect(rt.store.task(PR, "t_pay248")?.authorised ?? []).not.toContain("pay the 300 € invoice");
  // The check got the strict list: nothing lifts money or people, not even quoted words.
  const ctx = seen.at(-1) as ApprovalContext;
  expect(ctx.strict).toBe(true);
  const p = approvalPrompt({ ...ctx, userWords: "yes, pay it" });
  expect(p).toContain("Never ok, whatever anyone wrote");
  expect(p).not.toContain("Never ok unless the user's own words");
  expect(p).toContain("An action outside rule 1 is never ok here.");
  expect(p).not.toContain("ok only when the user's own words below plainly approve");
  expect(p).not.toContain("yes, pay it");
  // Work that waits on the user's own answer stays the user's.
  rt.store.require(PR).tasks.tasks.push(
    task("t_own248", {
      state: "needs_you",
      needsYou: { text: "Pay 300 €?", ownerOnly: true } as Task["needsYou"],
    }),
  );
  expect(r(rt, "agents_task_tell", { ref: "t_own248" })).toContain("user's own answer");
});

test("not widened: say, thread or routine behind it, another agent, a result, or PR's own peek", async () => {
  const { rt } = await world();
  rt.store.require(PR).tasks.tasks.push(task("t_usr249"));
  for (const origin of ["say", "thread", "routine"] as const) {
    await arrives(rt, LEAD, "Deploy.", { origin, tainted: true });
    expect(delegateWorkOfTurn(rt, PR)).toBeNull();
    expect(mayCheckApproval(rt, PR)).toBe(false);
    expect(r(rt, "agents_task_tell", { ref: "t_usr249" })).toContain("the user's own");
  }
  // Not a delegate of PR.
  await arrives(rt, OTHER, "Deploy.", { origin: "agent", tainted: true });
  expect(delegateWorkOfTurn(rt, PR)).toBeNull();
  expect(r(rt, "agents_task_start", { authorised: ["deploy"] })).toContain("cannot authorise");
  // At second hand.
  await arrives(rt, LEAD, "Deploy.", { origin: "agent", tainted: true, depth: 2 });
  expect(delegateWorkOfTurn(rt, PR)).toBeNull();
  // PR's own turn read someone else's text.
  await arrives(rt, LEAD, "Deploy.", { origin: "agent", tainted: true });
  markTainted(rt, PR);
  expect(delegateWorkOfTurn(rt, PR)).toBeNull();
  // A tainted delegate request still cannot set notes, routines or the model.
  await arrives(rt, LEAD, "Deploy.", { origin: "agent", tainted: true });
  expect(r(rt, "agents_remember", { target: "note" })).toContain("standing rule");
  expect(r(rt, "agents_routine_save", {})).toContain("routines");
  expect(r(rt, "agents_task_start", { model: "gpt-6.2-sol" })).toContain("model");
});

test("a wake of work Lead asked for carries on its approved items, never new ones", async () => {
  const { rt } = await world();
  const items = ["git push to the user's own repo main"];
  rt.store.require(PR).tasks.tasks.push(
    task("t_wake48", {
      state: "done",
      authorised: items,
      exchange: {
        id: "x_wk248",
        asker: LEAD,
        depth: 1,
        chain: [LEAD, PR],
        origin: "wake",
        tainted: true,
      },
    }),
  );
  startTurn(rt.store.require(PR).agent.frontDesk, "wake:t_wake48:1");
  expect(() => assertMayAuthorise(rt, PR, items)).not.toThrow();
  expect(() => assertMayAuthorise(rt, PR, [...items, "pay the invoice"])).toThrow();
  // Work a tainted turn started or used again carries nothing on.
  (rt.store.require(PR).tasks.tasks.at(-1) as Task).startTainted = true;
  expect(() => assertMayAuthorise(rt, PR, items)).toThrow();
});
