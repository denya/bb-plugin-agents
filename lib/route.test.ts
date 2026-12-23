// Routing decisions and the routed message text.

import { expect, test } from "bun:test";
import {
  bindRoute,
  type DecideInput,
  decide,
  forgetRoute,
  keyProblem,
  occurs,
  recordRoute,
  routedFooter,
  routedHeader,
  routedText,
  whyNotSendable,
} from "./route.ts";
import { emptyRoutesFile } from "./store.ts";
import type { PendingRoute } from "./types.ts";

const TITLES = [
  { id: "thr_trip", title: "Поездка · Иванов" },
  { id: "thr_prod", title: "Иванов — продление" },
  { id: "thr_bar", title: "Продажа бара" },
  { id: "thr_k14", title: "Кейс 14 — резиденция" },
];

const base = (over: Partial<DecideInput>): DecideInput => ({
  turn: { entryId: "c_000010", sender: "user", text: "", replyThreadId: null },
  threadId: "thr_bar",
  whyNot: null,
  key: undefined,
  confirmed: false,
  pending: null,
  routes: [],
  titles: TITLES,
  ...over,
});
const turn = (text: string, extra: Partial<NonNullable<DecideInput["turn"]>> = {}) => ({
  entryId: "c_000010",
  sender: "user" as const,
  text,
  replyThreadId: null,
  ...extra,
});

test("the match test: word start, case-folded", () => {
  expect(occurs("Пришли документы по Иванову", "иванов")).toBe(true);
  expect(occurs("Продажа бара", "бар")).toBe(true);
  expect(occurs("новости по бару", "бар")).toBe(true);
  expect(occurs("купил амбар", "бар")).toBe(false);
  expect(occurs("ПЁТР", "петр")).toBe(true);
});

test("one title sends without a question and teaches nothing", () => {
  const d = decide(
    base({ key: "бар", turn: turn("Пришли новые документы по бару: договор и выписка") }),
  );
  expect(d).toMatchObject({ send: true, rule: "title", key: "бар", teach: false });
});

test("two titles hold the name, so the agent asks", () => {
  const d = decide(
    base({ threadId: "thr_trip", key: "иванов", turn: turn("Пришли новые документы по Иванову") }),
  );
  expect(d).toEqual({ ask: true, candidates: ["thr_trip", "thr_prod"] });
});

test("keys, confirmations and replies", () => {
  const text = "Пришли новые документы по Иванову";
  // A key that is not in the user's message, and generic keys.
  expect(decide(base({ key: "сидоров", turn: turn(text) }))).toHaveProperty("refused");
  expect(keyProblem("док", "док по бару")).toMatch(/generic/);
  expect(keyProblem("документы", "документы по бару")).toMatch(/generic/);
  const pending: PendingRoute = {
    candidates: ["thr_trip", "thr_prod"],
    key: "иванов",
    attachments: [],
    userText: text,
    askedEntryId: "c_000010",
    wake: false,
    seen: 0,
  };
  // Same turn as the question: refused.
  expect(
    decide(base({ threadId: "thr_trip", confirmed: true, pending, turn: turn("первый") })),
  ).toHaveProperty("refused");
  // From another agent's message (bb agents say): refused.
  expect(
    decide(
      base({
        threadId: "thr_trip",
        confirmed: true,
        pending,
        turn: turn("первый", { entryId: "c_000012", sender: "agent" }),
      }),
    ),
  ).toHaveProperty("refused");
  // Not among the candidates: refused.
  expect(
    decide(
      base({
        threadId: "thr_bar",
        confirmed: true,
        pending,
        turn: turn("третий", { entryId: "c_000012" }),
      }),
    ),
  ).toHaveProperty("refused");
  for (const answer of ["Сколько стоит билет?", "второй", "не в первый"]) {
    expect(
      decide(
        base({
          threadId: "thr_trip",
          confirmed: true,
          pending,
          turn: turn(answer, { entryId: "c_000012" }),
        }),
      ),
    ).toHaveProperty("refused");
  }
  // "первый" sends the stored message with the stored key, and teaches.
  expect(
    decide(
      base({
        threadId: "thr_trip",
        confirmed: true,
        pending,
        turn: turn("первый", { entryId: "c_000012" }),
      }),
    ),
  ).toEqual({
    send: true,
    rule: "confirmed",
    key: "иванов",
    teach: true,
    fromPending: true,
  });

  // A Reply routes without a key and saves none.
  const reply = decide(
    base({
      key: undefined,
      turn: turn("уточни сумму", { replyThreadId: "thr_bar" }),
    }),
  );
  expect(reply).toMatchObject({ send: true, rule: "reply", key: null, teach: false });
  const routes = emptyRoutesFile();
  recordRoute(routes, { threadId: "thr_bar", title: "Продажа бара", key: null, teach: false });
  expect(routes.routes[0]?.keys).toEqual([]);
  // Later "какая сумма была" has no key in the routes: Known route cannot fire.
  expect(
    decide(base({ key: "сумм", turn: turn("какая сумму была"), routes: routes.routes })),
  ).toHaveProperty("ask");
  // One-title sends add no key either.
  recordRoute(routes, { threadId: "thr_bar", title: "Продажа бара", key: "бар", teach: false });
  expect(routes.routes[0]?.keys).toEqual([]);
  expect(routes.routes[0]?.count).toBe(2);

  // A confirmed route for "иванов", then a second thread with the name: ask.
  const taught = emptyRoutesFile();
  recordRoute(taught, {
    threadId: "thr_trip",
    title: "Поездка · Иванов",
    key: "Иванов",
    teach: true,
  });
  const alone = [
    TITLES[0] as { id: string; title: string },
    TITLES[2] as { id: string; title: string },
  ];
  expect(
    decide(
      base({
        threadId: "thr_trip",
        key: "иванов",
        routes: taught.routes,
        titles: alone,
        turn: turn("По Иванову ещё договор"),
      }),
    ),
  ).toMatchObject({ send: true, rule: "known" });
  expect(
    decide(
      base({
        threadId: "thr_trip",
        key: "иванов",
        routes: taught.routes,
        turn: turn("По Иванову ещё договор"),
      }),
    ),
  ).toHaveProperty("ask");
});

