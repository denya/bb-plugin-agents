// AGT-345 (D-039): an agent changes its own setup (a super delegate: the agent it
// serves) from a plugin thread when the user's own message asks for it and the
// plugin proves that: the running turn, `--user-words` pointing at one message of
// the last 24 h, or the words the plugin attached to another agent's ask (relay).
// Never from a routine, a probe, a thread, a say, a tainted turn or forged words.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineCli } from "@get-bb/plugin-sdk";
import { accessFilePath, mergeAccess, readAccessFile } from "./access.ts";
import { forgetTaint, markTainted } from "./ask.ts";
import { moreCommands, USER_WORDS_REFUSED, userApprovedChange } from "./cliMore.ts";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { updateAgent } from "./ops.ts";
import { newAgentJson } from "./store.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
type St = Awaited<ReturnType<typeof fakeRuntime>>["store"];
const T = "ua-target"; // Target
const CHIEF = "ua-chief"; // CEO: super delegate of T
const DEV = "ua-dev"; // Dev Team: does the work CHIEF asks for
const OTHER = "ua-other"; // no rights over T
const HOUR = 3_600_000;
const SAID = "Я явно прошу, одобряю: включи отправку файлов в телеграм для Target";
const WORDS = "включи отправку файлов в телеграм";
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
    [T, "Target"],
    [CHIEF, "Chief"],
    [DEV, "Dev"],
    [OTHER, "Other"],
  ] as const) {
    await store.create(newAgentJson({ slug, name }), "Rules.");
    store.require(slug).agent.frontDesk.threadId = `thr_${slug}`;
  }
  await updateAgent(rt, { slug: T, delegates: [CHIEF], superDelegates: [CHIEF] });
  const folder = mkdtempSync(join(tmpdir(), "agt345-"));
  store.require(T).agent.accessFolder = { environmentId: "env_t", path: folder };
  const file = accessFilePath(folder);
  mergeAccess(file, [{ kind: "host", value: "pypi.org" }]);
  const cli = defineCli({ name: "agents", summary: "t", commands: moreCommands(rt, (s) => s) });
  return { rt, store, file, cli };
}

/** A worker of DEV started by `asker`'s ask, with the plugin-attached words (or none). */
async function relayTask(
  store: St,
  asker: string,
  opts: {
    source?: { text: string; ts: string } | null;
    origin?: string;
    task?: Record<string, unknown>;
  } = {},
) {
  const e = await store.append(DEV, {
    kind: "user",
    text: "Add the Telegram send_file allow for Target.",
    clientKey: `ck_${Math.random().toString(36).slice(2, 18).padEnd(16, "0")}`,
    sender: {
      kind: "agent",
      slug: asker,
      exchange: {
        id: "x_relay1",
        asker,
        depth: 1,
        chain: [asker, DEV],
        origin: opts.origin ?? "user",
      },
      ...(opts.source ? { userSource: { ...opts.source, entryId: "c_000001" } } : {}),
    },
    ...base,
  } as never);
  store.require(DEV).tasks.tasks.push({
    ref: "t_dev001",
    title: "allow",
    state: "running",
    revision: 1,
    threadId: "thr_dev_w",
    turn: e?.id,
    exchange: {
      id: "x_relay1",
      asker,
      depth: 1,
      chain: [asker, DEV],
      origin: opts.origin ?? "user",
    },
    ...opts.task,
  } as never);
}

const allowArgs = [
  "access",
  T,
  "add",
  "allow",
  "mcp__chat-mcp__send_file",
  "mcp__chat-mcp-two__send_file",
];
const run = (w: Awaited<ReturnType<typeof world>>, threadId: string, extra: string[] = []) =>
  w.cli.run([...allowArgs, ...extra], { signal: new AbortController().signal, threadId } as never);
const allows = (file: string) => {
  const st = readAccessFile(file);
  if (st.status !== "ok") throw new Error(st.status);
  return st.entries.filter((e) => e.kind === "allow").map((e) => e.value);
};

test("1: relay — CEO asks Dev Team with the user's words; Dev Team's worker writes both allows", async () => {
  const w = await world();
  await relayTask(w.store, CHIEF, { source: { text: SAID, ts: new Date().toISOString() } });
  const r = await run(w, "thr_dev_w", ["--user-words", WORDS]);
  expect(r.exitCode).toBe(0);
  expect(allows(w.file)).toEqual(["mcp__chat-mcp__send_file", "mcp__chat-mcp-two__send_file"]);
  const list = await w.cli.run(["access", T, "list"], { signal: new AbortController().signal });
  expect(list.stdout).toContain("allow mcp__chat-mcp__send_file  (relay, ");
});

test("2, 3: self — the user's own turn with no flag; a later wake with --user-words", async () => {
  const w = await world();
  await userTurn(w.store, T, SAID);
  expect((await run(w, `thr_${T}`)).exitCode).toBe(0);
  expect(allows(w.file)).toHaveLength(2);
  const list = await w.cli.run(["access", T, "list"], { signal: new AbortController().signal });
  expect(list.stdout).toContain("(user-turn, ");
  // 3 h later, a wake: only with words that point at that message.
  startTurn(w.store.require(T).agent.frontDesk, "wake:t_abc123:1");
  expect(userApprovedChange(w.rt, `thr_${T}`, T)).toBeNull();
  const ok = userApprovedChange(w.rt, `thr_${T}`, T, WORDS, Date.now() + 3 * HOUR);
  expect(ok?.path).toBe("words");
  expect(ok?.user?.text).toBe(SAID);
});

