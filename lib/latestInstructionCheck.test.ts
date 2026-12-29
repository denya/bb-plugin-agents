import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { sha256 } from "./ids.ts";
import { queuedContentHash } from "./queuedTells.ts";
import { type ResultCheckContext, resultCheckLine, resultCheckPrompt } from "./resultCheck.ts";
import type { BriefPart, Task } from "./types.ts";
import type { VerifyOutcome } from "./verify.ts";
import {
  briefPartsRecord,
  recordEffectiveFollowup,
  renderBriefParts,
  WORK_INPUT_BYTES,
} from "./workBrief.ts";

const scope =
  "Only the latest instruction is shown, so allow for earlier requests when judging whether the result answers the task.";
const pass = "✓ Checked by a second model against the latest instruction only.";
const issue = "⚠ Second check (latest instruction only): Totals differ.";
const tooLarge =
  "Second check could not run (the full request and result exceed the message limit).";
const unavailable = "Second check could not run (the full request or result is unavailable).";
const large = "界".repeat(Math.ceil(WORK_INPUT_BYTES / 3));
const ok = { verdict: { ok: true }, model: "test", ms: 1 } as const;
const problem = { verdict: { ok: false, reason: "Totals differ." }, model: "test", ms: 1 } as const;

async function setup(outcome: VerifyOutcome = ok) {
  const { rt, store } = await fakeRuntime({
    interactions: { list: async () => [] },
    stop: async () => ({}),
    queuedMessages: { list: async () => [] },
  });
  const task = {
    ref: "t_sample",
    title: "Sample",
    brief: large,
    lastInstruction: null,
    threadId: "thr_sample",
    state: "running",
    revision: 1,
    eventCursor: 0,
    needsYou: null,
    createdAt: new Date().toISOString(),
    verify: true,
  } as Task;
  task.effectiveFollowups = [];
  store.require("s").tasks.tasks.push(task);
  rt.roles.set("thr_sample", { slug: "s", role: "worker", ref: task.ref });
  const seen: ResultCheckContext[] = [];
  rt.resultChecker = async (_, c) => {
    seen.push(c);
    return outcome;
  };
  return { rt, task, seen, check: (result = "Done.") => resultCheckLine(rt, task, result) };
}

function base(task: Task, parts: BriefPart[]) {
  task.brief = renderBriefParts(parts);
  Object.assign(task, briefPartsRecord(task.brief, parts));
}

// Only the random fence id varies between builds of the same prompt.
const stable = (prompt: string) => prompt.replaceAll(/DATA_[a-f0-9]{12}/g, "DATA_NONCE");
function fallback(brief: string, result: string) {
  return resultCheckPrompt({ title: "Sample", brief, result }).replace(
    "Style, length",
    `${scope}\nStyle, length`,
  );
}
function exact(prompt: string) {
  const n = WORK_INPUT_BYTES - Buffer.byteLength(prompt);
  return `Done.${"я".repeat(Math.floor(n / 2))}${"x".repeat(n % 2)}`;
}

test("[S1] keep full review preserves prompt bytes and both card lines through exact fit", async () => {
  expect(WORK_INPUT_BYTES).toBe(98_304);
  for (const verdict of [ok, problem]) {
    const { task, seen, check } = await setup(verdict);
    task.brief = "Base.";
    recordEffectiveFollowup(task, "a", [{ kind: "desk", text: "Next." }]);
    const line = verdict.verdict.ok
      ? "✓ Checked by a second model."
      : "⚠ Second check: Totals differ.";
    expect(await check()).toBe(line);
    const prompt = seen[0]?.prompt ?? "";
    expect(sha256(stable(prompt))).toBe(
      "a86cab78d6663afc51c8dc7e64dd3bf04ab3496ad55dc784951d2f57fc8fa775",
    );
    task.revision++;
    expect(await check(exact(prompt))).toBe(line);
    expect(Buffer.byteLength(seen[1]?.prompt ?? "")).toBe(WORK_INPUT_BYTES);
    expect(seen).toHaveLength(2);
  }
});

