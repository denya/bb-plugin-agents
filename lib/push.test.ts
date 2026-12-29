// AGT-406 (SPEC v1 + v1.1): a push only for the user, in words they were told
// (the desk's reply), never an internal verdict; one push per event; BB's own
// turn pushes stay off the plugin's threads.

import { expect, test } from "bun:test";
import { dispatchContent } from "./dispatchContent.ts";
import { fakeRuntime, userTurn } from "./fakes.ts";
import { backfillLevels, restoreLevels } from "./notifyLevel.ts";
import { type Part, visibleParts } from "./oneAnswer.ts";
import { chatList } from "./ops.ts";
import { notForUser, pushBody, pushTemplate } from "./push.ts";
import { addSources, promptSources, reportSources } from "./reportSources.ts";
import { Roles } from "./roles.ts";
import { ROUTINE_QUESTION_MS, settleRun } from "./routines.ts";
import { Runtime } from "./runtime.ts";
import { Store } from "./store.ts";
import type { TurnOutcome } from "./turns.ts";
import type { Routine, RoutineRun, Task } from "./types.ts";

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
      if (a.method === "notifications.capabilities")
        throw Object.assign(new Error("unsupported method"), { code: "unknown_method" });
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

test("3. the push is the agent's words in their language; the plugin's own line is English", async () => {
  const a = await setup();
  await a.result(a.task(), "STATUS: done\nTotales listos.");
  await a.deskTurn("w1", "Listo: el total más alto es A, 1 351,75.\n\nEl resto en la tarjeta.");
  expect(a.pushes.map((p) => p.body)).toEqual(["Listo: el total más alto es A, 1 351,75."]);
  expect(pushTemplate("done", "Ledger totals")).toBe("Done: “Ledger totals”");
  expect(pushTemplate("failed", "Итоги")).toBe("Didn't work out: “Итоги”");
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
  // The same turn opens a follow-up: a new message, the first one as it was (AGT-574).
  branch.state = "sent";
  a.rt.noteStep("s");
  await a.deskTurn("w2", "Both reviewed. The limitation has been resolved.");
  expect(a.rt.store.entry("s", first.id)).toMatchObject({
    text: "Both reviewed. One limitation remains.",
    details: first.details,
  });
  expect(page().entries[0]).toMatchObject({
    text: "Both reviewed. The limitation has been resolved.",
    details: expect.stringContaining("Late supporting evidence"),
  });
  expect(page().unread.count).toBe(1);
  expect(a.pushes).toHaveLength(1);
  expect(
    a.rt.store.view("s").filter((e) => e.kind === "agent" && e.audience === "user"),
  ).toHaveLength(2);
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

async function dispatch() {
  const a = await setup();
  const turn = await userTurn(a.rt.store);
  const t = a.task({
    turn: "older",
    tellTurn: turn,
    revision: 3,
    wake: false,
    where: { mode: "scratch" },
  });
  await a.rt.dispatched("s", t.ref);
  return { ...a, t, turn };
}

test("reused work stops before or after a desk promise, with one failure per revision", async () => {
  for (const before of [true, false]) {
    const a = await dispatch();
    a.rt.dispatchChecker = (rt, text) =>
      dispatchContent(rt, text, async () => ({ text: '{"omit":[0]}', model: "fixture", ms: 0 }));
    const say = () => a.deskTurn("desk", "Working on the ledger.");
    if (!before) await say();
    await a.result(a.t, "STATUS: failed\nMissing ledger.");
    if (before) await say();
    const entries = a.rt.store.view("s");
    expect(entries.filter((e) => e.kind === "agent").map((e) => e.text)).toEqual(
      before ? [] : ["Ledger totals · in progress"],
    );
    if (!before) expect(entries.find((e) => e.kind === "agent")).toMatchObject({ progress: true });
    expect(entries.at(-1)).toMatchObject({ kind: "task", event: "failed" });
    expect(entries.at(-1)?.text).toContain("Missing ledger.");
    expect(entries.at(-1)?.text).toContain("Retry");
    expect(a.pushes).toHaveLength(1);
    a.t.revision++;
    await a.result(a.t, "STATUS: failed\nNew refusal");
    expect(
      a.rt.store.view("s").filter((e) => e.kind === "task" && e.event === "failed"),
    ).toHaveLength(2);
    expect(a.pushes).toHaveLength(2);
    a.rt.dispose();
  }
});

test("append rechecks a replaced attempt and retains useful facts and independent progress", async () => {
  const a = await dispatch();
  const store = a.rt.store;
  const other = { ...a.t, ref: "t_second", threadId: "thr_other", title: "Inventory" };
  store.require("s").tasks.tasks.push(other);
  await a.rt.dispatched("s", other.ref);
  const append = store.append.bind(store);
  store.append = (slug, input) => {
    if (typeof input === "function") a.t.revision++;
    return append(slug, input);
  };
  await a.deskTurn(
    "desk",
    "[[answer]]Total: 42.\n[[progress:t_test01]]Working on ledger.\n[[progress:t_second]]Counting inventory.",
  );
  expect(store.view("s").at(-1)?.text).toBe("Total: 42.\n\nInventory · in progress");
  expect(store.view("s").at(-1)).not.toHaveProperty("progress");
  expect(a.pushes).toHaveLength(0);
  a.rt.dispose();
});

test("a restored stopped attempt keeps facts verbatim and cannot announce progress", async () => {
  for (const withDetails of [false, true])
    for (const [fact, body] of [
      ["", "Сейчас соберу корзину."],
      ["", "Сейчас всё сделаем."],
      ["", "Я займусь этим."],
      ["Заказ передан курьеру.", "Заказ передан курьеру. Сейчас соберу корзину."],
      ["Оплата прошла по счёту за июль.", "Оплата прошла по счёту за июль."],
      ["Заказ доставлен к полудню.", "Заказ доставлен к полудню."],
      ["Оплата по ноябрю прошла.", "Оплата по ноябрю прошла."],
      ["Заказ передан врачу.", "Заказ передан врачу."],
      ["Заказ отправлен Игорю.", "Заказ отправлен Игорю."],
      ["Заявка принята в работу.", "Заявка принята в работу."],
    ] as const) {
      const a = await dispatch();
      let sends = 0;
      Object.assign(a.rt.sdk.threads, {
        send: async () => {
          sends++;
        },
        spawn: async () => {
          sends++;
        },
      });
      await a.result(a.t, "STATUS: failed\nMissing ledger.");
      await a.deskTurn("desk", withDetails ? `${body}\n\nDETAILS:\nReference 37` : body);
      a.rt.dispose();
      const fresh = new Store(a.rt.store.root);
      await fresh.loadAll();
      const next = new Runtime(a.rt.bb, fresh, new Roles(), a.rt.settings);
      await next.reconcile("s", false);
      const last = chatList(next, { slug: "s", limit: 10 }).entries.at(-1)!;
      const visible = last.parts ? visibleParts(last.parts) : [last];
      expect(visible.filter((e) => e.kind === "agent").map((e) => e.text)).toEqual(
        fact ? [fact] : [],
      );
      expect(visible.at(-1)).toMatchObject({ kind: "task", event: "failed" });
      expect(visible.some((e) => "details" in e && e.details?.includes("Reference 37"))).toBe(
        withDetails,
      );
      expect(sends).toBe(0);
      expect(a.pushes).toHaveLength(1);
      next.dispose();
    }
});

/** AGT-637: every answer the chat shows, in order: a failure stands in a block of its own. */
const answersShown = (rt: Runtime) =>
  chatList(rt, { slug: "s", limit: 10 })
    .entries.filter((e) => e.kind === "agent" || (e.kind === "task" && e.event !== "started"))
    .flatMap((e) => (e.parts ? visibleParts(e.parts) : [e as Part]));

test("restored facts survive changes of subject, voice and word order without a verifier", async () => {
  for (const withDetails of [false, true])
    for (const [fact, body, separate] of [
      ["", "Корзина будет собрана через пять минут.", false],
      ["", "Уже в процессе, скоро всё будет готово.", false],
      ["", "Начинаю оформление заказа.", false],
      ["", "Пошёл собирать корзину.", false],
      ["Заказ оплачен.", "Заказ оплачен. Курьер будет вызван через минуту.", false],
      ["Заказ оплачен", "Заказ оплачен и сейчас соберу корзину.", false],
      ["Заказ оплачен", "Заказ оплачен — сейчас соберу корзину.", false],
      ["Чек получен.", "Чек получен. Уже занимаюсь заказом.", false],
      ["Сумма к оплате — 45 евро.", "Сумма к оплате — 45 евро. Сейчас оформлю заказ.", false],
      [
        "По счёту вижу оплату 45 евро.",
        "По счёту вижу оплату 45 евро. Сейчас оформлю заказ.",
        false,
      ],
      ["Подтверждаю получение оплаты.", "Подтверждаю получение оплаты.", false],
      ["В выписке вижу два списания.", "В выписке вижу два списания.", false],
      ["Оплачено 50%.", "Сейчас оформлю заказ.", true],
    ] as const) {
      const a = await dispatch();
      if (separate) await a.rt.dispatched("s", a.t.ref, fact);
      await a.result(a.t, "STATUS: failed\nMissing ledger.");
      await a.deskTurn("desk", withDetails ? `${body}\n\nDETAILS:\nReference 37` : body);
      a.rt.dispose();
      const store = new Store(a.rt.store.root);
      await store.loadAll();
      const next = new Runtime(a.rt.bb, store, new Roles(), a.rt.settings);
      const visible = answersShown(next);
      expect(visible.filter((e) => e.kind === "agent").map((e) => e.text)).toEqual(
        fact ? [fact] : [],
      );
      expect(visible.at(-1)).toMatchObject({ kind: "task", event: "failed" });
      expect(a.pushes).toHaveLength(1);
      next.dispose();
    }
});

test("separate dispatch fields survive restart and never classify or echo desk status", async () => {
  for (const running of [true, false])
    for (const finding of [
      null,
      "В выписке вижу два списания.",
      "Курьер будет вызван через минуту — так указано в квитанции.",
    ]) {
      const a = await dispatch();
      await a.rt.dispatched("s", a.t.ref, finding);
      await a.rt.store.saveTasks("s");
      if (!running) await a.result(a.t, "STATUS: failed\nMissing ledger.");
      a.rt.dispose();
      const store = new Store(a.rt.store.root);
      await store.loadAll();
      const roles = new Roles();
      roles.set("thr_fd", { slug: "s", role: "front-desk", ref: null });
      const next = new Runtime(a.rt.bb, store, roles, a.rt.settings);
      let checks = 0;
      next.dispatchChecker = async () => {
        checks++;
        return "must not appear";
      };
      const process = next.processThread.bind(next);
      a.rt.processThread = process;
      await a.deskTurn("desk", "Unmarked text in any language.\nDETAILS:\nReference 37");
      await process("s", "thr_fd");
      expect(checks).toBe(0);
      const entries = store.view("s");
      expect(entries.filter((e) => e.kind === "agent").map((e) => e.text)).toEqual([
        ...(finding ? [finding] : []),
        ...(running ? ["Ledger totals · in progress"] : []),
      ]);
      if (!running) expect(entries.at(-1)).toMatchObject({ kind: "task", event: "failed" });
      next.dispose();
    }
});

test("a status verdict can remove a passive promise without checking its verb", async () => {
  const a = await dispatch();
  const result = await dispatchContent(a.rt, "Phase X → Beta", async () => ({
    text: '{"omit":[1]}',
    model: "fixture",
    ms: 0,
  }));
  expect(result).toBe("Phase X");
  a.rt.dispose();
});

test("a late partial answer and the stop survive reload in visible order", async () => {
  const a = await dispatch();
  await a.result(a.t, "STATUS: failed\nMissing ledger.");
  await a.deskTurn(
    "desk",
    "[[answer]]Use the monthly export.\n[[progress:t_test01]]Working on ledger.",
  );
  const store = new Store(a.rt.store.root);
  await store.loadAll();
  const parts = store.view("s").filter((e) => e.kind === "task" || e.kind === "agent");
  expect(visibleParts(parts).map((p) => p.kind)).toEqual(["agent", "task"]);
  expect(visibleParts(parts)[0]?.text).toBe("Use the monthly export.");
  expect(a.pushes).toHaveLength(1);
  a.rt.dispose();
});

test("restart before the failure card, after it and after a lost push reply never repeats delivery", async () => {
  for (const boundary of ["before", "after", "before-send", "lost"]) {
    const a = await dispatch();
    const store = a.rt.store;
    const append = store.append.bind(store);
    store.append = async (slug, input) => {
      if (
        typeof input !== "function" &&
        input.kind === "task" &&
        input.event === "failed" &&
        (boundary === "before" || boundary === "after")
      ) {
        if (boundary === "after") await append(slug, input);
        throw new Error("restart");
      }
      return append(slug, input);
    };
    let actions = 0;
    Object.assign(a.rt.sdk.threads, {
      send: async () => {
        actions++;
      },
      spawn: async () => {
        actions++;
      },
    });
    if (boundary === "before-send") {
      Object.assign(a.rt, {
        sendPush: async () => {
          throw new Error("restart");
        },
      });
    }
    if (boundary === "lost") {
      const call = a.rt.sdk.plugins.callRpc.bind(a.rt.sdk.plugins);
      Object.assign(a.rt.sdk.plugins, {
        callRpc: async (input: Parameters<typeof call>[0]) => {
          const result = await call(input);
          if (input.method === "notifications.send") throw new Error("lost receipt");
          return result;
        },
      });
    }
    await a
      .result(a.t, "STATUS: failed\nMissing ledger.")
      .catch((e) => expect(e.message).toBe("restart"));
    if (boundary === "before-send") {
      expect(a.pushes).toHaveLength(0);
      expect(a.t.failureDelivery?.phase).toBe("pending");
    }
    if (boundary === "lost") expect(a.t.failureDelivery?.phase).toBe("submitted");
    a.rt.dispose();
    for (let i = 0; i < 2; i++) {
      const fresh = new Store(store.root);
      await fresh.loadAll();
      const next = new Runtime(a.rt.bb, fresh, new Roles(), a.rt.settings);
      await next.reconcile("s", false);
      expect(fresh.view("s").filter((e) => e.kind === "task" && e.event === "failed")).toHaveLength(
        1,
      );
      expect(a.pushes).toHaveLength(1);
      expect(actions).toBe(0);
      next.dispose();
    }
  }
});

test("fallback before, during and after desk publication ends with one result or one stop", async () => {
  for (const order of ["before", "during", "after"])
    for (const success of [true, false]) {
      const a = await dispatch();
      let sends = 0;
      Object.assign(a.rt.sdk.threads, {
        send: async () => {
          sends++;
          return { delivery: "sent", messageSequence: 2 };
        },
      });
      const wait = () => {
        a.t.recovery = {
          step: "prepared",
          phase: "continuing",
          cause: "limit",
          sendKey: "fallback",
          since: new Date().toISOString(),
        };
        a.t.recoveryNote = "Continuing on backup";
        a.t.model = "backup";
      };
      if (order === "before") wait();
      if (order === "during") {
        const append = a.rt.store.append.bind(a.rt.store);
        a.rt.store.append = (slug, input) => {
          if (typeof input === "function") wait();
          return append(slug, input);
        };
      }
      await a.deskTurn("desk", "[[progress:t_test01]]Working on ledger.");
      if (order === "after") wait();
      await a.rt.decideLimits("s");
      await a.rt.decideLimits("s");
      await a.result(
        a.t,
        success ? "STATUS: done\nSaved once." : "STATUS: failed\nMissing ledger.",
      );
      const entries = a.rt.store.view("s");
      expect(entries.filter((e) => e.kind === "agent")).toHaveLength(order === "after" ? 1 : 0);
      expect(entries.filter((e) => e.kind === "notice").map((e) => e.text)).toEqual([
        "«Ledger totals»: Waiting for a fallback model.",
        "«Ledger totals»: Continuing on backup",
      ]);
      expect(entries.at(-1)).toMatchObject({ kind: "task", event: success ? "result" : "failed" });
      expect(a.pushes.map((p) => p.body)).toEqual([
        success ? "Saved once." : "Didn't work out: “Ledger totals”",
      ]);
      expect(sends).toBe(1);
      a.rt.dispose();
    }
});

test("an unmarked stale acknowledgement never inherits authority from DETAILS or hides facts", async () => {
  for (const withDetails of [true, false]) {
    // Each case has a world of its own: side by side they take half the time of one by one.
    const cases = [
      ["Проверю статус частично оплаченного заказа.", "Заказ частично оплачен", [0]],
      ["Проверю статус предварительно одобренной заявки.", "Заявка предварительно одобрена", [0]],
      ["Проверю статус оплаченного наполовину заказа.", "Заказ частично оплачен", [0]],
      ["Проверю статус полученного письма.", "Письмо получено", [0]],
      ["Проверю статус забронированного места.", "Место забронировано", [0]],
      ["Заявка принята и сейчас проверю её статус.", "Заявка принята", [1]],
      ["Заказ оплачен на 50% — проверю статус.", "Заказ оплачен на 50%", [1]],
      ["Проверю статус оплаченного на 35,5% заказа.", "Заказ оплачен на 35,5%", [0]],
      [
        "Проверю статус частично оплаченного заказа. Срок завтра.",
        "Заказ частично оплачен\nСрок завтра.",
        [0],
      ],
      ["Меню доступно.", "Меню доступно.", []],
      ["Заявка на следующую неделю принята.", "Заявка на следующую неделю принята.", []],
      ["Заявка принята", "Заявка принята", [0]],
      ["По принятой заявке сейчас проверю статус.", "Заявка принята", [0], true],
      ["Проверю статус уже оплаченного заказа.", "Заказ оплачен", [0], true],
      ["Заявка принята,сейчас проверю её статус.", "Заявка принята", [1]],
      ["Оплата получена • сейчас проверю доставку.", "Оплата получена", [1]],
      ["Заявка принята | проверю статус.", "Заявка принята", [1]],
      ["Заявка принята|проверю статус.", "Заявка принята", [1]],
      ["Заявка принята-проверю статус.", "Заявка принята", [1]],
      ["Проверю статус ещё не оплаченного заказа.", "", [0], true],
      ["Проверю статус•заявка принята.", "заявка принята.", [0]],
      ["Оплата получена→сейчас проверю доставку.", "Оплата получена", [1]],
      ["Проверю статус;заявка принята.", "заявка принята.", [0]],
      ["«Заявка принята|проверю статус.»", "Заявка принята", [1]],
      ["> Оплата получена • сейчас проверю доставку.", "Оплата получена", [1]],
      ["Оплата получена.Уточню доставку.", "Оплата получена.", [1]],
      ["Документы получены\u00a0⋅\u00a0отправлю ответ.", "Документы получены", [1]],
      ["Статус проверю/заявка принята.", "заявка принята.", [0]],
      ["Проверю статус оплаченного заказа.", "Заказ оплачен", [0], true],
      ["Заказ уже собираю", "", [0]],
      ["Вижу два оплаченных заказа", "Вижу два оплаченных заказа", []],
      ["Заказ уже собираю. Вижу два оплаченных заказа.", "Вижу два оплаченных заказа.", [0]],
      ["Вижу два оплаченных заказа. Заказ уже собираю.", "Вижу два оплаченных заказа.", [1]],
      ["Собираю корзину.", "", [0]],
      ["Собираю корзину. Магазин открыт до 21:00.", "Магазин открыт до 21:00.", [0]],
      ["Самовывоз доступен.\nСобираю корзину.", "Самовывоз доступен.", [1]],
      ["[[progress:t_test01]]Собираю корзину.", "", null],
      ["[[progress:t_test01]]Собираю корзину.\nФото не требуется.", "Фото не требуется.", null],
      ["[[answer]]Вижу два оплаченных заказа", "Вижу два оплаченных заказа", null],
      ["Total: 42. Working on the ledger.", "Total: 42.", [2]],
      ["Выберите другой день.", "Выберите другой день.", []],
      ["Заявка принята — сейчас проверю её статус", "Заявка принята", [1]],
      ["Вижу два оплаченных заказа, уже собираю корзину", "Вижу два оплаченных заказа", [1]],
      ["Проверю статус — заявка принята.", "заявка принята.", [0]],
      ["Обновлю данные; адрес сохранён.", "адрес сохранён.", [0]],
      ["Проверяю оплату: заявка принята", "заявка принята", [0]],
      ["Документы готовы… сейчас загружу их.", "Документы готовы", [1]],
      [
        "Письмо отправлено, подтверждение получено — проверю статус.",
        "Письмо отправлено, подтверждение получено",
        [2],
      ],
      ["Подано 2 заявки по 30,50 €, проверю их статус.", "Подано 2 заявки по 30,50 €", [1]],
      ["Счёт оплачен (сейчас проверю доставку)", "Счёт оплачен", [1]],
      [
        "Заявка принята — сейчас проверю её статус. Оплата получена.",
        "Заявка принята\nОплата получена.",
        [1],
      ],
      ["Заявка принята, статус проверю позже.", "Заявка принята", [1]],
      ["Заказ уже собираю – оплата получена.", "оплата получена.", [0]],
      ["Оплата получена - проверю доставку.", "Оплата получена", [1]],
      ["Вижу два оплаченных заказа и уже собираю корзину", "Вижу два оплаченных заказа", [1]],
      ["Уже собираю корзину и вижу два оплаченных заказа", "вижу два оплаченных заказа", [0]],
      ["Молоко и хлеб куплены, проверю доставку.", "Молоко и хлеб куплены", [2]],
    ] as const;
    await Promise.all(
      cases.map(async ([body, fact, omit, confirmed]) => {
        const a = await dispatch();
        if (omit) expect(await dispatchContent(a.rt, body)).toBe(fact);
        const prompts: string[] = [];
        a.rt.dispatchChecker = (rt, text) =>
          dispatchContent(rt, text, async (_, prompt) => {
            prompts.push(prompt);
            return { text: JSON.stringify({ omit, confirmed }), model: "fixture", ms: 0 };
          });
        await a.result(a.t, "STATUS: failed\nMissing ledger.");
        await a.deskTurn("desk", withDetails ? `${body}\n\nDETAILS:\nReference 37` : body);
        expect(prompts).toHaveLength(omit ? 1 : 0);
        expect(prompts.join("")).not.toContain("Reference 37");
        const fresh = new Store(a.rt.store.root);
        await fresh.loadAll();
        const parts = fresh.view("s").filter((e) => e.kind === "task" || e.kind === "agent");
        expect(parts.filter((e) => e.kind === "agent").map((e) => e.text)).toEqual(
          fact ? [fact] : [],
        );
        expect(parts.some((e) => e.details?.includes("Reference 37"))).toBe(withDetails);
        const next = new Runtime(a.rt.bb, fresh, new Roles(), a.rt.settings);
        const last = chatList(next, { slug: "s", limit: 10 }).entries.at(-1)!;
        expect(last.parts ? visibleParts(last.parts).at(-1) : last).toMatchObject({
          kind: "task",
          event: "failed",
        });
        next.dispose();
        if (fact) expect(parts[1]?.answer?.root).toBe(a.turn);
        expect(a.pushes).toHaveLength(1);
        a.rt.dispose();
      }),
    );
  }
});

test("malformed checks never republish a stale promise as a quote or hide an independent confirmed result", async () => {
  for (const response of ["not JSON", '{"omit":[-1]}', '{"omit":["invented"]}', '{"omit":[2]}']) {
    const a = await dispatch();
    a.rt.dispatchChecker = (rt, text) =>
      dispatchContent(rt, text, async () => ({ text: response, model: "fixture", ms: 0 }));
    await a.rt.dispatched("s", a.t.ref, "Paid order confirmed.");
    await a.result(a.t, "STATUS: failed\nMissing ledger.");
    await a.deskTurn("desk", "> Paid order confirmed. | I will check delivery.");
    const visible = answersShown(a.rt);
    expect(visible.map((e) => e.kind)).toEqual(["agent", "task"]);
    expect(visible[0]?.text).toBe("Paid order confirmed.");
    expect(visible[0]?.details).toBeUndefined();
    expect(visible.at(-1)).toMatchObject({ kind: "task", event: "failed" });
    expect(a.pushes).toHaveLength(1);
    a.rt.dispose();
  }
});

test("without a checker, keep each fact once and put details on the existing stop", async () => {
  for (const mode of ["throw", "invalid", "error", "missing", "local"]) {
    for (const prepublished of [true, false]) {
      const a = await dispatch();
      if (prepublished) await a.rt.dispatched("s", a.t.ref, "Заявка принята");
      if (mode === "missing") a.rt.dispatchChecker = async () => null;
      else if (mode !== "local")
        a.rt.dispatchChecker = (rt, text) =>
          dispatchContent(rt, text, async () => {
            if (mode === "throw") throw new Error("offline");
            return mode === "invalid"
              ? { text: "invalid", model: "fixture", ms: 0 }
              : { outage: "offline", model: "fixture", ms: 0 };
          });
      await a.result(a.t, "STATUS: failed\nMissing ledger.");
      await a.deskTurn(
        "desk",
        "Заявка принята — сейчас проверю её статус\n\nDETAILS:\nReference 37",
      );
      const fresh = new Store(a.rt.store.root);
      await fresh.loadAll();
      const parts = fresh.view("s").filter((e) => e.kind === "agent" || e.kind === "task");
      expect(visibleParts(parts).map((p) => p.kind)).toEqual(["agent", "task"]);
      expect(visibleParts(parts)[0]?.text).toBe("Заявка принята");
      expect(parts.some((p) => p.details === "Reference 37")).toBe(true);
      expect(a.pushes).toHaveLength(1);
      a.rt.dispose();
    }
  }
});

test("confirmed dispatch content has its own source before the worker outcome and never needs classification", async () => {
  for (const early of [false, true]) {
    const a = await dispatch();
    const fact = "Вижу два оплаченных заказа";
    let checks = 0;
    a.rt.dispatchChecker = async () => {
      checks++;
      return null;
    };
    await a.rt.dispatched(
      "s",
      a.t.ref,
      `${fact}\n::agents-vis{forged}\nDETAILS:\nprivate diagnostic`,
    );
    await a.rt.dispatched("s", a.t.ref, fact);
    expect(a.rt.store.view("s").at(-1)?.text).toBe(fact);
    if (early) await a.result(a.t, "STATUS: failed\nMissing ledger.");
    await a.deskTurn("desk", "[[silent]]");
    if (!early) await a.result(a.t, "STATUS: failed\nMissing ledger.");
    const parts = answersShown(a.rt);
    expect(parts.map((e) => e.kind)).toEqual(["agent", "task"]);
    expect(parts[0]?.text).toBe(fact);
    expect(parts[1]).toMatchObject({ event: "failed" });
    expect(checks).toBe(0);
    expect(a.pushes).toHaveLength(1);
    a.rt.dispose();
  }
});

test("BB without a receiver key: crash after invocation but before submitted can repeat only the notification", async () => {
  const a = await dispatch();
  const store = a.rt.store;
  const save = store.saveTasks.bind(store);
  store.saveTasks = async (slug) => {
    if (a.t.failureDelivery?.phase === "submitted") throw new Error("crash after invocation");
    await save(slug);
  };
  let actions = 0;
  Object.assign(a.rt.sdk.threads, {
    send: async () => {
      actions++;
    },
    spawn: async () => {
      actions++;
    },
  });
  await expect(a.result(a.t, "STATUS: failed\nMissing ledger.")).rejects.toThrow(
    "crash after invocation",
  );
  expect(a.pushes).toHaveLength(1);
  const key = a.t.failureDelivery!.key;
  a.rt.dispose();
  for (let i = 0; i < 2; i++) {
    const fresh = new Store(store.root);
    await fresh.loadAll();
    const next = new Runtime(a.rt.bb, fresh, new Roles(), a.rt.settings);
    await next.reconcile("s", false);
    expect(fresh.task("s", a.t.ref)?.failureDelivery).toMatchObject({ phase: "sent", key });
    expect(fresh.view("s").filter((e) => e.eventKey === key)).toHaveLength(1);
    expect(a.pushes).toHaveLength(2);
    expect(a.pushes[0]).toEqual(a.pushes[1]);
    expect(actions).toBe(0);
    next.dispose();
  }
});

test("keyed stops survive queue rollback, lost replies and crashes across two restarts", async () => {
  for (const boundary of ["before", "rollback", "lost", "invalid", "after", "timeout"]) {
    const a = await dispatch();
    const store = a.rt.store;
    const { Database } = await import("bun:sqlite");
    const open = () => new Database(`${store.root}/receiver.sqlite`);
    let db = open();
    db.run(
      "CREATE TABLE queue(sender TEXT, k TEXT, payload TEXT, done INTEGER DEFAULT 0, UNIQUE(sender,k))",
    );
    const accept = (sender: string, input: Push & { idempotencyKey: string }, rollback = false) =>
      db.transaction(() => {
        db.run("INSERT OR IGNORE INTO queue(sender,k,payload) VALUES(?,?,?)", [
          sender,
          input.idempotencyKey,
          JSON.stringify(input),
        ]);
        if (rollback) throw new Error("rollback");
        const row = db
          .query("SELECT rowid AS id FROM queue WHERE sender=? AND k=?")
          .get(sender, input.idempotencyKey) as { id: number };
        return { ok: true, receiptId: String(row.id), idempotencyKey: input.idempotencyKey };
      })();
    let first = true;
    let actions = 0;
    let channels = 0;
    const drain = () => {
      channels += db.run("UPDATE queue SET done=1 WHERE done=0").changes;
    };
    const calls: (Push & { idempotencyKey: string })[] = [];
    const call = a.rt.sdk.plugins.callRpc.bind(a.rt.sdk.plugins);
    Object.assign(a.rt.sdk.plugins, {
      callRpc: async (args: Parameters<typeof call>[0]) => {
        if (args.method === "notifications.capabilities") return { idempotencyKey: true };
        if (args.method !== "notifications.send") return call(args);
        const input = args.input as Push & { idempotencyKey: string };
        calls.push(input);
        const disk = new Store(store.root);
        await disk.loadAll();
        expect(disk.task("s", a.t.ref)?.failureDelivery?.payload).toEqual(input);
        if (first && boundary === "before") throw new Error("before");
        const receipt = accept("agents", input, first && boundary === "rollback");
        drain();
        if (first && boundary === "lost") throw new Error("lost");
        if (first && boundary === "timeout") throw new DOMException("timeout", "TimeoutError");
        if (first && boundary === "invalid") return { ...receipt, idempotencyKey: "wrong" };
        return receipt;
      },
    });
    Object.assign(a.rt.sdk.threads, {
      send: async () => {
        actions++;
      },
      spawn: async () => {
        actions++;
      },
    });
    const save = store.saveTasks.bind(store);
    store.saveTasks = async (slug) => {
      if (boundary === "after" && a.t.failureDelivery?.phase === "sent") throw new Error("crash");
      await save(slug);
    };
    const result = a.result(a.t, "STATUS: failed\nMissing ledger.");
    if (boundary === "after") await expect(result).rejects.toThrow("crash");
    else await result;
    first = false;
    a.rt.dispose();
    for (let i = 0; i < 2; i++) {
      db.close();
      db = open();
      const fresh = new Store(store.root);
      await fresh.loadAll();
      const next = new Runtime(a.rt.bb, fresh, new Roles(), a.rt.settings);
      fresh.require("s").agent.name = "Renamed";
      await next.reconcile("s", false);
      expect(fresh.task("s", a.t.ref)?.failureDelivery).toMatchObject({
        phase: "sent",
        receiptId: "1",
      });
      expect(fresh.view("s").filter((e) => e.kind === "task" && e.event === "failed")).toHaveLength(
        1,
      );
      expect(calls).toEqual([calls[0]!, calls[0]!]);
      expect(channels).toBe(1);
      expect(actions).toBe(0);
      next.dispose();
    }
    const input = calls[0]!;
    const concurrent = await Promise.all(
      ["a", "b"].map(async (body) => accept("agents", { ...input, body })),
    );
    expect(concurrent.map((r) => r.receiptId)).toEqual(["1", "1"]);
    expect(db.query("SELECT payload FROM queue").get()).toEqual({ payload: JSON.stringify(input) });
    expect(accept("another", input).receiptId).toBe("2");
    drain();
    expect(channels).toBe(2);
    db.close();
  }
});

test("legacy stops never replay on upgrade, the next stop uses a distinct key", async () => {
  for (const outcome of ["lost", "received", "crash"]) {
    const a = await dispatch();
    let upgraded = false;
    const call = a.rt.sdk.plugins.callRpc.bind(a.rt.sdk.plugins);
    Object.assign(a.rt.sdk.plugins, {
      callRpc: async (args: Parameters<typeof call>[0]) => {
        if (args.method === "notifications.capabilities") {
          if (upgraded) return { idempotencyKey: true };
          if (outcome === "received") return { idempotencyKey: false };
          if (outcome === "lost")
            throw new Error(
              'HTTP 404: plugin "push-notifications" has no rpc method "notifications.capabilities"',
            );
        }
        const response = await call(args);
        if (args.method === "notifications.send") {
          if (upgraded)
            return {
              ok: true,
              receiptId: "new",
              idempotencyKey: (args.input as { idempotencyKey: string }).idempotencyKey,
            };
          if (outcome === "lost") throw new Error("lost");
        }
        return response;
      },
    });
    if (outcome === "crash") {
      const save = a.rt.store.saveTasks.bind(a.rt.store);
      a.rt.store.saveTasks = async (slug) => {
        if (a.t.failureDelivery?.phase === "submitted") throw new Error("crash");
        await save(slug);
      };
      await expect(a.result(a.t, "STATUS: failed\nFirst failure.")).rejects.toThrow("crash");
      a.rt.dispose();
      upgraded = true;
      for (let restart = 0; restart < 2; restart++) {
        const fresh = new Store(a.rt.store.root);
        await fresh.loadAll();
        const next = new Runtime(a.rt.bb, fresh, new Roles(), a.rt.settings);
        await next.reconcile("s", false);
        expect(a.pushes).toHaveLength(1);
        expect(fresh.task("s", a.t.ref)?.failureDelivery?.phase).toBe("skipped");
        next.dispose();
      }
      continue;
    }
    await a.result(a.t, "STATUS: failed\nFirst failure.");
    const old = a.t.failureDelivery!.key;
    expect(a.pushes[0]).not.toHaveProperty("idempotencyKey");
    upgraded = true;
    await a.rt.reconcile("s", false);
    expect(a.pushes).toHaveLength(1);
    a.t.revision++;
    await a.result(a.t, "STATUS: failed\nSecond failure.");
    expect(a.pushes).toHaveLength(2);
    expect(a.t.failureDelivery!.key).not.toBe(old);
    expect(a.pushes[1]).toHaveProperty("idempotencyKey", a.t.failureDelivery!.key);
    a.rt.dispose();
  }
});

test("concurrent recovery never downgrades a keyed stop or drops it on the next revision", async () => {
  const a = await dispatch();
  const receipts = new Map<string, string>();
  let supported = true;
  let lose = true;
  const call = a.rt.sdk.plugins.callRpc.bind(a.rt.sdk.plugins);
  const keys: string[] = [];
  Object.assign(a.rt.sdk.plugins, {
    callRpc: async (args: Parameters<typeof call>[0]) => {
      if (args.method === "notifications.capabilities") return { idempotencyKey: supported };
      if (args.method !== "notifications.send") return call(args);
      const { idempotencyKey } = args.input as { idempotencyKey: string };
      keys.push(idempotencyKey);
      await Bun.sleep(1);
      if (!receipts.has(idempotencyKey)) receipts.set(idempotencyKey, String(receipts.size + 1));
      if (lose) throw new Error("lost reply");
      return { ok: true, idempotencyKey, receiptId: receipts.get(idempotencyKey) };
    },
  });
  await a.result(a.t, "STATUS: failed\nFirst failure.");
  const first = a.t.failureDelivery!.key;
  supported = false;
  await a.rt.reconcile("s", false);
  expect(keys).toEqual([first]);
  supported = true;
  lose = false;
  a.t.revision++;
  await a.result(a.t, "STATUS: failed\nSecond failure.");
  const second = a.t.failureDelivery!.key;
  expect(first).not.toBe(second);
  a.rt.dispose();
  const recover = async () => {
    const store = new Store(a.rt.store.root);
    await store.loadAll();
    return new Runtime(a.rt.bb, store, new Roles(), a.rt.settings);
  };
  const clients = await Promise.all([recover(), recover()]);
  await Promise.all(clients.map((rt) => rt.reconcile("s", false)));
  for (const rt of clients) {
    expect(rt.store.require("s").tasks.priorStops).toEqual([]);
    rt.dispose();
  }
  expect(keys).toEqual([first, second, first, first]);
  expect(receipts.size).toBe(2);
});

test("uncertain capability probes keep stops pending and recover without a restart", async () => {
  for (const restarts of [0, 2]) {
    const a = await dispatch();
    let rt = a.rt;
    let available = false;
    let probes = 0;
    let actions = 0;
    const sends: string[] = [];
    const call = rt.sdk.plugins.callRpc.bind(rt.sdk.plugins);
    Object.assign(rt.sdk.threads, {
      send: async () => {
        actions++;
      },
      spawn: async () => {
        actions++;
      },
    });
    Object.assign(rt.sdk.plugins, {
      callRpc: async (args: Parameters<typeof call>[0]) => {
        if (args.method === "notifications.capabilities") {
          probes++;
          if (available) return { idempotencyKey: true };
          if (probes === 2) return { ok: true };
          if (probes === 3)
            throw Object.assign(new Error("offline"), { code: "plugin_not_running" });
          throw new DOMException("timeout", "TimeoutError");
        }
        if (args.method !== "notifications.send") return call(args);
        const { idempotencyKey } = args.input as { idempotencyKey: string };
        sends.push(idempotencyKey);
        return { ok: true, idempotencyKey, receiptId: "one" };
      },
    });
    if (!restarts) rt.stopRetryMs = 20;
    await a.result(a.t, "STATUS: failed\nMissing ledger.");
    const key = a.t.failureDelivery!.key;
    for (let i = 0; i < restarts; i++) {
      rt.dispose();
      const fresh = new Store(rt.store.root);
      await fresh.loadAll();
      rt = new Runtime(rt.bb, fresh, new Roles(), rt.settings);
      if (i === restarts - 1) rt.stopRetryMs = 20;
      await rt.reconcile("s", false);
    }
    expect(rt.store.task("s", a.t.ref)?.failureDelivery).toEqual(
      expect.objectContaining({ phase: "pending", key }),
    );
    expect(sends).toEqual([]);
    expect(rt.timers.count("stopRetry")).toBe(1);
    available = true;
    for (let i = 0; i < 100 && !sends.length; i++) await Bun.sleep(5);
    await rt.store.run("s", async () => {});
    expect(sends).toEqual([key]);
    expect(rt.store.task("s", a.t.ref)?.failureDelivery).toMatchObject({
      phase: "sent",
      receiptId: "one",
    });
    expect(rt.store.view("s").filter((e) => e.eventKey === key)).toHaveLength(1);
    expect(rt.timers.count("stopRetry")).toBe(0);
    expect(actions).toBe(0);
    rt.dispose();
  }
});

test("START and TELL keep an already published progress row before the final stop across reloads", async () => {
  for (const start of [true, false])
    for (const silent of [true, false])
      for (const early of [false, true])
        for (const live of [false, true]) {
          const a = await dispatch();
          if (start)
            Object.assign(a.t, {
              revision: 1,
              turn: a.turn,
              tellTurn: undefined,
              answer: { root: a.turn, revision: 1 },
            });
          let checks = 0,
            actions = 0;
          a.rt.dispatchChecker = async () => {
            checks++;
            if (!live) throw Error("offline");
            return "unexpected";
          };
          Object.assign(a.rt.sdk.threads, {
            send: async () => {
              actions++;
            },
            spawn: async () => {
              actions++;
            },
          });
          await a.rt.dispatched("s", a.t.ref, "Получены два файла.");
          const fail = () => a.result(a.t, "STATUS: failed\nMissing ledger.");
          if (early) await fail();
          await a.deskTurn("desk", silent ? "[[silent]]" : "Собираю корзину.");
          const history = structuredClone(a.rt.store.require("s").chat);
          if (!early) await fail();
          a.rt.dispose();
          for (let i = 0; i < 2; i++) {
            const store = new Store(a.rt.store.root);
            await store.loadAll();
            const next = new Runtime(a.rt.bb, store, new Roles(), a.rt.settings);
            await next.reconcile("s", false);
            expect(store.require("s").chat.slice(0, history.length)).toEqual(history);
            const entries = chatList(next, { slug: "s", limit: 10 }).entries;
            const visible = entries
              .flatMap((e) => (e.parts ? visibleParts(e.parts) : [e]))
              .filter((e) => e.kind !== "user");
            expect(visible.map((e) => (e.kind === "task" ? e.event : e.text))).toEqual([
              "Получены два файла.",
              ...(!early && !silent ? ["Ledger totals · in progress"] : []),
              "failed",
            ]);
            if (!early && !silent) {
              const last = chatList(next, { slug: "s", limit: 1 }).entries.at(-1)!;
              expect(last).toMatchObject({ kind: "task", event: "failed" });
              const previous = chatList(next, { slug: "s", before: last.id, limit: 1 }).entries.at(
                -1,
              );
              expect(previous?.text).toBe("Ledger totals · in progress");
            }
            expect(a.pushes).toHaveLength(1);
            expect(checks + actions).toBe(0);
            next.dispose();
          }
        }
});

test("AGT-526: a quiet wait for a model never hides a later expired sign-in", async () => {
  const { rt, pushes, task } = await setup();
  const t = task();
  const wait = (cause: "limit" | "auth") => {
    t.recovery = { ...t.recovery, cause } as Task["recovery"];
    return (
      rt as unknown as { availabilityNotice: (s: string, t: Task) => Promise<void> }
    ).availabilityNotice("s", t);
  };
  await wait("limit");
  await wait("limit");
  expect(pushes).toEqual([]);
  await wait("auth");
  await wait("auth");
  await wait("limit");
  expect(pushes).toHaveLength(1);
  expect(pushes[0]?.body).toContain("Sign-in expired");
  rt.dispose();
});

test("AGT-526: a routine paused by its own question pushes the pause after the question", async () => {
  for (const dismissed of [false, true]) {
    const { rt, pushes, task, result } = await setup();
    const file = rt.store.require("s").routines;
    const paused = { id: "rt_1", rev: 1, title: "Check", failures: 2, paused: null };
    const run = { id: "rr_1", routine: "rt_1", status: "running", cause: "schedule" };
    file.routines.push(paused as unknown as Routine);
    file.runs.push(run as unknown as RoutineRun);
    // The dismissed one still owes the outcomes of its events.
    const owes = dismissed ? { probe: true, owesOutcomes: true } : {};
    const t = task({
      title: "Check",
      wake: false,
      routine: { id: "rt_1", run: "rr_1", rev: 1, title: "Check", report: "always", ...owes },
    } as unknown as Partial<Task>);
    await result(t, "STATUS: question\nWhich version?");
    expect(pushes.map((p) => p.body)).toEqual(["Which version?"]);
    if (dismissed && t.needsYou) t.needsYou.dismissedAt = new Date().toISOString();
    const later = Date.now() + (dismissed ? 0 : ROUTINE_QUESTION_MS + 60_000);
    await rt.store.run("s", () => settleRun(rt, "s", t, later));
    expect([run.status, paused.paused as string | null]).toEqual(["failed", "failures"]);
    expect(pushes.map((p) => p.body)).toEqual(["Which version?", "Routine paused: “Check”"]);
    rt.dispose();
  }
});
