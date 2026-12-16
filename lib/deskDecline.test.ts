// AGT-559 (D-125): the user's yes runs the command. The plugin says why it declined a
// front desk's command, the yes reaches the work word for word, a refusal after it is one
// honest line, and a delete in the work's own folder does not reach the user.
import { expect, test } from "bun:test";
import { refusedAfterYes, refusedEnvelope } from "./blocked.ts";
import { askChoiceAnywhere, tapChoice } from "./choices.ts";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { DESK_DECLINED, DESK_READ_DECLINED } from "./runtime.ts";
import { buildSeed } from "./seed.ts";
import { startTask } from "./tasks.ts";
import type { Task } from "./types.ts";

const COMMAND = 'bb settings completed-turns claude-code collapse; echo "exit=$?"';
const card = (subject: Record<string, unknown>, id = "pint_agt559a") => ({
  id,
  status: "pending",
  origin: { kind: "provider", providerId: "claude-code" },
  payload: {
    kind: "approval",
    subject: { cwd: null, ...subject },
    reason: "Collapse finished Claude turns in BB",
    availableDecisions: ["allow_once", "allow_for_session", "deny"],
  },
});

async function world() {
  const log: string[] = [];
  const { rt, store } = await fakeRuntime(
    {
      interactions: {
        list: async () => [],
        resolve: async (a: { resolution: { decision: string } }) => {
          log.push(a.resolution.decision);
          return {};
        },
      },
      send: async (a: { threadId: string; mode: string; input: Array<{ text: string }> }) => {
        log.push(`${a.threadId} ${a.mode}: ${a.input[0]?.text}`);
        return { delivery: "sent", messageSequence: 1 };
      },
    },
    { environments: { get: async () => ({ path: "/srv/ws/thr_a" }) } },
  );
  rt.settings.maxWorkers = 0;
  const raise = async (threadId: string, c: ReturnType<typeof card>) => {
    rt.onInteractionPending({ id: threadId } as never, c as never);
    await store.run("s", async () => undefined);
  };
  return { rt, store, log, raise };
}

const ask = { question: "Включить сворачивание?", options: ["Включить", "Не надо"] };

test("a declined desk command is explained in the same turn, and a card for the user waits once", async () => {
  const { rt, store, log, raise } = await world();
  await userTurn(store, "s", "ну давай сделай");
  await raise("thr_fd", card({ kind: "command", command: COMMAND }));
  expect(log).toEqual(["deny", `thr_fd steer-if-active: ${DESK_DECLINED}`]);
  await expect(askChoiceAnywhere(rt, "s", ask)).rejects.toThrow("the plugin itself declined");
  expect(store.require("s").exchanges.choices ?? []).toHaveLength(0);
  // A question about something else is asked on the next call.
  expect((await askChoiceAnywhere(rt, "s", ask)).id).toStartWith("c_");
  // A later turn is not held back by an earlier turn's refusal.
  await raise("thr_fd", card({ kind: "command", command: COMMAND }, "pint_agt559b"));
  await userTurn(store, "s", "другое");
  expect((await askChoiceAnywhere(rt, "s", { ...ask, question: "Другое?" })).id).toBeTruthy();
});

test("a declined read of a possible secret is not handed to a task", async () => {
  const { log, raise } = await world();
  await raise("thr_fd", card({ kind: "tool_use", tool: "read", itemId: "i1" }));
  expect(log).toEqual(["deny", `thr_fd steer-if-active: ${DESK_READ_DECLINED}`]);
  expect(DESK_READ_DECLINED).not.toContain("Start a task");
});

test("the desk's rules say whose refusal it is", () => {
  const seed = buildSeed({
    name: "S",
    identity: "",
    notes: [],
    state: "",
    bindings: [],
    projectName: () => null,
  });
  expect(seed).toContain(
    '"Permission request denied" on your own command is this plugin\'s refusal',
  );
});

