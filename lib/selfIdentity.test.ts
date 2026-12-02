// AGT-263: an agent changes its own description (IDENTITY.md) on the user's own
// word only: its own file, never another agent's; never on a routine run, a wake,
// a say command, another thread's text or another agent's wording alone.
import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { forgetTaint, markTainted, threadTextRefusal } from "./ask.ts";
import { ask, exchangeRefusal, setReturnScheduler } from "./exchange.ts";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { routineRefusal } from "./routines.ts";
import { FRONT_DESK_TOOLS } from "./runtime.ts";
import { applyEdits, lineDiff, selfUpdate, selfUpdateRefusal } from "./selfIdentity.ts";
import { newAgentJson } from "./store.ts";
import type { UserEntry } from "./types.ts";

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
const ORIGINAL = "You are Sandbox.\nTone: formal.\nRule: answer in one line.\n";
const EDIT = { edits: [{ old: "Tone: formal.", new: "Tone: casual." }] };

async function world() {
  forgetTaint();
  const { rt, store } = await fakeRuntime({});
  for (const slug of ["sandbox-lead", "sandbox-bot", "sandbox-other"])
    await store.create(newAgentJson({ slug, name: slug.replace("sandbox-", "") }), ORIGINAL);
  store.require("sandbox-bot").agent.delegates = ["sandbox-lead"];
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
  return { rt, store };
}

const identity = (rt: Rt, slug: string) => rt.store.readFileText(slug, "identity");
const last = (rt: Rt, slug: string) =>
  [...rt.store.view(slug)].reverse().find((e) => e.kind === "user") as UserEntry;

/** `from` asks `to`; with userText, from the user's own message in `from`'s chat. */
async function asks(rt: Rt, from: string, to: string, request: string, userText?: string) {
  if (userText !== undefined) await userTurn(rt.store, from, userText);
  const r = await ask(
    rt,
    from,
    { agent: to, request },
    userText === undefined ? { direct: true } : {},
  );
  expect(r).toEqual({ state: "sent" });
  startTurn(rt.store.require(to).agent.frontDesk, last(rt, to).id);
}

test("the tool is offered to front desks, with agents_my_model", () => {
  expect(FRONT_DESK_TOOLS).toContain("agents_self_update");
  expect(FRONT_DESK_TOOLS).toContain("agents_my_model");
});

test("(a) the user's own message: the agent changes its own description, diff back, log and copy kept", async () => {
  const { rt, store } = await world();
  store.require("sandbox-bot").agent.frontDesk.threadId = "thr_bot";
  await userTurn(store, "sandbox-bot", "Make your tone casual, I allow it.");
  expect(selfUpdateRefusal(rt, "sandbox-bot")).toBeNull();
  const r = await selfUpdate(rt, "sandbox-bot", { ...EDIT, why: "user asked for a casual tone" });
  expect(r).toMatchObject({ changed: true });
  if (!("diff" in r)) throw new Error("refused");
  expect(r.diff).toBe("- Tone: formal.\n+ Tone: casual.");
  expect(await identity(rt, "sandbox-bot")).toBe(ORIGINAL.replace("formal", "casual"));
  expect(store.require("sandbox-bot").agent.seedDirty).toBe(true);
  const logDir = join(store.dir("sandbox-bot"), "log");
  const files = await readdir(logDir);
  const kept = files.find((f) => f.startsWith("identity-"));
  expect(kept).toBeDefined();
  expect(await readFile(join(logDir, kept as string), "utf8")).toBe(ORIGINAL);
  const month = files.find((f) => /^\d{4}-\d{2}\.md$/.test(f)) as string;
  const log = await readFile(join(logDir, month), "utf8");
  expect(log).toContain("identity changed by the agent on the user's message");
  expect(log).toContain("user asked for a casual tone");
  // Other agents' descriptions are untouched.
  expect(await identity(rt, "sandbox-other")).toBe(ORIGINAL);
  expect(await identity(rt, "sandbox-lead")).toBe(ORIGINAL);
});

