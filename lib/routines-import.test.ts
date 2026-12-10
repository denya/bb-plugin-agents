// Routines added from the CLI: created paused and unapproved, turned on first
// only from the Routines panel, then enable/disable from the CLI too.

import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defineCli } from "@get-bb/plugin-sdk";
import { readCliFile } from "./briefFile.ts";
import { moreCommands } from "./cliMore.ts";
import { fakeRuntime, startTurn, testSettings } from "./fakes.ts";
import { newClientKey } from "./ids.ts";
import { MINUTE } from "./routine-time.ts";
import {
  addRoutine,
  allRunsLimit,
  cliToggle,
  fireRoutine,
  ownEditRefusal,
  RoutineCliError,
  routineDo,
  routineRows,
  saveRoutine,
  settleRun,
  sweepRoutines,
  updateRoutine,
} from "./routines.ts";
import { parseRoutinesFile } from "./routines-file.ts";
import { importItems, importRoutines } from "./routines-import.ts";
import { panelRoutineDo, routinesView } from "./routines-view.ts";
import type { Runtime } from "./runtime.ts";
import type { Routine, Task, UserEntry } from "./types.ts";

const NOW = Date.parse("2026-11-29T12:00:00Z");

async function setup() {
  const spawned: string[] = [];
  const f = await fakeRuntime(
    {
      spawn: async (a: { title: string }) => {
        spawned.push(a.title);
        return { id: `thr_w${spawned.length}` };
      },
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        environmentId: null,
        projectId: "proj_personal",
        status: "active",
      }),
      archive: async () => ({}),
    },
    {
      providers: {
        list: async () => [],
        models: async () => ({
          models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
        }),
      },
    },
  );
  f.rt.settings = { ...testSettings };
  f.rt.onRoutineSettled = (slug, task) => settleRun(f.rt, slug, task);
  return { ...f, spawned };
}

async function userTurn(rt: Runtime, slug = "s") {
  const e = (await rt.store.append(slug, {
    kind: "user",
    text: "включи",
    clientKey: newClientKey(),
    sender: { kind: "user" },
    replyTo: null,
    attachments: [],
    delivery: "sent",
    queuedMessageId: null,
    messageSequence: null,
    intentSeq: null,
    stateRange: null,
    historyFor: null,
    tasksHash: null,
  })) as UserEntry;
  startTurn(rt.store.require(slug).agent.frontDesk, e.id);
}

const daily = {
  title: "Утренняя сводка",
  label: "каждый день в 9:10",
  when: { type: "cron" as const, cron: "10 9 * * *", timezone: "Europe/Madrid" },
  brief: "Who waits for an answer. Nothing to say: stay quiet.",
};

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (err) {
    return err instanceof RoutineCliError ? err.code : String(err);
  }
};

describe("routine add (CLI import)", () => {
  test("creates the routine paused and unapproved, with no user turn", async () => {
    const { rt } = await setup();
    const out = await addRoutine(rt, "s", daily, NOW);
    expect(out.state).toBe("paused");
    const r = rt.store.require("s").routines.routines[0];
    expect(r?.paused).toBe("user");
    expect(r?.approvedAt).toBeNull();
    expect(routineRows(rt, "s", NOW)[0]?.approved).toBe(false);
    expect(routineRows(rt, "s", NOW)[0]?.next).toBeNull();
    // approvedAt: null survives the file round trip.
    const back = parseRoutinesFile(JSON.stringify(rt.store.require("s").routines));
    expect(back?.routines[0]?.approvedAt).toBeNull();
  });

  test("the clock, Run now and the agent's manual run do not start it", async () => {
    const { rt, spawned } = await setup();
    await addRoutine(rt, "s", daily, NOW);
    const id = rt.store.require("s").routines.routines[0]?.id as string;
    await sweepRoutines(rt, NOW + 2 * 24 * 60 * MINUTE);
    const manual = await rt.store.run("s", () =>
      fireRoutine(rt, "s", id, { cause: "manual", scheduledFor: null, now: NOW }),
    );
    expect(manual.code).toBe("paused");
    const panel = await panelRoutineDo(rt, "s", { id, action: "run" }, NOW);
    expect(panel.ok).toBe(false);
    expect(spawned).toHaveLength(0);
  });

  test("a second import of the same title adds nothing", async () => {
    const { rt } = await setup();
    await addRoutine(rt, "s", daily, NOW);
    const again = await addRoutine(rt, "s", { ...daily, brief: "other" }, NOW);
    expect(again.state).toBe("exists");
    expect(rt.store.require("s").routines.routines).toHaveLength(1);
  });

  test("keeps the save checks: a bad cron is refused", async () => {
    const { rt } = await setup();
    const bad = { ...daily, when: { type: "cron" as const, cron: "61 9 * * *" } };
    await expect(addRoutine(rt, "s", bad, NOW)).rejects.toThrow();
  });
});

