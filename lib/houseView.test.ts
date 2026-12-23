// AGT-627: the overview's quiet bar, the two actions of a failed row, the stops.

import { beforeAll, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { actOn, canAct, closeAll, closeReport, stopRows, workLabel } from "./houseView.ts";
import type { HouseWorks, WorkRow } from "./houseWorks.ts";

const row = (ref: string | null, status = "failed", extra: Partial<WorkRow> = {}): WorkRow => ({
  key: `a:${ref}:1`,
  slug: "a",
  agent: "A",
  ref,
  revision: ref === null ? null : 1,
  title: `Work ${ref}`,
  status,
  by: null,
  text: null,
  at: null,
  chat: "a",
  entryId: null,
  threadId: null,
  routed: false,
  ...extra,
});
const works = (w: Partial<HouseWorks> = {}): HouseWorks => ({
  waits: [],
  late: [],
  running: [],
  done: [],
  routineRunsDone: 0,
  ...w,
});

test("the work button counts what waits, failed and runs, in that order, without zeros", () => {
  const words = (w?: HouseWorks) => workLabel(w).map((p) => `${p.text}|${p.tone}`);
  const two = [row("t_1"), row("t_2")];
  expect(words(works({ waits: [row("t_3")], late: two, running: two }))).toEqual([
    "1 waits on you|warning",
    "2 failed|destructive",
    "2 running|muted",
  ]);
  expect(words(works({ waits: two, running: [row("t_1")] }))).toEqual([
    "2 wait on you|warning",
    "1 running|muted",
  ]);
  // Overdue and stopped work did not fail, and is counted apart.
  const stopped = row("t_4", "stopped: an approval got no answer");
  expect(words(works({ late: [stopped] }))).toEqual(["1 overdue|destructive"]);
  expect(words(works({ late: [row("t_1"), stopped, row("t_2")] }))).toEqual([
    "2 failed|destructive",
    "1 overdue|destructive",
  ]);
  // Nothing open, and nothing read yet.
  expect(words(works({ done: two }))).toEqual(["Work|muted"]);
  expect(words()).toEqual(["Work|muted"]);
});

test("only a failed row with work behind it can be retried or closed", () => {
  expect(canAct(row("t_1"))).toBe(true);
  expect(canAct(row(null))).toBe(false);
  expect(canAct(row("t_1", "no activity"))).toBe(false);
  expect(canAct(row("t_1", "stopped: an approval got no answer"))).toBe(false);
  expect(canAct(row("t_1", "failed", { revision: null }))).toBe(false);
  // The call names the work as the row showed it.
  expect(actOn(row("t_1", "failed", { revision: 3 }))).toEqual({
    slug: "a",
    task: "t_1",
    expect: { state: "failed", revision: 3 },
  });
});

test("«Close all» closes one after another, goes on after a refusal and says how many", async () => {
  const seen: string[] = [];
  let open = 0;
  const result = await closeAll([row("t_1"), row("t_2"), row("t_3")], async (r) => {
    expect(++open).toBe(1);
    await Bun.sleep(0);
    open--;
    seen.push(r.ref ?? "");
    if (r.ref === "t_2") throw new Error("That work is still running; stop it first.");
  });
  expect(seen).toEqual(["t_1", "t_2", "t_3"]);
  expect(result).toEqual({ closed: 2, refused: 1 });
  expect(closeReport(result)).toBe("2 closed, 1 could not be closed");
  expect(closeReport({ closed: 3, refused: 0 })).toBe("3 closed");
});

test("the stops say their state; only a stop asks first", () => {
  const on = stopRows({ probesStopped: false, activeProbes: 8, housePaused: null });
  expect(on.map((r) => [r.id, r.state, r.on, r.button])).toEqual([
    ["probes", "Probes · 8 active", true, "Stop…"],
    ["house", "Routines and work are running", true, "Pause all…"],
  ]);
  expect(on.map((r) => r.confirm)).toEqual(["Stop", "Pause"]);
  const off = stopRows({ probesStopped: true, activeProbes: 0, housePaused: "2026-12-23" });
  expect(off.map((r) => [r.state, r.on, r.button])).toEqual([
    ["Probes are stopped", false, "Start"],
    ["Emergency pause is on", false, "Resume"],
  ]);
});

// The page's hooks and icons live on the host: the list's answer and a bare svg here.
let answer: HouseWorks = works();
beforeAll(() => {
  (globalThis as { __bbPluginRuntime?: unknown }).__bbPluginRuntime = {
    react: React,
    pluginSdkApp: {
      experimental_Icon: ({ name }: { name: string }) =>
        React.createElement("svg", { "data-icon": name }),
      useRpc: () => ({ call: async () => ({}) }),
      useBbNavigate: () => ({}),
      experimental_useRpcQuery: ({ method }: { method: string }) => ({
        data: method === "works.list" ? answer : undefined,
      }),
    },
  };
});

test("the overview opens on the agents: work folded, nothing that stops anything in sight", async () => {
  const { AgentsOverview } = await import("../ui/Overview.tsx");
  answer = works({ late: [row("t_1"), row("t_2")] });
  const page = (extra: object = {}) =>
    renderToStaticMarkup(
      React.createElement(AgentsOverview, {
        agents: [],
        sections: [],
        order: "manual",
        housePaused: null,
        activeProbes: 8,
        onOpen: () => undefined,
        onOpenWork: () => undefined,
        actions: {} as never,
        ...extra,
      }),
    );
  const h = page();
  expect(h).toMatch(/aria-expanded="false"[^>]*>.*2 failed/);
  expect(h).not.toContain("data-work-row");
  expect(h).not.toMatch(/Stop|Pause|Close/);
  for (const name of ["All threads", "Saved", "Settings"])
    expect(h).toMatch(new RegExp(`<button[^>]*aria-label="${name}"`));
  // A stopped state stays visible.
  expect(page({ probesStopped: true })).toContain("Start probes");
  expect(page({ housePaused: "2026-12-23" })).toContain("Emergency pause");
});

test("a failed row has Retry and Close beside its own tap; the section closes them together", async () => {
  const { WorkList } = await import("../ui/WorkList.tsx");
  const list = (late: WorkRow[]) =>
    renderToStaticMarkup(
      React.createElement(WorkList, {
        data: works({ late }),
        now: 0,
        onOpen: () => undefined,
        run: async () => undefined,
        reread: async () => undefined,
      }),
    );
  const h = list([row("t_1"), row("t_2"), row("t_3", "no activity"), row(null)]);
  expect(h.match(/>Retry</g)).toHaveLength(2);
  expect(h.match(/>Close</g)).toHaveLength(2);
  expect(h).toContain("Close all 2");
  // tasks.retry refuses a routed message, so its row does not offer it.
  const routed = list([row("t_1", "failed", { routed: true })]);
  expect(routed).toContain(">Close<");
  expect(routed).not.toContain(">Retry<");
  // A button inside a button would take the row's tap with it.
  expect(h).not.toMatch(/<button(?:(?!<\/button>).)*<button/);
  // The rule is on the heading; its line stands only under the chosen filter.
  expect(h).toMatch(/<h3[^>]*title="Failed in the last 7 days/);
  expect(h).not.toMatch(/<p[^>]*>Failed in the last/);
  expect(list([row("t_1"), row("t_3", "no activity")])).not.toContain("Close all");
});