test("[S1] red one byte over full uses only the last applied record in worker order", async () => {
  const { task, seen, check } = await setup();
  const latest: BriefPart[] = [
    { kind: "assignment", text: "Lead." },
    { kind: "desk", text: "Same." },
    { kind: "user", text: "Same.", join: "\n" },
    { kind: "found", text: "Facts." },
    { kind: "request", text: "Receipt." },
    { kind: "shown", text: "Quoted." },
    { kind: "technical", text: "Tail." },
  ];
  const brief = "Lead.\n\nSame.\nSame.\n\nFacts.\n\nReceipt.\n\nQuoted.\n\nTail.";
  recordEffectiveFollowup(task, "a", [{ kind: "desk", text: "Same." }]);
  recordEffectiveFollowup(task, "b", latest);
  task.lastInstruction = "Pending.";
  task.queuedTellTurns = {
    q: { turn: null, contentHash: null, parts: [{ kind: "user", text: "Pending." }] },
  };
  const full = resultCheckPrompt({
    title: task.title,
    brief: `X\n\nSame.\n\n${brief}`,
    result: "Done.",
  });
  task.brief = "X".repeat(2 + WORK_INPUT_BYTES - Buffer.byteLength(full));
  expect(await check()).toBe(pass);
  expect(await check("Replay.")).toBe(pass);
  expect(seen).toHaveLength(1);
  expect(seen[0]?.brief).toBe(brief);
  expect(stable(seen[0]?.prompt ?? "")).toBe(stable(fallback(brief, "Done.")));
  expect(task.verifyNote).toEqual({ rev: 1, line: pass });
});

test("[S1] red start keeps its own blocks and literal headings without dialogue or wrapped history", async () => {
  const { task, seen, check } = await setup();
  task.dialogue = {
    agent: "s",
    turn: "now",
    detached: true,
    entries: [{ entryId: "old", text: large }],
  };
  task.lastInstruction = "Still queued.";
  const own = "  Earlier work (reference):\n---\nKeep this.  ";
  base(task, [
    { kind: "background", text: "Context." },
    { kind: "user", text: own },
    { kind: "desk", text: "Note.", join: "\n" },
    { kind: "request", text: "Receipt." },
    { kind: "shown", text: "Shown." },
    { kind: "technical", text: "Footer." },
    { kind: "dialogue" },
  ]);
  expect(await check()).toBe(pass);
  expect(seen[0]?.brief).toBe(`${own}\nNote.\n\nReceipt.\n\nShown.`);
  task.revision++;
  base(task, [
    { kind: "user", text: "Updated." },
    { kind: "earlier", text: "Previous." },
    { kind: "user", text: large, wrapped: true },
    { kind: "technical", text: "Old.", wrapped: true },
    { kind: "dialogue" },
  ]);
  expect(await check()).toBe(pass);
  expect(seen[1]?.brief).toBe("Updated.");
});

test("[S1] red a dispatched batch includes held words and wrappers, never a cancelled row", async () => {
  const { rt, task, seen, check } = await setup();
  const parts: BriefPart[] = [
    { kind: "earlier", text: "Held while workers were busy:" },
    { kind: "user", text: "First.", wrapped: true, join: "\n" },
    { kind: "technical", text: "---" },
    { kind: "desk", text: "Next." },
  ];
  const content = [{ type: "text", text: "Wire.", mentions: [] }];
  const contentHash = queuedContentHash(content);
  task.queuedTellTurns = {
    q: { turn: null, contentHash, parts },
    x: { turn: null, contentHash, parts: [{ kind: "user", text: "Cancelled." }] },
  };
  for (const [kind, id] of [
    ["dispatched", "q"],
    ["cancelled", "x"],
  ] as const)
    rt.onQueueEvent(kind, { threadId: task.threadId, id, content } as never);
  await rt.store.run("s", async () => {});
  expect(task.effectiveFollowups?.map((f) => f.id)).toEqual(["q"]);
  expect(await check()).toBe(pass);
  expect(seen[0]?.brief).toBe("Held while workers were busy:\nFirst.\n\n---\n\nNext.");
});