describe("turning an imported routine on", () => {
  test("the CLI and the agent's chat cannot give the first approval", async () => {
    const { rt } = await setup();
    await addRoutine(rt, "s", daily, NOW);
    const id = rt.store.require("s").routines.routines[0]?.id as string;
    expect(await code(cliToggle(rt, "s", { routine: daily.title, enable: true }, NOW))).toBe(
      "routine_needs_approval",
    );
    await userTurn(rt);
    await expect(
      rt.store.run("s", () => routineDo(rt, "s", { id, action: "resume" }, NOW)),
    ).rejects.toThrow(/Routines panel/);
    expect(rt.store.require("s").routines.routines[0]?.paused).toBe("user");
    // Nor can it save an enabled copy under the same title.
    await expect(rt.store.run("s", () => saveRoutine(rt, "s", daily, NOW))).rejects.toThrow(
      /Routines panel/,
    );
    // Nor save it again by id, which would turn it on.
    await expect(
      rt.store.run("s", () => saveRoutine(rt, "s", { ...daily, id }, NOW)),
    ).rejects.toThrow(/Routines panel/);
    expect(rt.store.require("s").routines.routines).toHaveLength(1);
    expect(rt.store.require("s").routines.routines[0]?.paused).toBe("user");
  });

  test("the panel turns it on and approves it; then CLI disable and enable work", async () => {
    const { rt } = await setup();
    await addRoutine(rt, "s", daily, NOW);
    const id = rt.store.require("s").routines.routines[0]?.id as string;
    const on = await panelRoutineDo(rt, "s", { id, action: "resume" }, NOW);
    expect(on.ok).toBe(true);
    const r = () => rt.store.require("s").routines.routines[0];
    expect(r()?.paused).toBeNull();
    expect(r()?.approvedAt).toBe(new Date(NOW).toISOString());
    expect(r()?.nextRunAt).not.toBeNull();

    const off = await cliToggle(rt, "s", { routine: daily.title, enable: false }, NOW);
    expect(off.result.state).toBe("paused");
    expect(r()?.paused).toBe("user");

    const again = await cliToggle(rt, "s", { routine: daily.title, enable: true }, NOW);
    expect(again.result.state).toBe("on");
    expect(r()?.paused).toBeNull();
  });

  test("enable is refused from the plugin's own threads", async () => {
    const { rt } = await setup();
    await addRoutine(rt, "s", daily, NOW);
    const id = rt.store.require("s").routines.routines[0]?.id as string;
    await panelRoutineDo(rt, "s", { id, action: "resume" }, NOW);
    await cliToggle(rt, "s", { routine: daily.title, enable: false }, NOW);
    expect(
      await code(
        cliToggle(rt, "s", { routine: daily.title, enable: true, callerThreadId: "thr_fd" }, NOW),
      ),
    ).toBe("routine_enable_refused");
    // Disable stays possible from anywhere.
    await panelRoutineDo(rt, "s", { id, action: "resume" }, NOW);
    const off = await cliToggle(
      rt,
      "s",
      { routine: daily.title, enable: false, callerThreadId: "thr_fd" },
      NOW,
    );
    expect(off.result.state).toBe("paused");
    // Another agent's routine is not turned off from this agent's thread.
    rt.roles.set("thr_other", { slug: "x", role: "front-desk", ref: null });
    expect(
      await code(
        cliToggle(
          rt,
          "s",
          { routine: daily.title, enable: false, callerThreadId: "thr_other" },
          NOW,
        ),
      ),
    ).toBe("routine_disable_refused");
  });

  test("the daily budget is checked when it is turned on, not when it is added", async () => {
    const { rt } = await setup();
    rt.settings = { ...rt.settings, routineRunsPerAgentDay: 3 };
    const hourly = {
      ...daily,
      title: "Каждый час",
      when: { type: "cron" as const, cron: "0 * * * *" },
    };
    const added = await addRoutine(rt, "s", hourly, NOW);
    expect(added.state).toBe("paused");
    const id = rt.store.require("s").routines.routines[0]?.id as string;
    const on = await panelRoutineDo(rt, "s", { id, action: "resume" }, NOW);
    expect(on.ok).toBe(false);
    if (!on.ok) expect(on.text).toMatch(/budget is 3/);
    expect(rt.store.require("s").routines.routines[0]?.paused).toBe("user");
  });
});

