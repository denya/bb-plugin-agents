// AGT-557: a worker's thread shows a person's words; the model gets the whole
// instruction as before. Its header says what the work is and how it ended.
import { expect, test } from "bun:test";
import { handoffContext } from "./exchange.ts";
import { fakeRuntime, userTurn } from "./fakes.ts";
import { queuedRowText } from "./queuedTells.ts";
import { newAgentJson } from "./store.ts";
import { startTask, tellTask } from "./tasks.ts";
import { threadHead } from "./threadHead.ts";
import { shownWords, taskWords, workerText } from "./threadMessage.ts";
import type { Task } from "./types.ts";

type Part = { type: string; text?: string; visibility?: string };
const shown = (input: Part[]) => input.filter((p) => p.visibility !== "agent-only");

async function world() {
  const starts: Part[][] = [];
  const sends: Part[][] = [];
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_w", providerId: "codex", status: "idle" }),
    spawn: async (a: { input: Part[] }) => {
      starts.push(a.input);
      return { id: "thr_w" };
    },
    send: async (a: { input: Part[] }) => {
      sends.push(a.input);
      return { ok: true, delivery: "sent" };
    },
  });
  return { rt, starts, sends, rec: store.require("s") };
}

const work = {
  title: "Check the site",
  kind: "text" as const,
  brief: "Open the site and list the broken links.",
  where: { mode: "scratch" as const },
  provider: "codex",
  model: "w",
};

test("the first message and a follow-up show exactly the user's words; the model gets the whole brief", async () => {
  const { rt, starts, sends, rec } = await world();
  await userTurn(rt.store, "s", "Проверь сайт, там что-то сломалось");
  const { ref } = await startTask(rt, "s", work);
  const task = rec.tasks.tasks.find((t) => t.ref === ref) as Task;
  const first = starts[0] as Part[];
  expect(first[0]).toEqual({
    type: "text",
    text: task.brief,
    mentions: [],
    visibility: "agent-only",
  } as never);
  expect(task.brief).toContain(work.brief);
  expect(shown(first).map((p) => p.text)).toEqual(["Проверь сайт, там что-то сломалось"]);

  task.state = "done";
  await userTurn(rt.store, "s", "и на телефоне тоже");
  await tellTask(rt, "s", { ref, message: "Repeat it at phone width.", mode: "queue" });
  const next = sends.at(-1) as Part[];
  expect(next[0]?.visibility).toBe("agent-only");
  expect(next[0]?.text).toContain("Repeat it at phone width.");
  expect(next[0]?.text).toContain("и на телефоне тоже");
  expect(shown(next).map((p) => p.text)).toEqual(["и на телефоне тоже"]);

  // Kept from here on: the worker knows its own thread is the lasting one.
  const note = "put this very thread in the user's BB list";
  expect(next[0]?.text).not.toContain(note);
  const keep = async () => {
    task.state = "done";
    await userTurn(rt.store, "s", "заведи под это постоянный тред");
    await tellTask(rt, "s", { ref, message: "Go on.", mode: "queue", keep: "you asked" });
    return sends.at(-1)?.[0]?.text;
  };
  expect(await keep()).toContain(note);
  expect(await keep()).not.toContain(note);
});

test("work no person started shows who asks for what; a routine's line is the same every run", async () => {
  const { rt } = await world();
  await rt.store.create(newAgentJson({ slug: "t", name: "Tess" }), "");
  const by = { kind: "agent" as const, slug: "t" };
  expect(shownWords(rt, "s", by, undefined, "Find the cause\nlong text")).toBe(
    "Tess: Find the cause",
  );
  expect(shownWords(rt, "s", by, "ну давай", "Find the cause")).toBe(
    "Tess: Find the cause\n\nну давай",
  );
  expect(handoffContext(rt, "s")).toEqual({});
  const run = {
    title: "x",
    brief: "Result language: Russian",
    routine: { title: "Почта" },
  } as Task;
  expect(taskWords(run)).toBe("Рутина «Почта»");
});

test("a row saved by an earlier build keeps its one-part shape; a queued row shows the visible part", async () => {
  const { rt } = await world();
  expect(workerText(rt, "all", undefined)).toEqual([{ type: "text", text: "all", mentions: [] }]);
  expect(workerText(rt, "note", "")).toHaveLength(1);
  expect(queuedRowText({ content: workerText(rt, "the brief", "слова") })).toBe("слова");
});

test("the thread's header: what waits on the user, how it ended, why it is in the list", () => {
  const t = {
    title: "Trip to Rome",
    language: "English",
    state: "done",
    result: { status: "done", text: "VERDICT: ok\n**Booked** for 3 May.", turnId: null },
    matter: { key: "k", title: "Rome", uses: 1, lastUseAt: "", shown: true, keep: "every trip" },
  } as unknown as Task;
  expect(threadHead(t)).toEqual({
    about: "Trip to Rome",
    language: "English",
    state: "done",
    label: "Done",
    text: "Booked for 3 May.",
    why: "In BB's list because: every trip",
  });
  const asks = { type: "question", text: "Booked the train.\n\nWhich hotel?", interactionId: null };
  expect(threadHead({ ...t, state: "needs_you", needsYou: asks } as unknown as Task)).toMatchObject(
    { state: "you", text: "Which hotel?" },
  );
  const allow = { type: "approval", text: "approval: run `git push origin main`" };
  expect(threadHead({ ...t, needsYou: allow } as unknown as Task).text).toBe("allow a command");
  const first = { ...t, language: undefined, brief: "x\n\nResult language: Russian" };
  expect(threadHead(first as unknown as Task).label).toBe("Готово");
  expect(threadHead({ ...t, state: "running" })).toMatchObject({ state: "work", text: "" });
});