test("a route the user chose sends the next message; forgetting it asks again", () => {
  const routes = emptyRoutesFile();
  recordRoute(routes, {
    threadId: "thr_k14",
    title: "Кейс 14 — резиденция",
    key: "сидоров",
    teach: true,
  });
  const input = base({
    threadId: "thr_k14",
    key: "сидоров",
    routes: routes.routes,
    turn: turn("по Сидорову ещё пришёл договор"),
  });
  expect(decide(input)).toMatchObject({ send: true, rule: "known", key: "сидоров" });
  expect(forgetRoute(routes, "thr_k14")).toBe(true);
  expect(decide({ ...input, routes: routes.routes })).toHaveProperty("ask");
});

test("never sendable, under every rule", () => {
  const internal = new Set(["thr_fd", "thr_worker", "thr_ver"]);
  const cases = [
    { id: "thr_h", title: "x", visibility: "hidden" },
    { id: "thr_fd", title: "Agent · Budget", visibility: "hidden", originPluginId: "agents" },
    { id: "thr_worker", title: "Work", visibility: "visible", originPluginId: "agents" },
    { id: "thr_ver", title: "Verifier", visibility: "visible", originPluginId: "agents" },
    { id: "thr_a", title: "Продажа бара", visibility: "visible", archivedAt: 1 },
    { id: "thr_del", title: "Продажа бара", visibility: "visible", deletedAt: 1 },
  ];
  for (const c of cases) {
    const whyNot = whyNotSendable(c, internal);
    expect(whyNot).not.toBeNull();
    for (const over of [
      { key: "бар", turn: turn("по бару") },
      { turn: turn("уточни", { replyThreadId: c.id }) },
      { confirmed: true },
    ])
      expect(decide(base({ threadId: c.id, whyNot, ...over }))).toHaveProperty("refused");
  }
  for (const ok of [
    { id: "thr_bar", title: "Продажа бара", visibility: "visible", status: "active" },
    {
      id: "thr_hist",
      title: "Imported case",
      visibility: "visible",
      originPluginId: "session-history",
      status: "idle",
    },
    {
      id: "thr_case",
      title: "Case root",
      visibility: "visible",
      originPluginId: "agents",
      status: "idle",
    },
    {
      id: "thr_err",
      title: "Продажа бара",
      visibility: "visible",
      originPluginId: "session-history",
      status: "error",
    },
  ]) {
    expect(whyNotSendable(ok, internal)).toBeNull();
  }
});

test("which fields a call needs; a wake cannot route", () => {
  expect(decide(base({ key: undefined, turn: turn("по бару") }))).toEqual({
    refused: expect.stringContaining("key is missing"),
  });
  // A Reply needs neither key nor any text from the dispatcher.
  expect(
    decide(base({ key: undefined, turn: turn("уточни", { replyThreadId: "thr_bar" }) })),
  ).toMatchObject({
    send: true,
    rule: "reply",
  });
  expect(decide(base({ key: "бар", turn: null }))).toEqual({
    refused: expect.stringContaining("wake"),
  });
});

// ----- 73: turn binding on recorded rows ----------------------------------------

const footer = routedFooter("Sandbox");
const text = routedText(
  routedHeader("Sandbox", "title", "бар"),
  "Пришли новые документы по бару",
  footer,
);
const head = text.slice(0, 200);
const req = (seq: number, t: string, origin: string | null, requestId = `creq_${seq}`) => ({
  seq,
  type: "client/turn/requested",
  scope: { kind: "thread" },
  data: { originPluginId: origin, requestId, input: [{ type: "text", text: t }] },
});
const started = (seq: number, turnId: string) => ({
  seq,
  type: "turn/started",
  scope: { kind: "turn", turnId },
  data: {},
});

