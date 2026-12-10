import { describe, expect, test } from "bun:test";
import { fakeRuntime, startTurn, testSettings } from "./fakes.ts";
import { newClientKey } from "./ids.ts";
import { fireRoutine, saveRoutine, scopeHashOf, settleRun } from "./routines.ts";
import { parseRoutinesFile } from "./routines-file.ts";
import type { Task, UserEntry } from "./types.ts";

const NOW = Date.parse("2026-11-29T12:00:00Z");

async function setup(vm: { configured?: boolean; secrets?: boolean } | null) {
  const spawned: Array<{ input: Array<{ text?: string }>; title: string }> = [];
  const calls: string[] = [];
  const f = await fakeRuntime(
    {
      spawn: async (a: { input: Array<{ text?: string }>; title: string }) => {
        spawned.push(a);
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
      plugins: {
        callRpc: async ({ method, pluginId }: { method: string; pluginId?: string }) => {
          // AGT-406: the push level of a new thread is not a VM call.
          if (pluginId === "push-notifications") return { ok: true };
          calls.push(method);
          if (!vm) throw new Error("no such plugin");
          if (method === "integration_info")
            return { api: 1, configured: vm.configured ?? true, reachable: true };
          if (method === "owner_ensure_place")
            return {
              place: "agent-s",
              created: false,
              screenPath: "/vm/screen/agent-s",
              ...(vm.secrets === undefined ? {} : { secrets: vm.secrets }),
            };
          return { place: "agent-s" };
        },
      },
    },
  );
  f.rt.settings = { ...testSettings, maxWorkers: 2 };
  f.rt.onRoutineSettled = (slug, task) => settleRun(f.rt, slug, task);
  const e = (await f.rt.store.append("s", {
    kind: "user",
    text: "каждый будний день проверяй SchoolPortal",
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
  startTurn(f.rt.store.require("s").agent.frontDesk, e.id);
  return { ...f, spawned, calls };
}

const daily = {
  title: "School",
  label: "every weekday at 8:00",
  when: { type: "cron" as const, cron: "0 8 * * 1-5" },
  brief: "Read the school portal and report new messages.",
};

describe("browser routines", () => {
  test("a run gets the agent's browser: place bound, brief has the browser lines", async () => {
    const { rt, spawned, calls } = await setup({ secrets: true });
    const saved = await saveRoutine(rt, "s", { ...daily, computer: true }, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    expect(rt.store.require("s").routines.routines[0]?.action.computer).toBe(true);
    const out = await fireRoutine(rt, "s", saved.id, {
      cause: "manual",
      scheduledFor: null,
      now: NOW,
    });
    expect(out.status).toBe("started");
    const task = rt.store.require("s").tasks.tasks[0] as Task;
    expect(task.computer).toEqual({ place: "agent-s" });
    const brief = spawned[0]?.input[0]?.text ?? "";
    expect(brief).toContain('own place "agent-s"');
    expect(brief).toContain("browser_fill_secret");
    expect(calls).toContain("owner_prebind");
    expect(calls).toContain("owner_bind_thread");
  });

  test("1Password not connected: the brief points to browser_request_login, not to a fill", async () => {
    const { rt, spawned } = await setup({ secrets: false });
    const saved = await saveRoutine(rt, "s", { ...daily, computer: true }, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    await fireRoutine(rt, "s", saved.id, { cause: "manual", scheduledFor: null, now: NOW });
    const brief = spawned[0]?.input[0]?.text ?? "";
    expect(brief).toContain('own place "agent-s"');
    expect(brief).toContain("1Password is not connected yet");
    expect(brief).toContain("browser_request_login");
  });

  test("an older VM plugin (no secrets field): no mention of browser_request_login", async () => {
    const { rt, spawned } = await setup({});
    const saved = await saveRoutine(rt, "s", { ...daily, computer: true }, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    await fireRoutine(rt, "s", saved.id, { cause: "manual", scheduledFor: null, now: NOW });
    const brief = spawned[0]?.input[0]?.text ?? "";
    expect(brief).toContain("browser_fill_secret");
    expect(brief).not.toContain("browser_request_login");
  });

  test("saving a browser routine without the VM plugin is refused with the reason", async () => {
    const { rt } = await setup(null);
    await expect(saveRoutine(rt, "s", { ...daily, computer: true }, NOW)).rejects.toThrow(
      /Agent VM plugin/,
    );
  });

  test("a routine without computer never calls the VM plugin and has no browser", async () => {
    const { rt, spawned, calls } = await setup({ secrets: true });
    const saved = await saveRoutine(rt, "s", daily, NOW);
    if (!("id" in saved)) throw new Error("expected a save");
    expect("computer" in (rt.store.require("s").routines.routines[0]?.action ?? {})).toBe(false);
    await fireRoutine(rt, "s", saved.id, { cause: "manual", scheduledFor: null, now: NOW });
    expect(calls).toEqual([]);
    expect((rt.store.require("s").tasks.tasks[0] as Task).computer).toBeUndefined();
    expect(spawned[0]?.input[0]?.text ?? "").not.toContain("browser_");
  });

  test("an old routines.json without the field parses and keeps its scope hash", () => {
    const action = {
      kind: "work",
      brief: "b",
      taskKind: "text",
      where: { mode: "scratch" },
      report: "when-something",
      wake: true,
    };
    const trigger = { type: "cron", cron: "0 8 * * 1-5", timezone: "Europe/Madrid" };
    const hash = scopeHashOf({ trigger, action, authorised: [] } as never);
    const text = JSON.stringify({
      schema: 1,
      routines: [
        {
          id: "rt_abcdefgh",
          title: "Old",
          label: "weekdays",
          trigger,
          action,
          authorised: [],
          paused: null,
          pausedNote: null,
          rev: 3,
          scopeHash: hash,
          nextRunAt: null,
          lastStartAt: null,
          failures: 0,
          createdAt: "2026-11-01T00:00:00.000Z",
          updatedAt: "2026-11-01T00:00:00.000Z",
          createdEntryId: null,
        },
      ],
      runs: [],
      charges: [],
    });
    const parsed = parseRoutinesFile(text);
    const r = parsed?.routines[0];
    expect(r?.rev).toBe(3);
    expect(r && scopeHashOf(r)).toBe(hash);
  });
});