describe("importRoutines", () => {
  test("reads {agent, args} items; bad items fail alone, a rerun adds nothing", async () => {
    const { rt } = await setup();
    const text = JSON.stringify([
      { agent: "s", source: "chat", args: daily },
      { agent: "nobody", args: { ...daily, title: "X" } },
      { agent: "s", args: { ...daily, title: "Y", when: { type: "cron", cron: "bad" } } },
    ]);
    const resolve = (a: string) => {
      if (!rt.store.get(a)) throw new Error(`No agent "${a}".`);
      return a;
    };
    const rows = await importRoutines(rt, importItems(text), resolve, null, NOW);
    expect(rows.map((r) => r.state)).toEqual(["paused", "error", "error"]);
    const again = await importRoutines(rt, importItems(text), resolve, null, NOW);
    expect(again[0]?.state).toBe("exists");
    expect(rt.store.require("s").routines.routines).toHaveLength(1);
    // `routine add <slug>`: an item naming another agent is refused.
    const other = await importRoutines(
      rt,
      importItems(JSON.stringify({ agent: "t", ...daily, title: "Z" })),
      resolve,
      "s",
      NOW,
    );
    expect(other[0]?.state).toBe("error");
    // AGT-445: an import never turns case threads on; a routine with them shows it.
    const cases = await importRoutines(
      rt,
      importItems(JSON.stringify({ ...daily, title: "Cases", caseThreads: true })),
      resolve,
      "s",
      NOW,
    );
    expect(cases[0]?.state).toBe("error");
    expect(rt.store.require("s").routines.routines).toHaveLength(1);
    const saved = rt.store.require("s").routines.routines[0] as Routine;
    expect(routineRows(rt, "s", NOW)[0]).not.toHaveProperty("caseThreads");
    expect((await routinesView(rt, "s", NOW)).routines[0]?.caseThreads).toBe(false);
    saved.action.caseThreads = true;
    expect(routineRows(rt, "s", NOW)[0]?.caseThreads).toBe(true);
    expect((await routinesView(rt, "s", NOW)).routines[0]?.caseThreads).toBe(true);
  });
});

describe("all-agents budget", () => {
  test("grows with the number of agents", async () => {
    const { rt } = await setup();
    rt.settings = { ...rt.settings, routineRunsPerDay: 5 };
    expect(allRunsLimit(rt)).toBe(10);
    rt.settings = { ...rt.settings, routineRunsPerDay: 60 };
    expect(allRunsLimit(rt)).toBe(60);
  });
});