test("the routed turn is the one its own request started", () => {
  const rows = [
    req(10, "Пользователь печатает сам", null),
    started(11, "t_user"),
    {
      seq: 20,
      type: "turn/completed",
      scope: { kind: "turn", turnId: "t_user" },
      data: { status: "completed" },
    },
    req(21, `[bb message from thread:thr_fd]\n\n${text}`, "agents"),
    started(22, "t_routed"),
  ];
  expect(bindRoute(rows, { head, footer })).toMatchObject({
    state: "bound",
    turnId: "t_routed",
    requestSeq: 21,
  });
  // No sender prefix at all.
  expect(bindRoute([req(5, text, "agents"), started(6, "t1")], { head, footer })).toMatchObject({
    state: "bound",
    turnId: "t1",
  });
  // A request without the plugin's origin that quotes the footer is not taken.
  expect(bindRoute([req(5, text, null), started(6, "t1")], { head, footer })).toEqual({
    state: "none",
  });
  // AGT-629: unless the message went with no sender thread and has left BB's queue: the user
  // may have joined it there behind a message of their own, and BB records the group without
  // an origin, each message a text item of its own.
  const pair = req(5, "Mine", null);
  const items = [...pair.data.input, { type: "text", text: "\n\n" }, { type: "text", text }];
  const joined = [{ ...pair, data: { ...pair.data, input: items } }, started(6, "t1")];
  expect(bindRoute(joined, { head, footer, joined: true })).toMatchObject({
    state: "bound",
    turnId: "t1",
  });
  expect(bindRoute(joined, { head, footer })).toEqual({ state: "none" });
  // The user's own words that quote the message are not it: the joined one after them is.
  const quoted = [req(3, `Why does this wait?\n\n${text}`, null), started(4, "t0"), ...joined];
  expect(bindRoute(quoted.slice(0, 2), { head, footer, joined: true })).toEqual({ state: "none" });
  expect(bindRoute(quoted, { head, footer, joined: true })).toMatchObject({ turnId: "t1" });
  // Its own request is preferred, and another thread's or plugin's copy never counts.
  const own = [...joined, req(7, text, "agents"), started(8, "t2")];
  expect(bindRoute(own, { head, footer, joined: true })).toMatchObject({ turnId: "t2" });
  const told = req(5, text, null);
  const sent = { ...told, data: { ...told.data, senderThreadId: "thr_x" } };
  for (const row of [sent, req(5, text, "another")])
    expect(bindRoute([row, started(6, "t1")], { head, footer, joined: true })).toEqual({
      state: "none",
    });
  // Rejected.
  expect(
    bindRoute(
      [
        req(5, text, "agents", "creq_x"),
        {
          seq: 6,
          type: "client/turn/rejected",
          scope: { kind: "thread" },
          data: { requestId: "creq_x", reason: "thread is archived" },
        },
      ],
      { head, footer },
    ),
  ).toEqual({ state: "rejected", requestSeq: 5, reason: "thread is archived" });
  // 63a: the user's own request lands between ours and the next start: wait.
  expect(
    bindRoute([req(5, text, "agents"), req(6, "сам", null), started(7, "t_x")], { head, footer }),
  ).toMatchObject({
    state: "requested",
  });
});

test("the routed text carries the user's words and the footer", () => {
  expect(text).toContain("Their message, word for word:\n\nПришли новые документы по бару");
  expect(text.endsWith(footer)).toBe(true);
  expect(routedFooter("Budget")).toContain("Do not answer through");
});

test("a turn BB dispatched for the user's queued message and ours together is ours", () => {
  const both = req(
    30,
    `Пользователь: ещё одно\n\n[bb message from thread:thr_fd]\n\n${text}`,
    "agents",
  );
  expect(bindRoute([both, started(31, "t_shared")], { head, footer })).toMatchObject({
    state: "bound",
    turnId: "t_shared",
  });
});

test("a steer before the start does not stall binding; a late rejection still counts", () => {
  const steer = {
    seq: 41,
    type: "client/turn/requested",
    scope: { kind: "thread" },
    data: { originPluginId: null, requestId: "creq_s", target: { kind: "steer" }, input: [] },
  };
  expect(
    bindRoute([req(40, text, "agents"), steer, started(42, "t_ours")], { head, footer }),
  ).toMatchObject({
    state: "bound",
    turnId: "t_ours",
  });
  const rejected = {
    seq: 52,
    type: "client/turn/rejected",
    scope: { kind: "thread" },
    data: { requestId: "creq_r", reason: "busy" },
  };
  expect(
    bindRoute([req(50, text, "agents", "creq_r"), req(51, "сам", null), rejected], {
      head,
      footer,
    }),
  ).toEqual({
    state: "rejected",
    requestSeq: 50,
    reason: "busy",
  });
});