test("one tap: the worker gets the question, the answer and the command; the same step is not asked again", async () => {
  const { rt, store } = await world();
  await userTurn(store, "s", "сделай");
  const { id } = await askChoiceAnywhere(rt, "s", { ...ask, consent: 0, action: COMMAND });
  expect(await tapChoice(rt, "s", id, 0)).toMatchObject({ ok: true });
  const tap = store.view("s").find((e) => e.kind === "user" && e.choice === id);
  startTurn(store.require("s").agent.frontDesk, tap?.id ?? null);
  const start = async (title: string) => {
    const { ref } = await startTask(rt, "s", {
      title,
      brief: "",
      kind: "other",
      where: { mode: "scratch" },
      separate: true,
    } as never);
    return store.task("s", ref) as Task;
  };
  const task = await start("Collapse");
  expect(task.brief).toContain(
    "«Включить» — tapped in the chat as the answer to: «Включить сворачивание?»",
  );
  expect(task.brief).toContain(`This approves exactly: «${COMMAND}»`);
  expect(task.approvedStep).toBe(COMMAND);
  expect(task.brief).toContain(`./${task.workDir}/`);
  // The user's words instead of a tap: carried whole, with no stored step.
  await userTurn(store, "s", "Включить, включить");
  const spoken = await start("By words");
  expect(spoken.brief).toContain("Включить, включить");
  expect(spoken.approvedStep).toBeUndefined();
});

test("a check's refusal after the yes is one line, no question; a step not yet approved is still asked", () => {
  const b = { kind: "step" as const, value: `run \`${COMMAND}\`` };
  const env = {
    status: "question",
    text: "Сделано: остальное готово.\n\nКоманда не выполнена. Разрешить?",
    options: ["Разрешить", "Не надо"],
    action: COMMAND,
  };
  const r = refusedAfterYes({ approvedStep: COMMAND }, b);
  if (!r) throw new Error("the approved step was not recognised");
  const out = refusedEnvelope(env, r, "Russian");
  expect(out.status).toBe("failed");
  expect(out.text).toStartWith("Не получилось: ");
  expect(out.text).toEndWith("Сделано: остальное готово.");
  expect(out.text).not.toContain("Разрешить?");
  expect(out.options).toBeUndefined();
  expect(
    refusedAfterYes({ approvedStep: COMMAND }, { kind: "step", value: "git push" }),
  ).toBeNull();
  expect(refusedAfterYes({}, b)).toBeNull();
  expect(refusedAfterYes({ approvedStep: COMMAND }, { kind: "step", value: "bb" })).toBeNull();
  // A step answered before and asked again ends the same way; a finished result stays as it is.
  const again = refusedAfterYes(
    { blockedAnswered: ["step git push"] },
    { kind: "step", value: "git push" },
  );
  if (!again) throw new Error("the answered step was not recognised");
  expect(refusedEnvelope(env, again, "Russian").status).toBe("failed");
  const done = { status: "done", text: "Готово." };
  expect(refusedEnvelope(done, again, "Russian")).toEqual(done);
});

test("a worker's delete by a relative path comes back once for the full path, then goes on as a card", async () => {
  const { rt, store, log, raise } = await world();
  const task = {
    ref: "t_agt559",
    title: "Spec",
    state: "running",
    threadId: "thr_w",
    environmentId: "env_a",
    workDir: "work-20261216-134608-93y",
    provider: "claude-code",
    revision: 1,
    needsYou: null,
    createdAt: new Date().toISOString(),
  } as unknown as Task;
  store.require("s").tasks.tasks.push(task);
  rt.roles.set("thr_w", { slug: "s", role: "worker", ref: task.ref });
  const command = "rm -rf agents; git clone -q --template= /srv/code/repo agents; cd agents && ls";
  await raise("thr_w", card({ kind: "command", command }));
  expect(task.needsYou).toBeNull();
  expect(log[0]).toBe("deny");
  expect(log[1]).toContain("Your own work folder is /srv/ws/thr_a/work-20261216-134608-93y.");
  await raise("thr_w", card({ kind: "command", command }, "pint_agt559c"));
  expect(task.needsYou).toMatchObject({ type: "approval", interactionId: "pint_agt559c" });
  expect(log.filter((l) => l === "deny")).toHaveLength(1);
});
