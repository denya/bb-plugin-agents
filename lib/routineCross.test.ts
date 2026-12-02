// Lead 02.12 (P0, owner): told in one agent's chat to fix two other agents'
// routines so they do not clash, the agent changes both itself, with no
// prompt to the user; or it hands the change on with agents_ask and the owner
// applies it without asking the user again.
import { expect, test } from "bun:test";
import { forgetTaint } from "./ask.ts";
import { ask, exchangeRefusal, setReturnScheduler } from "./exchange.ts";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { onRoutinesOf, routineDo, saveRoutine } from "./routines.ts";
import { newAgentJson } from "./store.ts";
import type { UserEntry } from "./types.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
const HELPER = "cross-helper";
const X = "cross-x";
const Y = "cross-y";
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

const daily = (title: string, cron: string) => ({
  title,
  label: "every day",
  when: { type: "cron" as const, cron },
  brief: "Read the shared chat and report new items.",
});

async function world() {
  forgetTaint();
  const { rt, store } = await fakeRuntime({});
  for (const [slug, name] of [
    [HELPER, "Helper"],
    [X, "Xavier"],
    [Y, "Yara"],
  ] as const)
    await store.create(newAgentJson({ slug, name }), "Rules.");
  setReturnScheduler(() => undefined);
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
  // Each agent's routine, saved in the user's own message in its chat: both at 9:00.
  const ids: Record<string, string> = {};
  for (const slug of [X, Y]) {
    await userTurn(store, slug, "каждый день в 9 читай общий чат");
    const out = await saveRoutine(rt, slug, daily(`Chat ${slug}`, "0 9 * * *"));
    if (!("id" in out)) throw new Error(JSON.stringify(out));
    ids[slug] = out.id;
  }
  return { rt, store, ids };
}

const cronOf = (rt: Rt, slug: string, id: string) =>
  (rt.store.require(slug).routines.routines.find((r) => r.id === id)?.trigger as { cron?: string })
    ?.cron;

test("direct: from one agent's chat the user's command changes two other agents' routines, no prompt", async () => {
  const { rt, store, ids } = await world();
  await userTurn(store, HELPER, "поправь рутины Xavier и Yara, чтобы не конфликтовали");
  for (const [name, slug, cron] of [
    ["Xavier", X, "0 8 * * *"],
    ["Yara", Y, "30 9 * * *"],
  ] as const) {
    const out = await onRoutinesOf(rt, HELPER, name, true, (target, other) =>
      saveRoutine(
        rt,
        target,
        { id: ids[slug], ...daily(`Chat ${slug}`, cron) },
        Date.now(),
        other ? { tainted: false } : undefined,
      ),
    );
    expect(out).toMatchObject({ id: ids[slug], state: "on" });
    expect(cronOf(rt, slug, ids[slug] as string)).toBe(cron);
  }
  // Pause, resume and the rest go the same way.
  await onRoutinesOf(rt, HELPER, "Yara", true, (t, o) =>
    routineDo(rt, t, { id: ids[Y] as string, action: "pause" }, Date.now(), o),
  );
  expect(rt.store.require(Y).routines.routines[0]?.paused).toBe("user");
});

test("without the user's say, another agent's routines are refused (reading them is fine)", async () => {
  const { rt, store, ids } = await world();
  // A wake: no message from the user behind the turn.
  store.require(HELPER).tasks.tasks.push({
    ref: "t_w0001",
    title: "w",
    state: "done",
    revision: 1,
  } as never);
  startTurn(store.require(HELPER).agent.frontDesk, "wake:t_w0001:1");
  await expect(
    onRoutinesOf(rt, HELPER, "Xavier", true, (t, o) =>
      saveRoutine(rt, t, { id: ids[X], ...daily("x", "0 7 * * *") }, Date.now(), {
        tainted: o,
      }),
    ),
  ).rejects.toThrow("user's own message");
  expect(cronOf(rt, X, ids[X] as string)).toBe("0 9 * * *");
  expect(await onRoutinesOf(rt, HELPER, "Xavier", false, async (t) => t)).toBe(X);
});

test("hand-off: the owner applies a change asked with the user's words, without asking the user again", async () => {
  const { rt, store, ids } = await world();
  await userTurn(store, HELPER, "поправь рутины Xavier и Yara, чтобы не конфликтовали, я разрешаю");
  const sent = await ask(rt, HELPER, {
    agent: "Xavier",
    request: "Move your daily chat routine to 8:00 so it does not clash with Yara's.",
  });
  expect(sent).toMatchObject({ state: "sent" });
  const inX = [...store.view(X)].reverse().find((e) => e.kind === "user") as UserEntry;
  startTurn(store.require(X).agent.frontDesk, inX.id);
  expect(exchangeRefusal(rt, X, "agents_routine_save", {})).toBeNull();
  const out = await saveRoutine(rt, X, { id: ids[X], ...daily(`Chat ${X}`, "0 8 * * *") });
  expect(out).toMatchObject({ id: ids[X], state: "on" });
  expect(cronOf(rt, X, ids[X] as string)).toBe("0 8 * * *");
});
