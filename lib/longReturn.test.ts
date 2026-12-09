// AGT-215: a worker's result for another agent's request goes back whole:
// the asker cannot open the work's thread for «the rest» (02.12).

import { expect, test } from "bun:test";
import { ask, drainReturns, setReturnScheduler } from "./exchange.ts";
import { fakeRuntime } from "./fakes.ts";
import { newAgentJson } from "./store.ts";
import type { TurnOutcome } from "./turns.ts";
import type { Task, UserEntry } from "./types.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
type Outcome = (slug: string, task: Task, o: TurnOutcome) => Promise<void>;
const ASKER = "asker-215";
const DOER = "doer-215";

test("AGT-215: an 8,000-character worker result reaches the asking desk uncut; the card keeps its 6,000 cut", async () => {
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({ id: a.threadId, environmentId: null }),
    send: async () => ({ delivery: "sent", messageSequence: 1 }),
  });
  for (const [slug, name] of [
    [ASKER, "Asker"],
    [DOER, "Doer"],
  ] as const)
    await rt.store.create(newAgentJson({ slug, name }), "Rules.");
  setReturnScheduler(() => undefined);
  rt.chatSend = (async (
    slug: string,
    input: { text: string; sender: UserEntry["sender"]; clientKey: string },
  ) =>
    rt.store.run(slug, async () =>
      rt.store.append(slug, {
        kind: "user",
        text: input.text,
        clientKey: input.clientKey,
        sender: input.sender,
        replyTo: null,
        attachments: [],
        delivery: "sent",
        queuedMessageId: null,
        messageSequence: 1,
        intentSeq: 0,
        stateRange: null,
        historyFor: null,
        tasksHash: null,
      }),
    )) as unknown as Rt["chatSend"];
  expect(
    await ask(rt, ASKER, { agent: "Doer", request: "Full report." }, { direct: true }),
  ).toEqual({ state: "sent" });
  const x = rt.store.require(ASKER).exchanges.items[0];
  const task = {
    ref: "t_lr2151",
    revision: 1,
    title: "Report",
    kind: "code",
    state: "running",
    threadId: "thr_doer",
    environmentId: "env_x",
    eventCursor: 0,
    wake: false,
    brief: "b",
    model: "m",
    modelLabel: "M",
    provider: "p",
    reasoning: null,
    authorised: [],
    needsYou: null,
    result: null,
    createdAt: new Date().toISOString(),
    exchange: { id: x?.id, asker: ASKER, depth: 1, chain: [ASKER, DOER] },
  } as unknown as Task;
  rt.store.require(DOER).tasks.tasks.push(task);
  const body = `${"A paragraph of the report that matters.\n\n".repeat(500)}THE-END`;
  expect(body.length).toBeGreaterThan(18_000);
  const onOutcome = (rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.bind(rt);
  await rt.store.run(DOER, () =>
    onOutcome(DOER, task, {
      turnId: "u1",
      status: "completed",
      text: `STATUS: done\n${body}\nDETAILS:\nVerified with bun test.`,
      error: null,
      seq: 5,
      ranMs: 1,
    } as TurnOutcome),
  );
  await drainReturns(rt);
  const got = rt.store
    .view(ASKER)
    .filter((e): e is UserEntry => e.kind === "user" && e.sender.kind === "agent")
    .at(-1);
  expect(got?.sender).toMatchObject({ returnOf: { kind: "result" } });
  expect(got?.text).toContain("THE-END");
  expect(got?.text).not.toContain("The rest is in the work");
  // The work's own card and stored result keep the 6,000 cut.
  expect(task.result?.text).toContain("The rest is in the work");
  expect(task.result?.text).toContain("DETAILS:\nVerified with bun test.");
  expect(got?.text).toContain("DETAILS:\nVerified with bun test.");
  const card = rt.store.view(DOER).find((e) => e.kind === "task" && e.event === "result");
  expect(card).toMatchObject({ details: "Verified with bun test." });
  expect(card?.text).not.toContain("bun test");
});