test("5: CEO's desk on the user's own turn changes another agent it super-delegates", async () => {
  const w = await world();
  await userTurn(w.store, CHIEF, SAID);
  expect((await run(w, `thr_${CHIEF}`, ["--user-words", WORDS])).exitCode).toBe(0);
  expect(allows(w.file)).toHaveLength(2);
});

test("6: the owner's own terminal (no thread) is unchanged", async () => {
  const w = await world();
  const r = await w.cli.run(allowArgs, { signal: new AbortController().signal });
  expect(r.exitCode).toBe(0);
});

test("7, 11: agent-only or forged words are refused", async () => {
  const w = await world();
  // An ask with no plugin-attached words: the flag alone proves nothing.
  await relayTask(w.store, CHIEF, { source: null });
  let r = await run(w, "thr_dev_w", ["--user-words", WORDS]);
  expect(`${r.stdout}${r.stderr}`).toContain(USER_WORDS_REFUSED);
  r = await run(w, "thr_dev_w");
  expect(r.exitCode).not.toBe(0);
  expect(allows(w.file)).toEqual([]);
  // Words shorter than 20 characters, or found in two of the user's messages.
  w.store.require(DEV).tasks.tasks.length = 0;
  await relayTask(w.store, CHIEF, { source: { text: SAID, ts: new Date().toISOString() } });
  expect(userApprovedChange(w.rt, "thr_dev_w", T, "в телеграм")).toBeNull();
  await userTurn(w.store, T, SAID);
  await userTurn(w.store, T, `${SAID}, ещё раз`);
  expect(userApprovedChange(w.rt, `thr_${T}`, T, WORDS)).not.toBeNull(); // own turn
  startTurn(w.store.require(T).agent.frontDesk, "wake:t_abc123:1");
  expect(userApprovedChange(w.rt, `thr_${T}`, T, WORDS)).toBeNull(); // two hits
});

test("8: a relay from an agent that is neither the target nor its super delegate is refused", async () => {
  const w = await world();
  await relayTask(w.store, OTHER, { source: { text: SAID, ts: new Date().toISOString() } });
  const r = await run(w, "thr_dev_w", ["--user-words", WORDS]);
  expect(`${r.stdout}${r.stderr}`).toContain(USER_WORDS_REFUSED);
  expect(allows(w.file)).toEqual([]);
});

test("9: routine, probe or thread lineage is refused even with matching words", async () => {
  for (const task of [
    { startOrigin: "routine" },
    { startOrigin: "thread" },
    { startTainted: true },
    { fromRoutine: true },
  ]) {
    const w = await world();
    await relayTask(w.store, CHIEF, {
      source: { text: SAID, ts: new Date().toISOString() },
      task,
    });
    expect(userApprovedChange(w.rt, "thr_dev_w", T, WORDS)).toBeNull();
  }
  for (const origin of ["routine", "thread", "say"]) {
    const w = await world();
    await relayTask(w.store, CHIEF, {
      source: { text: SAID, ts: new Date().toISOString() },
      origin,
    });
    expect(userApprovedChange(w.rt, "thr_dev_w", T, WORDS)).toBeNull();
  }
});

test("10: words older than 24 h are refused", async () => {
  const w = await world();
  await relayTask(w.store, CHIEF, {
    source: { text: SAID, ts: new Date(Date.now() - 25 * HOUR).toISOString() },
  });
  expect(userApprovedChange(w.rt, "thr_dev_w", T, WORDS)).toBeNull();
  await userTurn(w.store, T, SAID);
  startTurn(w.store.require(T).agent.frontDesk, "wake:t_abc123:1");
  expect(userApprovedChange(w.rt, `thr_${T}`, T, WORDS, Date.now() + 25 * HOUR)).toBeNull();
});

test("12, 13: a tainted desk turn, and words in a non-delegate's chat, are refused", async () => {
  const w = await world();
  await userTurn(w.store, T, SAID);
  markTainted(w.rt, T);
  expect(userApprovedChange(w.rt, `thr_${T}`, T, WORDS)).toBeNull();
  await userTurn(w.store, OTHER, SAID);
  expect(userApprovedChange(w.rt, `thr_${OTHER}`, T, WORDS)).toBeNull();
  const r = await run(w, `thr_${OTHER}`, ["--user-words", WORDS]);
  expect(`${r.stdout}${r.stderr}`).toContain(USER_WORDS_REFUSED);
});

test("14: plugin-wide commands stay owner-only, words or not", async () => {
  const w = await world();
  await userTurn(w.store, CHIEF, SAID);
  const r = await w.cli.run(["trust", "thr_x"], {
    signal: new AbortController().signal,
    threadId: `thr_${CHIEF}`,
  } as never);
  expect(r.exitCode).not.toBe(0);
});