test("[S1] red an accepted edit keeps its heading, before or after start", async () => {
  const { task, seen, check } = await setup();
  base(task, [
    { kind: "desk", text: large },
    { kind: "desk", text: "Accepted.\nChange.", source: { edit: "e" } },
  ]);
  expect(await check()).toBe(pass);
  expect(seen[0]?.brief).toBe("Accepted.\nChange.");
  task.revision++;
  recordEffectiveFollowup(task, "edit:f", [
    { kind: "technical", text: "Accepted." },
    { kind: "desk", text: "Again." },
  ]);
  task.lastInstruction = "Again.";
  expect(await check()).toBe(pass);
  expect(seen[1]?.brief).toBe("Accepted.\n\nAgain.");
});

test("[S1] red a delivered owner continuation wins over a stale retry projection", async () => {
  const { rt, task, seen, check } = await setup();
  task.lastInstruction = "Stale.";
  const text = "Continue.\n---\nWhole.";
  task.pendingTell = {
    text,
    files: [],
    from: "s",
    at: task.createdAt,
    ownerContinuation: { key: "k", id: "x", entryId: "e" },
    submitted: { threadId: task.threadId, key: "oc_k", afterSeq: 0 },
  } as never;
  rt.onQueueEvent("dispatched", {
    id: "q",
    threadId: task.threadId,
    originPluginId: rt.bb.pluginId,
    content: [
      { type: "text", text },
      { type: "text", text: "<agents-key>oc_k</agents-key>" },
    ],
  } as never);
  await rt.store.run("s", async () => {});
  expect(task.effectiveFollowups?.at(-1)?.id).toBe("oc_k");
  expect(await check()).toBe(pass);
  expect(seen[0]?.brief).toBe(text);
});

test("[S1] red recovery carries the applied instruction through replacement and reload", async () => {
  const { rt, task, seen } = await setup();
  base(task, [{ kind: "user", text: "Start." }]);
  task.priorWork = large;
  task.lastInstruction = "Retry projection.";
  recordEffectiveFollowup(task, "turn", [
    { kind: "user", text: "Latest." },
    { kind: "desk", text: "Note." },
  ]);
  rt.spawnWorker = async () => {
    await rt.attachWorker("s", task, "thr_new");
    return null;
  };
  await (
    rt as unknown as { respawn: (s: string, t: Task, c: string, o: object) => Promise<boolean> }
  ).respawn("s", task, "error", { note: "Again.", reuseEnv: false });
  expect(task.threadId).toBe("thr_new");
  expect(task.effectiveFollowups).toEqual([]);
  expect(await resultCheckLine(rt, JSON.parse(JSON.stringify(task)), "Done.")).toBe(pass);
  expect(seen[0]?.brief).toBe("Latest.\n\nNote.");
});

test("[S1] red a move uses the replacement assignment without handover prose", async () => {
  const { task, seen, check } = await setup();
  task.effectiveBase = [
    { kind: "background", text: "Context." },
    { kind: "assignment", text: "New." },
    { kind: "desk", text: "Note." },
    { kind: "user", text: "Order." },
    { kind: "found", text: "Facts." },
    { kind: "earlier", text: large },
    { kind: "technical", text: "Footer." },
  ];
  task.lastInstruction = "Old.";
  expect(await check()).toBe(pass);
  expect(seen[0]?.brief).toBe("New.\n\nNote.\n\nOrder.\n\nFacts.");
});

test("[S1] red a routine uses its whole recorded run instruction including trigger data", async () => {
  const { task, seen, check } = await setup();
  base(task, [
    { kind: "run", text: large },
    { kind: "run", text: "Run.\nTrigger.", source: { routine: "r" } },
    { kind: "technical", text: "Footer.", source: { footer: true } },
  ]);
  task.runBrief = { lead: "Short.", data: "Data.", file: "unused" };
  expect(await check()).toBe(pass);
  expect(seen[0]?.brief).toBe("Run.\nTrigger.");
});

test("[S1] red a legacy lastInstruction is opaque and can fill the fallback budget exactly", async () => {
  const { task, seen, check } = await setup();
  delete task.effectiveFollowups;
  task.lastInstruction = "  ---\nEarlier work (reference):\nKeep.  ";
  const result = exact(fallback(task.lastInstruction, "Done."));
  expect(await check(result)).toBe(pass);
  expect(seen).toHaveLength(1);
  expect(seen[0]?.brief).toBe(task.lastInstruction);
  expect(seen[0]?.result === result).toBe(true);
  expect(Buffer.byteLength(seen[0]?.prompt ?? "")).toBe(WORK_INPUT_BYTES);
});