describe("AGT-449: routine update from the CLI", () => {
  const BRIEF = "Run the morning skill by its scheduled run contract.";
  async function world(turn: "user" | "wake", routineRun = false) {
    const f = await setup();
    await userTurn(f.rt);
    const saved = await saveRoutine(f.rt, "s", daily, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    const asked = f.rt.store
      .view("s")
      .filter((e) => e.kind === "user")
      .at(-1) as UserEntry;
    f.rt.store.require("s").tasks.tasks.push({
      ref: "t_upd001",
      title: "Rewrite",
      state: "running",
      threadId: "thr_wk1",
      authorised: [],
      brief: "Rewrite the routine.",
      turn: turn === "user" ? asked.id : "wake:t_old001:1",
      ...(routineRun ? { routine: { id: saved.id } } : {}),
    } as unknown as Task);
    startTurn(f.rt.store.require("s").agent.frontDesk, null);
    const needAgent = (slug: string) => {
      if (!f.rt.store.get(slug)) throw new Error(`No agent "${slug}".`);
      return slug;
    };
    const cli = defineCli({
      name: "agents",
      summary: "t",
      commands: moreCommands(f.rt, needAgent),
    });
    const run = (argv: string[], threadId?: string) =>
      cli.run(["routine", "update", "s", daily.title, ...argv, "--json"], {
        signal: new AbortController().signal,
        ...(threadId ? { threadId } : {}),
      });
    return { ...f, id: saved.id, run, cli };
  }

  test("the user's worker patches the brief and logs the quote; a routine run's thread and work from a wake are refused", async () => {
    const ok = await world("user");
    const out = await ok.run(["--brief", BRIEF], "thr_wk1");
    expect(out.exitCode, out.stdout ?? out.stderr).toBe(0);
    const r = ok.rt.store.require("s").routines.routines[0];
    expect(r?.action.brief).toBe(BRIEF);
    expect(r?.label).toBe(daily.label);
    expect(JSON.parse(out.stdout ?? "{}")).toMatchObject({ changed: ["brief"], rev: 2 });
    const bad = await ok.run(["--where", '{"mode":"write","path":"/tmp"}'], "thr_wk1");
    expect(bad.exitCode).not.toBe(0);
    expect(ok.rt.store.require("s").routines.routines[0]?.action.where).toEqual({
      mode: "scratch",
    });
    const run = await world("user", true);
    const refused = await run.run(["--brief", BRIEF], "thr_wk1");
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stdout ?? refused.stderr ?? "").toContain("No message of the user proves this");
    const woke = await world("wake");
    expect((await woke.run(["--brief", BRIEF], "thr_wk1")).exitCode).not.toBe(0);
    expect(woke.rt.store.require("s").routines.routines[0]?.action.brief).toBe(daily.brief);
  });

  test("AGT-459: --brief-file from a worker reads only its own folders, a regular file, at most 16 KB", async () => {
    const w = await world("user");
    const ws = await realpath(await mkdtemp(join(tmpdir(), "agt459-ws-")));
    const outside = await realpath(await mkdtemp(join(tmpdir(), "agt459-out-")));
    const sdk = w.rt.sdk as unknown as Record<string, unknown> & {
      threads: { get: (a: { threadId: string }) => Promise<unknown> };
    };
    const get = sdk.threads.get;
    sdk.threads.get = async (a) => ({
      ...((await get(a)) as object),
      environmentId: a.threadId === "thr_wk1" ? "env_ws" : null,
    });
    sdk.environments = {
      get: async ({ environmentId }: { environmentId: string }) =>
        environmentId === "env_ws" ? { id: "env_ws", path: ws } : null,
    };
    const brief = () => w.rt.store.require("s").routines.routines[0]?.action.brief;
    await writeFile(join(ws, "brief.md"), BRIEF);
    const ok = await w.run(["--brief-file", join(ws, "brief.md")], "thr_wk1");
    expect(ok.exitCode, ok.stdout ?? ok.stderr).toBe(0);
    expect(brief()).toBe(BRIEF);
    // A key file elsewhere on the server, directly or through a link in the workspace.
    await writeFile(join(outside, "id_key"), "SECRET KEY");
    await symlink(join(outside, "id_key"), join(ws, "link.md"));
    for (const path of [join(outside, "id_key"), join(ws, "link.md")]) {
      const r = await w.run(["--brief-file", path], "thr_wk1");
      expect(r.exitCode).not.toBe(0);
      expect(r.stdout ?? r.stderr ?? "").not.toContain("SECRET");
    }
    // A device or a huge file: refused before any read, from a worker and from a terminal.
    await writeFile(join(ws, "big.md"), "x".repeat(16 * 1024 + 1));
    for (const [path, thread] of [
      ["/dev/zero", "thr_wk1"],
      ["/dev/zero", undefined],
      [join(ws, "big.md"), "thr_wk1"],
      [join(ws, "big.md"), undefined],
    ] as const) {
      const r = await w.run(["--brief-file", path], thread);
      expect(r.exitCode, path).not.toBe(0);
    }
    expect(brief()).toBe(BRIEF);
    // The user's own terminal may still name any regular small file.
    await writeFile(join(outside, "term.md"), "From the terminal: run the weekly skill.");
    const term = await w.run(["--brief-file", join(outside, "term.md")]);
    expect(term.exitCode, term.stdout ?? term.stderr).toBe(0);
    expect(brief()).toBe("From the terminal: run the weekly skill.");
    // The agent's store (never a source) and `routine add --file` from the worker.
    await writeFile(join(w.rt.store.root, "s", "spec.json"), JSON.stringify(daily));
    sdk.environments = {
      get: async () => ({ id: "env_ws", path: dirname(await realpath(w.rt.store.root)) }),
    };
    const store = await w.run(["--brief-file", join(w.rt.store.root, "s", "spec.json")], "thr_wk1");
    expect(store.exitCode).not.toBe(0);
    sdk.environments = { get: async () => ({ id: "env_ws", path: ws }) };
    await writeFile(join(outside, "spec.json"), JSON.stringify(daily));
    const add = await w.cli.run(["routine", "add", "s", "--file", join(outside, "spec.json")], {
      signal: new AbortController().signal,
      threadId: "thr_wk1",
    });
    expect(add.stdout ?? add.stderr ?? "").toContain("only a file in its workspace");
    // The worker's thread storage and its own agent's access folder count; probing does not.
    const home = await realpath(await mkdtemp(join(tmpdir(), "agt459-home-")));
    const storage = join(home, ".bb", "thread-storage", "thr_wk1");
    await mkdir(storage, { recursive: true });
    await writeFile(join(storage, "b.md"), "from storage");
    expect(await readCliFile(w.rt, "thr_wk1", join(storage, "b.md"), 100, { home })).toBe(
      "from storage",
    );
    w.rt.store.require("s").agent.accessFolder = { environmentId: "env_a", path: outside };
    expect(await readCliFile(w.rt, "thr_wk1", join(outside, "term.md"), 100, { home })).toContain(
      "terminal",
    );
    w.rt.store.require("s").agent.accessFolder = null;
    const probes = await Promise.all(
      ["/nope", "/dev/zero", join(outside, "term.md")].map((p) =>
        readCliFile(w.rt, "thr_wk1", p, 100, { home }).catch((e: Error) => e.message),
      ),
    );
    expect(probes.map((m) => m.replace(/^Not read: \S+: /, ""))).toEqual(
      Array(3).fill("from an agent's thread, only a file in its workspace or thread storage"),
    );
  });

  test("AGT-460: a worker or a wake never lifts a block or re-signs a scope changed outside the chat", async () => {
    const w = await world("user");
    const r = () => w.rt.store.require("s").routines.routines[0] as Routine;
    // routines.json edited by hand: a send list added, the scope hash left as it was.
    r().threadSendTargets = [{ threadId: "thr_other", label: "Other" }] as never;
    r().paused = "blocked";
    const hash = r().scopeHash;
    const worker = await w.run(["--title", "Renamed"], "thr_wk1");
    expect(worker.exitCode).not.toBe(0);
    expect(worker.stdout ?? worker.stderr ?? "").toContain("only the user unblocks it");
    expect([r().paused, r().scopeHash, r().title]).toEqual(["blocked", hash, daily.title]);
    // Tampered but not yet blocked by a sweep: the same.
    r().paused = null;
    expect((await w.run(["--brief", BRIEF], "thr_wk1")).exitCode).not.toBe(0);
    expect(ownEditRefusal(r(), { brief: BRIEF })).toContain("changed outside the chat");
    await expect(
      updateRoutine(w.rt, "s", r().id, { brief: BRIEF }, { via: "wake", task: "t_upd001" }, NOW),
    ).rejects.toThrow(/only the user unblocks it/);
    expect(r().scopeHash).toBe(hash);
    // The user's terminal may: it re-signs and lifts the block.
    r().paused = "blocked";
    const term = await w.run(["--title", "Renamed"]);
    expect(term.exitCode, term.stdout ?? term.stderr).toBe(0);
    expect(r().paused).toBeNull();
    expect(r().scopeHash).not.toBe(hash);
  });

  /** AGT-460 (Security, medium): after the agent's own tell, or from tainted work, only --user-words passes */
  async function agt460AfterAgentTell() {
    for (const mark of [
      { tellTurn: null, lastTellHash: "h1", lastInstructionAt: new Date(NOW).toISOString() },
      { startTainted: true },
      // AGT-479 (D-094): a thread origin no longer refuses the user's own latest instruction.
    ]) {
      const f = await world("user");
      Object.assign(f.rt.store.require("s").tasks.tasks.at(-1) as Task, mark);
      const out = await f.run(["--brief", BRIEF], "thr_wk1");
      expect(out.exitCode, JSON.stringify(mark)).not.toBe(0);
      expect(f.rt.store.require("s").routines.routines[0]?.action.brief).toBe(daily.brief);
    }
    const told = await world("user");
    Object.assign(told.rt.store.require("s").tasks.tasks.at(-1) as Task, {
      tellTurn: null,
      lastTellHash: "h1",
    });
    const said = told.rt.store
      .view("s")
      .filter((e) => e.kind === "user")
      .at(-1) as UserEntry;
    await told.rt.store.patch("s", said.id, { text: "перепиши утреннюю сводку по новому скиллу" });
    const quoted = await told.run(
      ["--brief", BRIEF, "--user-words", "утреннюю сводку по новому скиллу"],
      "thr_wk1",
    );
    expect(quoted.exitCode, quoted.stdout ?? quoted.stderr).toBe(0);
  }

  test("--user-words from work begun in a wake, the terminal and an unapproved routine", async () => {
    const woke = await world("wake");
    // AGT-479 (D-094): under 20 characters counts only as a whole message («включи» is one here).
    const words = await woke.run(["--brief", BRIEF, "--user-words", "включ"], "thr_wk1");
    expect(words.exitCode).not.toBe(0); // under 20 characters, not a whole message
    await userTurn(woke.rt);
    const said = woke.rt.store
      .view("s")
      .filter((e) => e.kind === "user")
      .at(-1) as UserEntry;
    await woke.rt.store.patch("s", said.id, { text: "перепиши утреннюю сводку по новому скиллу" });
    startTurn(woke.rt.store.require("s").agent.frontDesk, null);
    const quoted = await woke.run(
      ["--brief", BRIEF, "--user-words", "утреннюю сводку по новому скиллу"],
      "thr_wk1",
    );
    expect(quoted.exitCode, quoted.stdout ?? quoted.stderr).toBe(0);
    const term = await woke.run(["--brief", BRIEF]);
    expect(term.exitCode, term.stdout ?? term.stderr).toBe(0);
    const { rt } = await setup();
    await addRoutine(rt, "s", daily, NOW);
    const id = rt.store.require("s").routines.routines[0]?.id as string;
    await expect(updateRoutine(rt, "s", id, { brief: BRIEF }, { via: "cli" }, NOW)).rejects.toThrow(
      /never turned on/,
    );
    await agt460AfterAgentTell();
  });
});