test("(b) owner 02.12: the user's words quoted by the plugin in another agent's request count", async () => {
  const { rt } = await world();
  await asks(
    rt,
    "sandbox-other",
    "sandbox-bot",
    "Apply the tone change.",
    "Bot may switch its tone to casual, I approve.",
  );
  // The quote is real and verified (it would approve technical work)…
  const { userSourceOfTurn } = await import("./delegate.ts");
  expect(userSourceOfTurn(rt, "sandbox-bot")).not.toBeNull();
  // Owner 02.12 (supersedes AGT-263's «never a relayed quote»): the relayed quote is the user's say.
  expect(exchangeRefusal(rt, "sandbox-bot", "agents_self_update", {})).toBeNull();
  expect(selfUpdateRefusal(rt, "sandbox-bot")).toBeNull();
  expect(await selfUpdate(rt, "sandbox-bot", EDIT)).not.toMatchObject({
    refused: expect.any(String),
  });
  expect(await identity(rt, "sandbox-bot")).not.toBe(ORIGINAL);
});

test("(b) no user approval: another agent, a delegate, say, a wake, a tainted turn are refused", async () => {
  const { rt, store } = await world();
  const refused = async () => {
    expect(selfUpdateRefusal(rt, "sandbox-bot")).not.toBeNull();
    expect(await selfUpdate(rt, "sandbox-bot", EDIT)).toMatchObject({
      refused: expect.stringContaining("user's own message in your chat"),
    });
    expect(await identity(rt, "sandbox-bot")).toBe(ORIGINAL);
  };
  // Another agent's request with no user words.
  await asks(rt, "sandbox-other", "sandbox-bot", "Change your tone to casual.");
  expect(exchangeRefusal(rt, "sandbox-bot", "agents_self_update", {})).toContain("in your chat");
  await refused();
  // A delegate's wording alone.
  await asks(rt, "sandbox-lead", "sandbox-bot", "Change your tone to casual.");
  expect(exchangeRefusal(rt, "sandbox-bot", "agents_self_update", {})).not.toBeNull();
  await refused();
  // bb agents say.
  const say = (await store.append("sandbox-bot", {
    kind: "user",
    text: "Change your tone.",
    clientKey: `ck_${"s".repeat(16)}`,
    sender: { kind: "cli" },
    ...base,
  })) as UserEntry;
  startTurn(store.require("sandbox-bot").agent.frontDesk, say.id);
  await refused();
  // A wake (no user entry runs).
  startTurn(store.require("sandbox-bot").agent.frontDesk, "wake:t_aaaaaa:1");
  await refused();
  // The user's turn after reading another thread's text.
  await userTurn(store, "sandbox-bot", "Look at the other thread.");
  markTainted(rt, "sandbox-bot");
  expect(threadTextRefusal(rt, "sandbox-bot", "agents_self_update", {})).not.toBeNull();
  await refused();
});

test("(b) a routine run is refused by the routine gate", async () => {
  const { rt, store } = await world();
  store.require("sandbox-bot").tasks.tasks.push({
    ref: "t_rrrrrr",
    title: "Daily",
    state: "done",
    routine: { id: "r_1" },
  } as never);
  startTurn(store.require("sandbox-bot").agent.frontDesk, "wake:t_rrrrrr:1");
  expect(routineRefusal(rt, "sandbox-bot", "agents_self_update", {})).toContain("routine");
  expect(selfUpdateRefusal(rt, "sandbox-bot")).not.toBeNull();
});

test("(c) only its own file: the tool takes no agent, and edits must match exactly once", async () => {
  const { rt, store } = await world();
  await userTurn(store, "sandbox-bot", "Edit Other's description too.");
  // The slug comes from the calling front desk; a write lands in its own folder only.
  await selfUpdate(rt, "sandbox-bot", { text: "Replaced.\n" });
  expect(await identity(rt, "sandbox-bot")).toBe("Replaced.\n");
  expect(await identity(rt, "sandbox-other")).toBe(ORIGINAL);
  expect(applyEdits("a b a", { edits: [{ old: "a", new: "c" }] })).toMatchObject({
    refused: expect.stringContaining("more than once"),
  });
  expect(applyEdits("a", { edits: [{ old: "z", new: "c" }] })).toMatchObject({
    refused: expect.stringContaining("not found"),
  });
  expect(applyEdits("a", { text: "  " })).toMatchObject({ refused: expect.any(String) });
  expect(applyEdits("a", {})).toMatchObject({ refused: expect.any(String) });
  expect(lineDiff("x\ny\nz", "x\nY\nz")).toBe("- y\n+ Y");
});
