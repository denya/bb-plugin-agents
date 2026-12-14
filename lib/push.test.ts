// AGT-406 (SPEC v1 + v1.1): a push only for the user, in words they were told
// (the desk's reply), never an internal verdict; one push per event; BB's own
// turn pushes stay off the plugin's threads.

import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { backfillLevels, restoreLevels } from "./notifyLevel.ts";
import { chatList } from "./ops.ts";
import { notForUser, pushBody, pushTemplate } from "./push.ts";
import { addSources, promptSources, reportSources } from "./reportSources.ts";
import type { TurnOutcome } from "./turns.ts";
import type { Task } from "./types.ts";

type Outcome = (slug: string, task: Task, o: TurnOutcome) => Promise<void>;
type Push = { title: string; body: string; threadId?: string };

async function setup() {
  const rows: Array<Record<string, unknown>> = [];
  const pushes: Push[] = [];
  // BB's push plugin: the global level is "all", every thread inherits it.
  const levels = new Map<string, string>();
  const { rt } = await fakeRuntime({
    get: async (a: Record<string, unknown>) => ({
      id: a.threadId,
      environmentId: null,
      status: "idle",
    }),
    storageLocation: async () => ({ storageRootPath: "/nowhere" }),
    send: async () => ({ delivery: "sent", messageSequence: 1 }),
    events: {
      list: async (a: Record<string, unknown>) =>
        a.threadId === "thr_fd" ? rows.filter((r) => Number(r.seq) > Number(a.afterSeq ?? 0)) : [],
    },
    interactions: { list: async () => [] },
    queuedMessages: { list: async () => [], delete: async () => ({}) },
  });
  (rt.sdk as unknown as { plugins: unknown }).plugins = {
    callRpc: async (a: { method: string; input: Record<string, unknown> }) => {
      if (a.method === "notifications.send") {
        pushes.push(a.input as Push);
        return { ok: true, channels: ["mobile"] };
      }
      // BB 0.51's shape: only threads with their own level, keyed by id.
      if (a.method === "threadNotifications.list")
        return {
          threads: Object.fromEntries(
            (a.input.threadIds as string[])
              .filter((id) => levels.has(id) && levels.get(id) !== "inherit")
              .map((id) => [id, { own: levels.get(id), ancestorCap: null }]),
          ),
        };
      if (a.method === "threadNotifications.set") {
        levels.set(a.input.threadId as string, a.input.level as string);
        return { ok: true };
      }
      throw new Error(`unexpected ${a.method}`);
    },
  };
  rt.settings = { ...rt.settings, notifyResults: true, notifyNeedsYou: true };
  const task = (over: Partial<Task> = {}) => {
    const t = {
      ref: "t_test01",
      revision: 1,
      title: "Ledger totals",
      state: "running",
      threadId: "thr_t_test01",
      environmentId: "env_x",
      eventCursor: 0,
      wake: true,
      pick: null,
      brief: "Sum the ledger",
      kind: "scratch",
      createdAt: new Date().toISOString(),
      ...over,
    } as unknown as Task;
    rt.store.require("s").tasks.tasks = [t];
    return t;
  };
  const onOutcome = (rt as unknown as { onWorkerOutcome: Outcome }).onWorkerOutcome.bind(rt);
  const result = (t: Task, text: string) =>
    onOutcome("s", t, {
      turnId: "u1",
      status: "completed",
      text,
      error: null,
      seq: 5,
    } as TurnOutcome);
  const deskTurn = async (id: string, text: string) => {
    const s = rows.length;
    rows.push(
      {
        seq: s + 1,
        type: "client/turn/requested",
        scope: { kind: "thread" },
        data: { originPluginId: "agents", target: { kind: "new-turn" }, input: [] },
      },
      { seq: s + 2, type: "turn/started", scope: { kind: "turn", turnId: id }, data: {} },
      {
        seq: s + 3,
        type: "item/completed",
        scope: { kind: "turn", turnId: id },
        data: { item: { type: "agentMessage", text } },
      },
      {
        seq: s + 4,
        type: "turn/completed",
        scope: { kind: "turn", turnId: id },
        data: { status: "completed" },
      },
    );
    await rt.processThread("s", "thr_fd");
  };
  return { rt, pushes, levels, task, result, deskTurn };
}

