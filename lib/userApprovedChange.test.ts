// AGT-479 (D-094) supersedes the relay path and the taint refusals for words: the
// user's words count from any turn when they are in the chat of the target or its
// super delegate. Kept below as the D-039/D-040 cases, rewritten to D-094.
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
import { grantAccess } from "./accessGrant.ts";
import { forgetTaint, markReadOthers, markTainted } from "./ask.ts";
import { moreCommands, refuseFromAgentWork, userConsent } from "./cliMore.ts";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { updateAgent } from "./ops.ts";
import { newAgentJson } from "./store.ts";

type St = Awaited<ReturnType<typeof fakeRuntime>>["store"];
const T = "ua-target"; // Target
const CHIEF = "ua-chief"; // CEO: super delegate of T
const DEV = "ua-dev"; // Dev Team: does the work CHIEF asks for
const OTHER = "ua-other"; // no rights over T
const HOUR = 3_600_000;
// AGT-479 (D-094): one refusal for every gate.
const REFUSED = "No message of the user proves this. Pass --user-words";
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

test("1: CEO asks Dev Team; Dev Team's worker points at the user's words in CEO's chat", async () => {
  const w = await world();
  await userTurn(w.store, CHIEF, SAID);
  await relayTask(w.store, CHIEF, { source: { text: SAID, ts: new Date().toISOString() } });
  const r = await run(w, "thr_dev_w", ["--user-words", WORDS]);
  expect(r.exitCode).toBe(0);
  expect(allows(w.file)).toEqual(["mcp__chat-mcp__send_file", "mcp__chat-mcp-two__send_file"]);
  const list = await w.cli.run(["access", T, "list"], { signal: new AbortController().signal });
  expect(list.stdout).toContain("allow mcp__chat-mcp__send_file  (user-words, ");
});

test("2, 3: self — the user's own turn with no flag; a later wake with --user-words", async () => {
  const w = await world();
  await userTurn(w.store, T, SAID);
  expect((await run(w, `thr_${T}`)).exitCode).toBe(0);
  expect(allows(w.file)).toHaveLength(2);
  const list = await w.cli.run(["access", T, "list"], { signal: new AbortController().signal });
  expect(list.stdout).toContain("(user-turn, ");
  // A wake: within 6 h on the user's fresh message (AGT-226 desk branch), later only with words.
  startTurn(w.store.require(T).agent.frontDesk, "wake:t_abc123:1");
  expect(userConsent(w.rt, `thr_${T}`, T)?.path).toBe("turn");
  expect(userConsent(w.rt, `thr_${T}`, T, null, Date.now() + 7 * HOUR)).toBeNull();
  const ok = userConsent(w.rt, `thr_${T}`, T, WORDS, Date.now() + 3 * HOUR);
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
  expect(`${r.stdout}${r.stderr}`).toContain(REFUSED);
  r = await run(w, "thr_dev_w");
  expect(r.exitCode).not.toBe(0);
  expect(allows(w.file)).toEqual([]);
  // Words shorter than 20 characters, or found in two of the user's messages.
  w.store.require(DEV).tasks.tasks.length = 0;
  await relayTask(w.store, CHIEF, { source: { text: SAID, ts: new Date().toISOString() } });
  expect(userConsent(w.rt, "thr_dev_w", T, "в телеграм")).toBeNull();
  await userTurn(w.store, T, SAID);
  await userTurn(w.store, T, `${SAID}, ещё раз`);
  expect(userConsent(w.rt, `thr_${T}`, T, WORDS)).not.toBeNull(); // own turn
  startTurn(w.store.require(T).agent.frontDesk, "wake:t_abc123:1");
  // Two hits; 7 h on, the wake's fresh-message branch no longer covers it either.
  expect(userConsent(w.rt, `thr_${T}`, T, WORDS, Date.now() + 7 * HOUR)).toBeNull();
});

test("8: a relay from an agent that is neither the target nor its super delegate is refused", async () => {
  const w = await world();
  await relayTask(w.store, OTHER, { source: { text: SAID, ts: new Date().toISOString() } });
  const r = await run(w, "thr_dev_w", ["--user-words", WORDS]);
  expect(`${r.stdout}${r.stderr}`).toContain(REFUSED);
  expect(allows(w.file)).toEqual([]);
});

test("9: routine lineage is refused even with matching words; thread, say and taint are not (D-094)", async () => {
  for (const [task, ok] of [
    [{ startOrigin: "routine" }, false],
    [{ fromRoutine: true }, false],
    [{ startOrigin: "thread" }, true],
    [{ startTainted: true }, true],
  ] as const) {
    const w = await world();
    await userTurn(w.store, CHIEF, SAID);
    await relayTask(w.store, CHIEF, {
      source: { text: SAID, ts: new Date().toISOString() },
      task,
    });
    expect(!!userConsent(w.rt, "thr_dev_w", T, WORDS)).toBe(ok);
  }
  for (const [origin, ok] of [
    ["routine", false],
    ["thread", true],
    ["say", true],
  ] as const) {
    const w = await world();
    await userTurn(w.store, CHIEF, SAID);
    await relayTask(w.store, CHIEF, {
      source: { text: SAID, ts: new Date().toISOString() },
      origin,
    });
    expect(!!userConsent(w.rt, "thr_dev_w", T, WORDS)).toBe(ok);
  }
});

