// AGT-492: the shared fixture of the Edit tests (routineEdit, routineEditFlow).

import { fakeRuntime, startTurn, testSettings } from "./fakes.ts";
import { newClientKey } from "./ids.ts";
import { MINUTE } from "./routine-time.ts";
import { type SaveArgs, saveRoutine, settleRun } from "./routines.ts";
import type { Runtime } from "./runtime.ts";
import type { UserEntry } from "./types.ts";

export const NOW = Date.parse("2026-11-29T12:00:00Z"); // Sunday 13:00 in Madrid
export const TZ = "Europe/Madrid";
export const BOUND = "thr_bound1";

export async function setup() {
  const f = await fakeRuntime(
    {
      spawn: async () => ({ id: `thr_w${Math.random().toString(36).slice(2, 8)}` }),
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        environmentId: null,
        projectId: "proj_personal",
        status: "active",
      }),
      list: async ({ threadIds }: { threadIds?: string[] }) =>
        (threadIds ?? []).map((id) => ({
          id,
          title: id === BOUND ? "Сборка релиза" : `Тред ${id}`,
          titleFallback: null,
          projectId: "proj_personal",
          updatedAt: NOW - 60 * MINUTE,
        })),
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
  f.rt.settings = { ...testSettings, maxWorkers: 3 };
  f.rt.onRoutineSettled = (slug, task) => settleRun(f.rt, slug, task);
  f.rt.store.bindings.threads[BOUND] = { agent: "s", by: "user", at: new Date(NOW).toISOString() };
  return f;
}

export async function userTurn(rt: Runtime) {
  const e = (await rt.store.append("s", {
    kind: "user",
    text: "заведи рутины",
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
  startTurn(rt.store.require("s").agent.frontDesk, e.id);
}

export const brief = "Check the inbox and list what needs the user.";

/** One routine of each kind, saved in the user's turn; then the turn ends (no user turn after). */
export async function seed(rt: Runtime, only?: string[]) {
  await userTurn(rt);
  const ids: Record<string, string> = {};
  const all: Array<[string, SaveArgs["when"]]> = [
    ["cron", { type: "cron", cron: "0 9 * * 1-5" }],
    ["interval", { type: "interval", everyMinutes: 120 }],
    ["once", { type: "once", at: "2026-11-30T18:30" }],
    ["hook", { type: "hook" }],
    ["thread", { type: "thread", thread: "сборка" }],
  ];
  for (const [title, when] of all) {
    if (only && !only.includes(title)) continue;
    const out = await saveRoutine(rt, "s", { title, label: title, brief, when }, NOW);
    if (!("id" in out)) throw new Error("expected a save");
    ids[title] = out.id;
  }
  startTurn(rt.store.require("s").agent.frontDesk, null);
  return ids as Record<"cron" | "interval" | "once" | "hook" | "thread", string>;
}

export const routineOf = (rt: Runtime, id: string) => {
  const r = rt.store.require("s").routines.routines.find((x) => x.id === id);
  if (!r) throw new Error("no routine");
  return r;
};
export const snap = (x: unknown) => JSON.parse(JSON.stringify(x));