test("[S1] keep one extra UTF-8 byte in the latest check or a huge last order rules out any call", async () => {
  const { task, seen, check } = await setup();
  recordEffectiveFollowup(task, "a", [{ kind: "desk", text: "Next." }]);
  expect(await check(`${exact(fallback("Next.", "Done."))}!`)).toBe(tooLarge);
  expect(await check("Replay.")).toBe(tooLarge);
  task.revision++;
  recordEffectiveFollowup(task, "b", [
    { kind: "user", text: large },
    { kind: "desk", text: "Tiny." },
  ]);
  expect(await check()).toBe(tooLarge);
  expect(seen).toHaveLength(0);
});

test("[S1] keep unavailable sources block even a short latest instruction and cache the line", async () => {
  const { task, seen, check } = await setup();
  recordEffectiveFollowup(task, "a", [{ kind: "user", text: "Next." }]);
  task.reviewUnavailable = true;
  expect(await check()).toBe(unavailable);
  delete task.reviewUnavailable;
  expect(await check()).toBe(unavailable);
  task.revision++;
  base(task, [{ kind: "user", text: large }, { kind: "dialogue" }]);
  expect(await check()).toBe(unavailable);
  expect(seen).toHaveLength(0);
});

test("[S1] red both verdicts reach the card after checking the whole masked body and details once", async () => {
  for (const verdict of [ok, problem]) {
    const { rt, task, seen, check } = await setup(verdict);
    recordEffectiveFollowup(task, "a", [{ kind: "user", text: "Next." }]);
    const body = `${"b".repeat(19000)}\ntoken=sample-body`;
    const details = `${"d".repeat(19000)}\ntoken=sample-details`;
    const text = `STATUS: done\n${body}\n\nDETAILS:\n${details}`;
    const outcome = { turnId: "turn", status: "completed", text, error: null, seq: 10, ranMs: 1 };
    await rt.store.run("s", () =>
      (
        rt as unknown as { onWorkerOutcome: (s: string, t: Task, o: unknown) => Promise<void> }
      ).onWorkerOutcome("s", task, outcome),
    );
    const card = rt.store.view("s").find((e) => e.kind === "task" && e.event === "result");
    const line = verdict.verdict.ok ? pass : issue;
    expect(card?.kind === "task" && card.text?.endsWith(`\n\n${line}`)).toBe(true);
    expect(task.verifyNote).toEqual({ rev: task.revision, line });
    expect(await check("Replay.")).toBe(line);
    expect(seen).toHaveLength(1);
    const whole = `${"b".repeat(19000)}\ntoken=sample…[hidden]\n\nDETAILS:\n${"d".repeat(19000)}\ntoken=sample…[hidden]`;
    expect(seen[0]?.result === whole).toBe(true);
    expect(stable(seen[0]?.prompt ?? "") === stable(fallback("Next.", whole))).toBe(true);
  }
});

test("[S1] red fallback outage is cached without a second attempt, then a new revision can check", async () => {
  const { task, seen, check } = await setup({ outage: "timeout", model: "test", ms: 1 });
  recordEffectiveFollowup(task, "a", [{ kind: "desk", text: "Next." }]);
  const line = "Second check could not run (timeout).";
  expect(await check()).toBe(line);
  expect(await check()).toBe(line);
  expect(seen).toHaveLength(1);
  task.revision++;
  recordEffectiveFollowup(task, "b", [{ kind: "desk", text: "New." }]);
  expect(await check()).toBe(line);
  expect(seen.map((c) => c.brief)).toEqual(["Next.", "New."]);
});

test("[S1] red a missing part of the last delivery cannot be skipped or replaced by an older order", async () => {
  const { task, seen, check } = await setup();
  recordEffectiveFollowup(task, "a", [{ kind: "desk", text: "Older." }]);
  recordEffectiveFollowup(task, "b", [{ kind: "user" }, { kind: "desk", text: "Note." }]);
  task.lastInstruction = "Mirror.";
  expect(await check()).toBe(unavailable);
  expect(task.verifyNote).toEqual({ rev: 1, line: unavailable });
  expect(seen).toHaveLength(0);
});