// Work another agent asked for never pushes: lib/agentRequest.test.ts (B-144).
test("1. internal text never reaches the phone: a verdict result, a silent reply", async () => {
  const a = await setup();
  await a.result(a.task({ wake: false }), "STATUS: done\nVERDICT: info\nThe site build is ready.");
  expect(a.pushes.map((p) => p.body)).toEqual(["Done: “Ledger totals”"]);
  expect(notForUser("[[silent]]")).toBe(true);
  expect(notForUser("VERDICT: info\nBuilt 0.9.5")).toBe(true);
  expect(notForUser("**VERDICT: changes**")).toBe(true);
  expect(notForUser("Built 0.9.5 and it waits for the designer.")).toBe(false);
});

test("2. the user's result: one push, the desk's first paragraph, with the desk thread", async () => {
  const a = await setup();
  const t = a.task();
  await a.result(t, "STATUS: done\nTotals: A 1 351,75, B 220,10.");
  // The card waits for the desk: nothing yet.
  expect(a.pushes).toEqual([]);
  await a.deskTurn(
    "w1",
    "Посчитал итоги: больше всего A, 1 351,75. Нужно только проверить B.\n\nДетали в карточке.",
  );
  expect(a.pushes).toHaveLength(1);
  const p = a.pushes[0] as Push;
  expect(p.body).toBe("Посчитал итоги: больше всего A, 1 351,75. Нужно только проверить B.");
  expect(p.threadId).toBe("thr_fd");
  for (const bad of ["Reply to check", "Needs you", "VERDICT", "t_test01", "thr_"])
    expect(p.body).not.toContain(bad);
});

test("3. the push is in the chat's language: a Spanish reply, Spanish and Russian templates", async () => {
  const a = await setup();
  await a.result(a.task(), "STATUS: done\nTotales listos.");
  await a.deskTurn("w1", "Listo: el total más alto es A, 1 351,75.\n\nEl resto en la tarjeta.");
  expect(a.pushes.map((p) => p.body)).toEqual(["Listo: el total más alto es A, 1 351,75."]);
  expect(pushTemplate("Spanish", "done", "Ledger totals")).toBe("Listo: «Ledger totals»");
  expect(pushTemplate("Russian", "failed", "Итоги")).toBe("Не получилось: «Итоги»");
  expect(pushTemplate("Klingon", "done", "X")).toBe("Done: “X”");
});

test("4. one push per event: the same key twice pushes once", async () => {
  const a = await setup();
  const t = a.task({ wake: false, state: "needs_you" } as Partial<Task>);
  await a.rt.notify("s", t, "Нужно ваше решение: оплатить счёт?", "needs_you", { key: "k1" });
  await a.rt.notify("s", t, "Нужно ваше решение: оплатить счёт?", "needs_you", { key: "k1" });
  expect(a.pushes).toHaveLength(1);
  expect(a.pushes[0]?.body).toBe("Нужно ваше решение: оплатить счёт?");
});

test("5. BB stays quiet on the plugin's threads; unloading gives the old level back", async () => {
  const a = await setup();
  a.task({ threadId: "thr_w1" });
  a.levels.set("thr_w1", "all");
  expect(await backfillLevels(a.rt)).toBe(2);
  expect(a.levels.get("thr_fd")).toBe("input-only");
  expect(a.levels.get("thr_w1")).toBe("muted");
  // A second start never takes its own level for the user's.
  expect(await backfillLevels(a.rt)).toBe(2);
  await restoreLevels(a.rt);
  expect(a.levels.get("thr_fd")).toBe("inherit");
  expect(a.levels.get("thr_w1")).toBe("all");
});

test("7. a silent desk on the user's work: one push from the template, never the verdict", async () => {
  const a = await setup();
  await a.result(a.task(), "STATUS: done\nVERDICT: ok\nTotals filed.");
  await a.deskTurn("w1", "[[silent]]");
  expect(a.pushes.map((p) => p.body)).toEqual(["Done: “Ledger totals”"]);

  const b = await setup();
  await b.result(b.task(), "STATUS: done\nTotals filed.");
  await b.deskTurn("w1", "VERDICT: info\nnothing for the user");
  expect(b.pushes).toHaveLength(1);
  expect(b.pushes[0]?.body).not.toContain("VERDICT");
});

