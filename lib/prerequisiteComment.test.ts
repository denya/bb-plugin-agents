import { afterEach, expect, test } from "bun:test";
import { cardIo, setCardIo } from "./cardComment.ts";
import { ask, releaseAsks, setReturnScheduler } from "./exchange.ts";
import { userTurn } from "./fakes.ts";
import { A, B, C, CARD, handoffWorld, receive, work } from "./handoffWorld.ts";
import { Store } from "./store.ts";
import { startTask } from "./tasks.ts";
import { WORK_BRIEF_LIMIT } from "./workBrief.ts";

const original = cardIo();
afterEach(() => {
  setCardIo(original);
  setReturnScheduler((run) => setTimeout(run, 0));
});
const words = "Keep the original order.";
const request = "Compare both versions.";
const result = `First line.\n${"q".repeat(32000)}\nLast line.`;

async function delayed(remote: boolean, text = result) {
  const w = await handoffWorld();
  const { rt, store, comments } = w;
  await userTurn(store, A, words);
  await ask(rt, A, { agent: B, request: "Find both versions." });
  const first = store.require(A).exchanges.items[0];
  if (!first) throw new Error("Missing prerequisite");
  expect(await ask(rt, A, { agent: C, request, after: first.id, card: CARD })).toMatchObject({
    state: "deferred",
  });
  expect(comments).toHaveLength(1);
  expect(comments[0]).not.toContain(text);
  Object.assign(first, {
    state: "resolved",
    resolution: "answered",
    replies: [
      {
        key: "one",
        kind: "answer",
        title: null,
        from: B,
        text,
        at: new Date().toISOString(),
        tainted: true,
      },
    ],
  });
  await releaseAsks(rt);
  const reopened = new Store(w.root);
  await reopened.loadAll();
  store.require(A).exchanges = reopened.require(A).exchanges;
  receive(w, C);
  if (remote)
    rt.planWhere = async () => ({
      projectId: "proj_x",
      environment: { type: "host", hostId: "remote", workspace: { type: "personal" } },
    });
  return w;
}

test("[S1] red a remote worker can read the entire late result in its confirmed REQUEST", async () => {
  const { rt, store, comments } = await delayed(true);
  const { ref } = await startTask(rt, C, work);
  const brief = store.task(C, ref)?.brief ?? "";
  expect(brief.length).toBeLessThanOrEqual(WORK_BRIEF_LIMIT);
  expect(brief).toContain(`Card ${CARD}, comment comment-2 (REQUEST)`);
  expect(brief).toContain("stands whole in the REQUEST comments");
  expect(brief).not.toContain("Full text (");
  expect(comments).toHaveLength(2);
  const body = comments[1] ?? "";
  expect(body).toStartWith("REQUEST\n");
  expect(body).not.toContain("Full text (");
  expect(body.split(request)).toHaveLength(2);
  expect(body.split(words)).toHaveLength(2);
  expect(body.split(result).length).toBe(2);
  expect(body).not.toContain("the result stands whole in the REQUEST of");
});

test("[S1] red a local worker keeps its file and the card gives no false location", async () => {
  const { rt, store, comments } = await delayed(false);
  const { ref } = await startTask(rt, C, work);
  const brief = store.task(C, ref)?.brief ?? "";
  const path = brief.match(/Full text \(\d+ characters\): ([^\n]+)/)?.[1];
  if (!path) throw new Error("Missing worker file");
  expect((await Bun.file(path).text()).includes(result)).toBe(true);
  expect(comments[1]?.includes("the result stands whole in the REQUEST of")).toBe(false);
});

test("[S1] keep no remote work is queued without confirmation of the worker REQUEST", async () => {
  const { rt, store } = await delayed(true);
  setCardIo({ ...cardIo(), comment: async () => ({ ok: false, detail: "board unavailable" }) });
  await expect(startTask(rt, C, work)).rejects.toThrow("board unavailable");
  expect(store.require(C).tasks.tasks).toHaveLength(0);
});

test("[S1] keep a short prerequisite stays inline and appears once in the worker REQUEST", async () => {
  const short = "Both versions were found.";
  const { rt, store, comments } = await delayed(true, short);
  const { ref } = await startTask(rt, C, work);
  for (const text of [store.task(C, ref)?.brief, comments[1]])
    expect(text?.split(short)).toHaveLength(2);
});

test("[S1] keep a large original result already readable on the card is not posted twice", async () => {
  const w = await handoffWorld();
  const { rt, store, comments } = w;
  await userTurn(store, A, words);
  const { ref } = await startTask(rt, A, work);
  const task = store.task(A, ref);
  if (!task) throw new Error("Missing work");
  Object.assign(task, { state: "done", result: { status: "done", text: result } });
  await ask(rt, A, { agent: C, request, card: CARD, about: ref });
  receive(w, C);
  await startTask(rt, C, work);
  expect(comments).toHaveLength(2);
  expect(comments[0]?.includes(result)).toBe(true);
  expect(comments[1]?.includes(result)).toBe(false);
});
