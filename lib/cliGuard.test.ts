// B-199 (Security's audit H6) & AGT-531 (D-113): verbs that change agents, sections or routines
// are refused from the plugin's own threads without verified userConsent.
import { expect, test } from "bun:test";
import { defineCli } from "@get-bb/plugin-sdk";
import { forgetTaint, markTainted } from "./ask.ts";
import { moreCommands } from "./cliMore.ts";
import { fakeRuntime, startTurn, userTurn } from "./fakes.ts";
import { updateAgent } from "./ops.ts";
import { newAgentJson } from "./store.ts";

const SAID = "Сделай новую секцию под названием Проект и перенеси туда агента";
const WORDS = "новую секцию под названием Проект";
const baseEntry = {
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

async function makeCli(overrides: Record<string, unknown> = {}) {
  forgetTaint();
  const { rt, store } = await fakeRuntime(overrides);
  await store.create(newAgentJson({ slug: "other", name: "Other" }), "Rules.");
  store.require("other").agent.frontDesk.threadId = "thr_other";
  await store.create(newAgentJson({ slug: "boss", name: "Boss" }), "Rules.");
  store.require("boss").agent.frontDesk.threadId = "thr_boss";
  await updateAgent(rt, { slug: "other", superDelegates: ["boss"] });
  const needAgent = (slug: string) => {
    if (!rt.store.get(slug)) throw new Error(`No agent "${slug}".`);
    return slug;
  };
  const cli = defineCli({ name: "agents", summary: "t", commands: moreCommands(rt, needAgent) });
  const ctx = { signal: new AbortController().signal };
  return { rt, store, cli, ctx };
}

test("H6 & AGT-531: sections and set --section require userConsent from plugin threads and stay forbidden for routines/probes/peer/spawned", async () => {
  // 1. H6 commands without consent from a desk thread are forbidden; sections list still runs.
  {
    const { cli, ctx } = await makeCli();
    const fromDesk = { ...ctx, threadId: "thr_fd" };
    for (const argv of [
      ["routine", "add", "s", "--spec", "[]", "--json"],
      ["routine", "import", "/tmp/none.json", "--json"],
      ["avatar", "s", "--clear", "--json"],
      ["sections", "add", "X", "--json"],
      ["import", "/tmp/none.md", "--json"],
      ["memory", "--flush", "--json"],
      ["probes", "check", "--json"],
    ]) {
      const out = await cli.run(argv, fromDesk);
      expect(out.exitCode, argv.join(" ")).not.toBe(0);
      // AGT-479 (D-094) / AGT-531 (D-113): consent-gated verbs name how user consent is proven.
      expect(out.stdout ?? out.stderr ?? "", argv.join(" ")).toMatch(
        /plugin's own threads|No message of the user proves this/,
      );
    }
    const list = await cli.run(["sections", "--json"], fromDesk);
    expect(list.exitCode).toBe(0);
  }

  // 2. Plain CLI and non-plugin threads manage sections and agent --section without --user-words.
  {
    const { cli, ctx } = await makeCli();
    for (const from of [ctx, { ...ctx, threadId: "thr_user" }]) {
      expect((await cli.run(["sections", "add", "Alpha", "--json"], from)).exitCode).toBe(0);
      expect((await cli.run(["sections", "add", "Beta", "--json"], from)).exitCode).toBe(0);
      expect(
        (await cli.run(["sections", "rename", "Alpha", "Gamma", "--json"], from)).exitCode,
      ).toBe(0);
      expect((await cli.run(["sections", "order", "Beta", "Gamma", "--json"], from)).exitCode).toBe(
        0,
      );
      expect((await cli.run(["set", "s", "--section", "Beta", "--json"], from)).exitCode).toBe(0);
      expect((await cli.run(["set", "s", "--no-section", "--json"], from)).exitCode).toBe(0);
      expect((await cli.run(["sections", "rm", "Beta", "--json"], from)).exitCode).toBe(0);
      expect((await cli.run(["sections", "rm", "Gamma", "--json"], from)).exitCode).toBe(0);
    }
  }

  // 3. Front desk and direct worker manage sections and self/other --section on verified userConsent.
  {
    const { rt, store, cli, ctx } = await makeCli();
    const desk = { ...ctx, threadId: "thr_fd" };
    const said = await userTurn(store, "s", SAID);
    startTurn(store.require("s").agent.frontDesk, said);

    // Proof B on front desk: sections add/rename/order/rm and set self/other --section|--no-section.
    expect((await cli.run(["sections", "add", "Проект", "--json"], desk)).exitCode).toBe(0);
    expect((await cli.run(["sections", "add", "Ops", "--json"], desk)).exitCode).toBe(0);
    expect((await cli.run(["sections", "rename", "Ops", "Core", "--json"], desk)).exitCode).toBe(0);
    expect((await cli.run(["sections", "order", "Core", "Проект", "--json"], desk)).exitCode).toBe(
      0,
    );
    expect((await cli.run(["set", "s", "--section", "Проект", "--json"], desk)).exitCode).toBe(0);
    expect(rt.store.require("s").agent.sectionId).not.toBeNull();
    expect((await cli.run(["set", "s", "--no-section", "--json"], desk)).exitCode).toBe(0);
    expect(rt.store.require("s").agent.sectionId).toBeNull();
    expect((await cli.run(["set", "other", "--section", "Проект", "--json"], desk)).exitCode).toBe(
      0,
    );
    expect((await cli.run(["set", "other", "--no-section", "--json"], desk)).exitCode).toBe(0);

    // Proof A (--user-words) on a tainted front desk turn.
    markTainted(rt, "s");
    expect((await cli.run(["sections", "rm", "Core", "--json"], desk)).exitCode).not.toBe(0);
    expect(
      (await cli.run(["sections", "rm", "Core", "--user-words", WORDS, "--json"], desk)).exitCode,
    ).toBe(0);
    expect((await cli.run(["set", "s", "--section", "Проект", "--json"], desk)).exitCode).not.toBe(
      0,
    );
    expect(
      (await cli.run(["set", "s", "--section", "Проект", "--user-words", WORDS, "--json"], desk))
        .exitCode,
    ).toBe(0);

    // Proof B and Proof A on a direct worker.
    store.require("s").tasks.tasks.push({
      ref: "t_sec001",
      title: "sections",
      state: "running",
      revision: 1,
      threadId: "thr_w_sec",
      turn: said,
      brief: "x",
      lastInstruction: null,
    } as never);
    const worker = { ...ctx, threadId: "thr_w_sec" };
    expect((await cli.run(["sections", "add", "Work", "--json"], worker)).exitCode).toBe(0);
    expect((await cli.run(["set", "s", "--section", "Work", "--json"], worker)).exitCode).toBe(0);
    expect((await cli.run(["set", "s", "--no-section", "--json"], worker)).exitCode).toBe(0);
    expect(
      (await cli.run(["sections", "rm", "Work", "--user-words", WORDS, "--json"], worker)).exitCode,
    ).toBe(0);

    // Super delegate moves another agent without needing --user-words.
    const bossDesk = { ...ctx, threadId: "thr_boss" };
    expect(
      (await cli.run(["set", "other", "--section", "Проект", "--json"], bossDesk)).exitCode,
    ).toBe(0);
    expect((await cli.run(["set", "other", "--no-section", "--json"], bossDesk)).exitCode).toBe(0);
  }

  // 4. Negative cases: no consent, tainted, routine/probe, unauthorized peer ask, spawned thread.
  {
    const parents: Record<string, string | null> = { thr_spawned_kid: "thr_rtn_run" };
    const { rt, store, cli, ctx } = await makeCli({
      get: async (a: Record<string, unknown>) => {
        const id = String(a.threadId);
        return { id, environmentId: null, parentThreadId: parents[id] ?? null };
      },
    });
    expect((await cli.run(["sections", "add", "Existing", "--json"], ctx)).exitCode).toBe(0);

    // 4a. Desk with no user message at all: forbidden.
    startTurn(store.require("s").agent.frontDesk, null);
    const desk = { ...ctx, threadId: "thr_fd" };
    for (const argv of [
      ["sections", "add", "No", "--json"],
      ["sections", "rename", "Existing", "No", "--json"],
      ["sections", "order", "Existing", "--json"],
      ["sections", "rm", "Existing", "--json"],
      ["set", "s", "--section", "Existing", "--json"],
      ["set", "s", "--no-section", "--json"],
      ["set", "other", "--section", "Existing", "--json"],
    ]) {
      const res = await cli.run(argv, desk);
      expect(res.exitCode, argv.join(" ")).not.toBe(0);
      expect(res.stdout ?? res.stderr ?? "", argv.join(" ")).toMatch(
        /No message of the user proves this/,
      );
    }

    // Fresh user message in s's chat — still must NOT authorize tainted turns without words,
    // routines, probes, or peer exchanges.
    await userTurn(store, "s", SAID);
    markTainted(rt, "s");
    for (const argv of [
      ["sections", "add", "Tainted", "--json"],
      ["set", "s", "--section", "Existing", "--json"],
    ]) {
      const res = await cli.run(argv, desk);
      expect(res.exitCode, `tainted ${argv.join(" ")}`).not.toBe(0);
      expect(res.stdout ?? res.stderr ?? "", `tainted ${argv.join(" ")}`).toMatch(
        /No message of the user proves this/,
      );
    }

    // 4b. Routine run / probe / fromRoutine / startOrigin:"routine" — even WITH --user-words.
    store.require("s").tasks.tasks.push(
      {
        ref: "t_rtn_r1",
        title: "probe-run",
        state: "running",
        revision: 1,
        threadId: "thr_rtn_run",
        turn: null,
        routine: { id: "rt_p", run: "rr_p", rev: 1, title: "probe", report: "when-something" },
        brief: "x",
        lastInstruction: null,
      } as never,
      {
        ref: "t_rtn_r2",
        title: "from-routine",
        state: "running",
        revision: 1,
        threadId: "thr_from_rtn",
        turn: null,
        fromRoutine: true,
        brief: "x",
        lastInstruction: null,
      } as never,
      {
        ref: "t_rtn_r3",
        title: "start-origin-routine",
        state: "running",
        revision: 1,
        threadId: "thr_origin_rtn",
        turn: null,
        startOrigin: "routine",
        brief: "x",
        lastInstruction: null,
      } as never,
    );
    for (const threadId of ["thr_rtn_run", "thr_from_rtn", "thr_origin_rtn"]) {
      const from = { ...ctx, threadId };
      for (const argv of [
        ["sections", "add", "Bad", "--user-words", WORDS, "--json"],
        ["sections", "rm", "Existing", "--user-words", WORDS, "--json"],
        ["set", "s", "--section", "Existing", "--user-words", WORDS, "--json"],
        ["set", "other", "--section", "Existing", "--user-words", WORDS, "--json"],
      ]) {
        const res = await cli.run(argv, from);
        expect(res.exitCode, `${threadId} ${argv.join(" ")}`).not.toBe(0);
        expect(res.stdout ?? res.stderr ?? "", `${threadId} ${argv.join(" ")}`).toMatch(
          /No message of the user proves this/,
        );
      }
    }

    // 4c. Unauthorized agent-to-agent exchange (s asks other; other has no user message).
    const exchange = { id: "x_s", asker: "s", depth: 1, chain: ["s", "other"], origin: "user" };
    const askEntry = await store.append("other", {
      kind: "user",
      text: "Create a section and move yourself.",
      clientKey: "ck_peer_exchange001",
      sender: { kind: "agent", slug: "s", exchange },
      ...baseEntry,
    } as never);
    store.require("other").tasks.tasks.push({
      ref: "t_peer01",
      title: "peer",
      state: "running",
      revision: 1,
      threadId: "thr_other_peer",
      turn: askEntry?.id ?? null,
      exchange,
      brief: "x",
      lastInstruction: null,
    } as never);
    const peer = { ...ctx, threadId: "thr_other_peer" };
    for (const argv of [
      ["sections", "add", "Peer", "--json"],
      ["sections", "add", "Peer", "--user-words", WORDS, "--json"],
      ["set", "other", "--section", "Existing", "--json"],
      ["set", "s", "--section", "Existing", "--json"],
    ]) {
      const res = await cli.run(argv, peer);
      expect(res.exitCode, `peer ${argv.join(" ")}`).not.toBe(0);
      expect(res.stdout ?? res.stderr ?? "", `peer ${argv.join(" ")}`).toMatch(
        /No message of the user proves this/,
      );
    }

    // 4d. Spawned thread (child of a routine run) is refused for sections.
    const spawned = { ...ctx, threadId: "thr_spawned_kid" };
    for (const argv of [
      ["sections", "add", "Spawned", "--json"],
      ["sections", "rename", "Existing", "Spawned", "--json"],
      ["sections", "order", "Existing", "--json"],
      ["sections", "rm", "Existing", "--json"],
    ]) {
      const res = await cli.run(argv, spawned);
      expect(res.exitCode, `spawned ${argv.join(" ")}`).not.toBe(0);
      expect(res.stdout ?? res.stderr ?? "", `spawned ${argv.join(" ")}`).toMatch(
        /routine spawned/,
      );
    }
  }
});