test("a failure of the user's work: one push in the chat's language", async () => {
  const a = await setup();
  await a.result(a.task({ wake: false }), "STATUS: failed\nThe ledger file is missing.");
  await a.result(a.rt.store.require("s").tasks.tasks[0] as Task, "STATUS: failed\nagain");
  expect(a.pushes.map((p) => p.body)).toEqual(["Didn't work out: “Ledger totals”"]);
});

test("a reply to the user's own message: pushed only when it comes late", async () => {
  for (const late of [false, true]) {
    const a = await setup();
    await a.rt.chatSend("s", {
      clientKey: `ck_${"7".padStart(16, "0")}`,
      text: "сверь счета",
      attachments: [],
      replyTo: null,
      sender: { kind: "user" },
    });
    const asked = a.rt.store.view("s").find((e) => e.kind === "user");
    if (!asked) throw new Error("no user entry");
    if (late)
      await a.rt.store.patch("s", asked.id, { ts: new Date(Date.now() - 300_000).toISOString() });
    await a.deskTurn("d1", "Сверил: расхождений нет.\n\nПодробности ниже.");
    expect(a.pushes.map((p) => p.body)).toEqual(late ? ["Сверил: расхождений нет."] : []);
  }
});

test("the body is the first paragraph cut at a sentence", () => {
  const long = `${"Первое предложение достаточно длинное, чтобы занять место. ".repeat(3)}Хвост без точки который не влезет никогда и никак`;
  const b = pushBody(`- **${long}**\n\nВторой абзац.`);
  expect(b.length).toBeLessThanOrEqual(180);
  expect(b.endsWith(".")).toBe(true);
  expect(b).not.toContain("**");
});

test("AGT-530: DETAILS: never leaks into pushBody or worker/desk pushes while Task.result keeps it", async () => {
  expect(pushBody("Писем нет.\n\nDETAILS:\n- gws gmail users messages list")).toBe("Писем нет.");
  expect(pushBody("DETAILS:\n- only technical")).toBe("");

  const a = await setup();
  const t = a.task({ wake: false });
  await a.result(
    t,
    "STATUS: done\nАбонемент ещё не куплен.\nDETAILS:\n- gws gmail users messages list (HTTP 200 OK)",
  );
  expect(a.pushes.map((p) => p.body)).toEqual(["Абонемент ещё не куплен."]);
  expect(a.pushes[0]?.body).not.toContain("gws");
  expect(t.result?.text).toContain("DETAILS:");
  expect(t.result?.text).toContain("gws gmail users messages list");
});

test("AGT-530: front-desk completion stores AgentEntry.details separately without leaking to push", async () => {
  const a = await setup();
  await a.rt.chatSend("s", {
    clientKey: `ck_${"8".padStart(16, "0")}`,
    text: "проверь почту",
    attachments: [],
    replyTo: null,
    sender: { kind: "user" },
  });
  const asked = a.rt.store.view("s").find((e) => e.kind === "user");
  if (!asked) throw new Error("no user entry");
  await a.rt.store.patch("s", asked.id, { ts: new Date(Date.now() - 300_000).toISOString() });
  await a.deskTurn(
    "d_det",
    "Новых писем нет.\n\nDETAILS:\n- Проверен Gmail через gws gmail users messages list",
  );
  const reply = a.rt.store.view("s").find((e) => e.kind === "agent");
  expect(reply?.kind).toBe("agent");
  if (reply?.kind === "agent") {
    expect(reply.text).toBe("Новых писем нет.");
    expect(reply.details).toBe("- Проверен Gmail через gws gmail users messages list");
  }
  expect(a.pushes.map((p) => p.body)).toEqual(["Новых писем нет."]);

  // DETAILS-only reply must not vanish into [[silent]].
  await a.deskTurn("d_only", "DETAILS:\n- Checked cache.json");
  const fallback = a.rt.store
    .view("s")
    .filter((e) => e.kind === "agent")
    .at(-1);
  expect(fallback?.kind).toBe("agent");
  if (fallback?.kind === "agent") {
    expect(fallback.text).toBe("- Checked cache.json");
    expect(fallback.details).toBeUndefined();
  }
});

