// AGT-220: every worker brief says on whose behalf the work runs and why.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { WORKER_RULES } from "./seed.ts";
import { newAgentJson } from "./store.ts";
import { behalfLine, startTask } from "./tasks.ts";
import type { UserEntry } from "./types.ts";

async function world() {
  const models = async () => ({
    models: [{ id: "m-1", model: "m-1", displayName: "M", isDefault: true }],
    modelLoadError: null,
  });
  const { rt } = await fakeRuntime({}, { providers: { models, list: async () => [] } });
  rt.settings = { ...rt.settings, maxWorkers: 0 };
  await rt.store.create(newAgentJson({ slug: "ops", name: "Ops" }), "");
  await rt.store.create(newAgentJson({ slug: "lead", name: "Lead" }), "");
  return rt;
}

async function turnFrom(
  rt: Awaited<ReturnType<typeof world>>,
  sender: UserEntry["sender"],
): Promise<void> {
  const e = await rt.store.run("ops", () =>
    rt.store.append("ops", {
      kind: "user",
      text: "do it",
      clientKey: `k${Math.random()}`,
      sender,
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
  );
  rt.store.require("ops").agent.frontDesk.turnEntryId = (e as { id: string }).id;
}

const brief = {
  title: "Work",
  brief: "Do it.",
  kind: "text" as const,
  provider: "claude-code",
  model: "m-1",
  where: { mode: "scratch" as const },
};

test("AGT-220: the brief names the user and the reason the front desk gave", async () => {
  const rt = await world();
  await turnFrom(rt, { kind: "user" });
  await startTask(rt, "ops", { ...brief, why: "so the renewal is filed before the 15th." });
  const b = rt.store.require("ops").tasks.tasks.at(-1)?.brief ?? "";
  expect(b).toContain(
    "On whose behalf: the user, through the agent «Ops». Why, as the front desk put it: «so the renewal is filed before the 15th».",
  );
  expect(b.indexOf("On whose behalf")).toBeLessThan(b.indexOf("Pre-approved extra actions"));
});

test("AGT-237: a new matter's brief names the matter; one-off work adds no Part of line", async () => {
  const rt = await world();
  await turnFrom(rt, { kind: "user" });
  await startTask(rt, "ops", { ...brief, matter: "Quarterly review" });
  const task = rt.store.require("ops").tasks.tasks.at(-1);
  expect(task?.brief).toContain("Part of: Quarterly review");
  await startTask(rt, "ops", { ...brief, title: "One-off", brief: "Do the separate work." });
  expect(rt.store.require("ops").tasks.tasks.at(-1)?.brief).not.toContain("Part of:");
});

test("AGT-220: who comes from the turn, not from the front desk; no why, no Why", async () => {
  const rt = await world();
  expect(behalfLine(rt, "ops")).toBe(
    "On whose behalf: the agent «Ops» itself, going on with earlier work.",
  );
  await turnFrom(rt, {
    kind: "agent",
    slug: "lead",
    exchange: { id: "x_1", asker: "lead", depth: 1, chain: ["lead", "ops"] },
  } as UserEntry["sender"]);
  expect(behalfLine(rt, "ops", "  a\n  line  ")).toBe(
    "On whose behalf: the agent «Lead», asking the agent «Ops». Why, as the front desk put it: «a line».",
  );
  expect(behalfLine(rt, "ops", "x".repeat(500)).length).toBeLessThan(320);
});

test("P0 (Lead 02.12 14:13): why passes as written in any language, cleaned of control characters, secrets masked", async () => {
  const rt = await world();
  expect(behalfLine(rt, "ops", "Пользователь одобрил отправку")).toBe(
    "On whose behalf: the agent «Ops» itself, going on with earlier work. Why, as the front desk put it: «Пользователь одобрил отправку».",
  );
  expect(behalfLine(rt, "ops", "a\u202Eb\u0000c")).toContain("«a b c»");
  expect(behalfLine(rt, "ops", "password=hunter2xyz")).not.toContain("hunter2xyz");
  const { maskSecrets } = await import("./scrub.ts");
  const t = Date.now();
  maskSecrets(`token=${" ".repeat(100000)}x`);
  expect(Date.now() - t).toBeLessThan(200);
});

test("authorised is additive: the brief and the worker rules say so (P0, 02.12)", async () => {
  const rt = await world();
  await turnFrom(rt, { kind: "user" });
  await startTask(rt, "ops", {
    ...brief,
    authorised: ["upload the file to Drive", "update the Notion page"],
  });
  const b = rt.store.require("ops").tasks.tasks.at(-1)?.brief ?? "";
  expect(b).toContain(
    "Pre-approved extra actions, on top of everything the task and project skills cover: «upload the file to Drive»; «update the Notion page».",
  );
  expect(b).toContain("needs no approval: open, read, rename, move, file, edit, run");
  expect(b).toContain(
    "Only a message to a real person, money, the user's private data made public, and a destructive delete still need the user's explicit yes",
  );
  expect(b).not.toContain("Authorised outside actions");
  await startTask(rt, "ops", brief);
  const none = rt.store.require("ops").tasks.tasks.at(-1)?.brief ?? "";
  expect(none).toContain("task and project skills cover: none.");
  const rules = WORKER_RULES.replace(/\s+/g, " ");
  expect(rules).toContain(
    "only ADDS rights on top; it never narrows them, and an empty one is not a ban",
  );
  expect(rules).toContain(
    "a message to a real person, money, the user's private data made public, a destructive delete",
  );
  expect(rules).not.toContain("only those listed as authorised");
  // AGT-439: ChatGPT Desktop rejects browser access from processes it did not
  // start (untrusted-process-ancestry), so Codex workers in BB use BB's own
  // browser plugin (desktop, then local headless), never cua_repl.
  for (const part of [
    "bb browser instances --host <host-id> --json",
    "open --backend desktop --machine <host-id> --desktop <instance-id>",
    "--backend local --headless",
    "Never Codex's built-in Chrome (`cua_repl`) in BB",
    "If both BB backends fail, report the exact error",
    "never port 9222, your own headless browser or scripts",
  ])
    expect(rules).toContain(part);
  expect(rules).toContain("when a source fails, try another (not the browser above)");
});

test("AGT-462 (A6): a worker brief keeps comment ids; the rules ban them only in text for the user", async () => {
  const rt = await world();
  await turnFrom(rt, { kind: "user" });
  const id = "01CCCC0000CCCCCCCCCCCCCCC3";
  await startTask(rt, "ops", { ...brief, brief: `Read card comment ${id} first.` });
  expect(rt.store.require("ops").tasks.tasks.at(-1)?.brief).toContain(id);
  expect(WORKER_RULES).toContain("No internal codes");
  expect(WORKER_RULES.split("## How to write to the user").length).toBe(2);
});