test("10: words older than 24 h are refused", async () => {
  const w = await world();
  await relayTask(w.store, CHIEF, {
    source: { text: SAID, ts: new Date(Date.now() - 25 * HOUR).toISOString() },
  });
  expect(userConsent(w.rt, "thr_dev_w", T, WORDS)).toBeNull();
  await userTurn(w.store, T, SAID);
  startTurn(w.store.require(T).agent.frontDesk, "wake:t_abc123:1");
  expect(userConsent(w.rt, `thr_${T}`, T, WORDS, Date.now() + 25 * HOUR)).toBeNull();
});

test("12, 13: a tainted desk turn needs words (D-094); words in a non-delegate's chat are refused", async () => {
  const w = await world();
  await userTurn(w.store, T, SAID);
  markTainted(w.rt, T);
  expect(userConsent(w.rt, `thr_${T}`, T)).toBeNull();
  expect(userConsent(w.rt, `thr_${T}`, T, WORDS)?.path).toBe("words");
  await userTurn(w.store, OTHER, SAID);
  expect(userConsent(w.rt, `thr_${OTHER}`, T, WORDS)).toBeNull();
  const r = await run(w, `thr_${OTHER}`, ["--user-words", WORDS]);
  expect(`${r.stdout}${r.stderr}`).toContain(REFUSED);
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

// AGT-349 (D-040): Security's findings on v0.5.21.
/** A worker of `slug` started by the user's own message in its chat (or by nothing). */
async function ownWorker(store: St, slug: string, text: string | null) {
  const turn = text ? await userTurn(store, slug, text) : null;
  store.require(slug).tasks.tasks.push({
    ref: "t_own001",
    title: "work",
    state: "running",
    revision: 1,
    threadId: `thr_${slug}_w`,
    turn,
  } as never);
  return `thr_${slug}_w`;
}

test("D-040 1, 8: a super delegate's worker changes access only with proof; settings keep the old exit", async () => {
  const w = await world();
  const thr = await ownWorker(w.store, CHIEF, null);
  const r = await run(w, thr);
  expect(`${r.stdout}${r.stderr}`).toContain(REFUSED);
  for (const kind of [
    ["host", "x.example.com"],
    ["dir", "/home-of/user/x"],
  ]) {
    const h = await w.cli.run(["access", T, "add", ...kind], {
      signal: new AbortController().signal,
      threadId: thr,
    } as never);
    expect(`${h.stdout}${h.stderr}`).toContain(REFUSED);
  }
  expect(allows(w.file)).toEqual([]);
  // 8: other per-agent commands keep the super delegate's exit (D-039).
  await expect(refuseFromAgentWork(w.rt, thr, "An agent's settings", T)).resolves.toBeUndefined();
});

test("D-040 2, 5: the user's-command fallback gives no access; CEO's worker with the user's words does", async () => {
  const w = await world();
  // OTHER is no delegate of T: its worker started by the user's message passed before.
  const thr = await ownWorker(w.store, OTHER, SAID);
  const r = await run(w, thr);
  expect(`${r.stdout}${r.stderr}`).toContain(REFUSED);
  expect(allows(w.file)).toEqual([]);
  // CEO's worker, started by the user's message in CEO's chat, with those words.
  const w2 = await world();
  const thr2 = await ownWorker(w2.store, CHIEF, SAID);
  expect((await run(w2, thr2, ["--user-words", WORDS])).exitCode).toBe(0);
  const list = await w2.cli.run(["access", T, "list"], { signal: new AbortController().signal });
  expect(list.stdout).toContain("(user-words, ");
});

test("D-040 4 / D-094: a desk turn that read a result or memory changes access only with words", async () => {
  const w = await world();
  await userTurn(w.store, T, SAID);
  markReadOthers(w.rt, T);
  expect(userConsent(w.rt, `thr_${T}`, T)).toBeNull();
  expect(userConsent(w.rt, `thr_${T}`, T, WORDS)?.path).toBe("words");
  const r0 = await run(w, `thr_${T}`);
  expect(`${r0.stdout}${r0.stderr}`).toContain(REFUSED);
  expect(allows(w.file)).toEqual([]);
  const r = await run(w, `thr_${T}`, ["--user-words", WORDS]);
  expect(r.exitCode).toBe(0);
  expect(allows(w.file)).toHaveLength(2);
});

test("D-040 7: grantAccess refuses the cli source from a plugin thread", async () => {
  const w = await world();
  await expect(
    w.rt.store.run(T, () =>
      grantAccess(w.rt, T, { hosts: ["x.example.com"], reason: "x" }, "cli", `thr_${T}`),
    ),
  ).rejects.toThrow(/proven word/);
  // The user's own terminal (no thread) still writes.
  const ok = await w.rt.store.run(T, () =>
    grantAccess(w.rt, T, { hosts: ["x.example.com"], reason: "x" }, "cli"),
  );
  expect(ok.added).toHaveLength(1);
});