test("AGT-523: a local check on a return stays quiet, then one summary with both sources", async () => {
  const a = await setup();
  const record = a.rt.store.require("s");
  const exchange = { id: "x_build", asker: "s", depth: 1, chain: ["s", "build"] };
  for (const to of ["design", "build"])
    record.exchanges.items.push({
      id: `x_${to}`,
      to,
      depth: 1,
      chain: ["s", to],
      reportRoot: "c_000005",
      state: "resolved",
      resolution: "done",
      askedAt: new Date().toISOString(),
      text: "check",
      due: 0,
      results: 1,
      wake: true,
      root: `x_${to}`,
      visited: [],
      ...(to === "build" ? { boardCard: "ABC-1" } : {}),
      replies: [
        {
          key: to,
          from: to,
          text: `${to} finding`,
          kind: "result",
          title: null,
          at: new Date().toISOString(),
        },
      ],
    });
  const page = () => chatList(a.rt, { slug: "s", limit: 1 });
  const t = a.task({ exchange });
  await a.result(t, "STATUS: done\nLocal check");
  expect(page().unread.count).toBe(0);
  expect(a.pushes).toEqual([]);
  await a.deskTurn("w1", "Both reviewed. One limitation remains.");
  expect(page().unread.count).toBe(1);
  const first = page().entries[0];
  expect(first).toMatchObject({ kind: "agent", audience: "user" });
  if (first?.kind !== "agent") throw Error("missing summary");
  expect(first.details).toContain("design finding");
  expect(first.details).toContain("build finding");
  expect(a.pushes.map((p) => p.body)).toEqual(["Both reviewed. One limitation remains."]);
  record.agent.readCursor = first.id;
  const branch = record.exchanges.items.find((i) => i.id === exchange.id);
  if (!branch) throw Error("missing branch");
  branch.replies?.push({
    key: "late",
    kind: "result",
    from: "build",
    title: null,
    at: new Date().toISOString(),
    text: "Late supporting evidence",
  });
  const late = a.task({ ref: "t_test02", threadId: "thr_second", exchange });
  record.tasks.tasks.push(t);
  (a.rt as unknown as { awaiting: Map<string, number> }).awaiting.clear();
  await a.result(late, "STATUS: done\nLate check");
  // The same turn opens a follow-up while correcting the published answer.
  branch.state = "sent";
  a.rt.noteStep("s");
  await a.deskTurn("w2", "Both reviewed. The limitation has been resolved.");
  expect(a.rt.store.entry("s", first.id)).toMatchObject({
    text: "Both reviewed. The limitation has been resolved.",
    details: expect.stringContaining("Late supporting evidence"),
  });
  expect(page().unread.count).toBe(0);
  expect(a.pushes).toHaveLength(1);
  expect(
    a.rt.store.view("s").filter((e) => e.kind === "agent" && e.audience === "user"),
  ).toHaveLength(1);
  expect(record.agent.readCursor).toBe(first.id);
  branch.delivered = [
    "x_build:answer#card:receipt",
    "x_build:result:t_one:1#card:one",
    "x_build:result:t_one:2#card:two",
  ];
  const notes = await reportSources(
    [branch],
    (x) => x,
    async (r) => r.text,
    async () =>
      ["one", "two", "receipt", "unrelated"].map((id) => ({
        id,
        kind: "user",
        authorName: null,
        threadId: null,
        createdAt: "",
        body: `finding-${id} ${"long ".repeat(1600)}end-${id}\nref: internal`,
      })),
  );
  const legacy = [
    "desk detail",
    "~~~\nbuild · ABC-1\n~~~",
    "~~~\nbuild · ABC-1\nfinding-one [cut]\n~~~",
    "~~~\ncode\nkeep this\n~~~",
  ]
    .join("\n\n")
    .replaceAll("~~~", "`".repeat(3));
  const canonical = addSources(legacy, notes);
  expect(canonical).toContain("desk detail");
  expect(canonical).toContain("keep this");
  expect(canonical).toContain("end-one");
  expect(canonical).not.toContain("[cut]");
  expect(promptSources(notes).join(" ")).toContain("[cut]");
  expect(addSources(canonical, notes)).toBe(canonical);
  expect(canonical.match(/finding-one/g)).toHaveLength(1);
  expect(notes.join(" ")).toContain("finding-one");
  expect(notes.join(" ")).toContain("finding-two");
  expect(notes.join(" ")).not.toMatch(/finding-(receipt|unrelated)|ref: internal/);
  const missing = await reportSources(
    [branch],
    (x) => x,
    async (r) => r.text,
    async () => null,
  );
  expect(missing.join(" ")).toContain("Card comment unavailable");
  expect(missing.join(" ")).toContain("Late supporting evidence");
});
