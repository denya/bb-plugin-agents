import { expect, test } from "bun:test";
import {
  chatLang,
  groupStacks,
  messagesLabel,
  namesLabel,
  spanLabel,
  stackOpen,
} from "./peerStack.ts";

const m = (id: string) => ({ kind: "member" as const, id, row: id });
const o = (row: string) => ({ kind: "other" as const, row });

test("runs of 1 stay rows; 2 and more stack; other rows break a run", () => {
  expect(groupStacks([o("you"), m("a"), o("reply")])).toEqual([
    { kind: "row", row: "you" },
    { kind: "row", row: "a" },
    { kind: "row", row: "reply" },
  ]);
  expect(groupStacks([o("you"), m("a"), m("b"), m("c"), m("d"), o("reply")])).toEqual([
    { kind: "row", row: "you" },
    { kind: "stack", ids: ["a", "b", "c", "d"], rows: ["a", "b", "c", "d"] },
    { kind: "row", row: "reply" },
  ]);
  // A day divider or a visible notice between two members breaks the run.
  expect(groupStacks([m("a"), o("day"), m("b")]).map((p) => p.kind)).toEqual(["row", "row", "row"]);
  // Two stacks around a user message.
  expect(groupStacks([m("a"), m("b"), o("you"), m("c"), m("d")]).map((p) => p.kind)).toEqual([
    "stack",
    "row",
    "stack",
  ]);
});

test("entries that render nothing are not items, so the run goes on; an opened member keeps its rows together", () => {
  // The render loop gives no item for a settled notice: a, (nothing), b is one run.
  expect(groupStacks([m("a"), m("b")])).toEqual([
    { kind: "stack", ids: ["a", "b"], rows: ["a", "b"] },
  ]);
  const opened = [
    { kind: "member" as const, id: "a", row: "a-line" },
    { kind: "member" as const, id: "a", row: "a-body" },
  ];
  expect(groupStacks(opened)).toEqual([
    { kind: "row", row: "a-line" },
    { kind: "row", row: "a-body" },
  ]);
  expect(groupStacks([...opened, m("b")])).toEqual([
    { kind: "stack", ids: ["a", "b"], rows: ["a-line", "a-body", "b"] },
  ]);
});

test("the open set survives growth at either end", () => {
  const open = new Set(["b"]);
  expect(stackOpen(["a", "b"], open)).toBe(true);
  expect(stackOpen(["a", "b", "c"], open)).toBe(true);
  expect(stackOpen(["z", "a", "b"], open)).toBe(true);
  expect(stackOpen(["c", "d"], open)).toBe(false);
});

test("labels: Russian plurals, names, span, language", () => {
  expect([1, 2, 4, 5, 11, 12, 14, 21, 22, 25, 101, 111].map((n) => messagesLabel(n, "ru"))).toEqual(
    [
      "1 сообщение",
      "2 сообщения",
      "4 сообщения",
      "5 сообщений",
      "11 сообщений",
      "12 сообщений",
      "14 сообщений",
      "21 сообщение",
      "22 сообщения",
      "25 сообщений",
      "101 сообщение",
      "111 сообщений",
    ],
  );
  expect(messagesLabel(1, "en")).toBe("1 message");
  expect(messagesLabel(3, "es")).toBe("3 mensajes");
  expect(namesLabel(["Forge", "Architect", "Forge"], "ru")).toBe("Forge, Architect");
  expect(namesLabel(["A", "B", "C", "D"], "ru")).toBe("A, B и ещё 2");
  expect(namesLabel(["A", "B", "C"], "en")).toBe("A, B and 1 more");
  const ru = { locale: "ru-RU", timeZone: "UTC" };
  const us = { locale: "en-US", timeZone: "UTC" };
  expect(spanLabel("2026-12-01T14:02:00Z", "2026-12-01T14:31:00Z", ru)).toBe("14:02–14:31");
  expect(spanLabel("2026-12-01T14:02:00Z", "2026-12-01T14:02:40Z", ru)).toBe("14:02");
  // AGT-183: 12-hour time, numeric hour, one AM/PM at the end.
  const pm = (s: string) => s.replace(/\s/g, " ");
  expect(pm(spanLabel("2026-12-01T19:51:00Z", "2026-12-01T21:44:00Z", us))).toBe("7:51–9:44 PM");
  expect(pm(spanLabel("2026-12-01T11:50:00Z", "2026-12-01T12:26:00Z", us))).toBe(
    "11:50 AM–12:26 PM",
  );
  expect(pm(spanLabel("2026-12-01T09:05:00Z", "2026-12-01T09:05:30Z", us))).toBe("9:05 AM");
  expect(spanLabel("bad", "2026-12-01T14:31:00Z", ru)).toBe("14:31");
  expect(chatLang(["Hello there", "Привет"])).toBe("ru");
  expect(chatLang(["Привет", "Thanks for the report"])).toBe("en");
  expect(chatLang(["¿Qué tal?"])).toBe("es");
  expect(chatLang([])).toBe("en");
});

test("AGT-504 test 16: a run of agent talk is one line «Agents · N»; anything for the user splits it", async () => {
  const { activityCount, agentNames, eventsLabel, groupStacks } = await import("./peerStack.ts");
  const m = (id: string) => ({ kind: "member" as const, id, row: id });
  const run = [m("a1"), m("a2"), m("a3"), m("a4"), m("a5"), m("a6"), m("a7")];
  expect(groupStacks(run)).toEqual([
    { kind: "stack", ids: ["a1", "a2", "a3", "a4", "a5", "a6", "a7"], rows: run.map((x) => x.id) },
  ]);
  const split = groupStacks([m("a1"), m("a2"), { kind: "other", row: "user" }, m("a3"), m("a4")]);
  expect(split.map((p) => p.kind)).toEqual(["stack", "row", "stack"]);
  // AGT-556: the block holds all activity, and its word follows the chat's language.
  expect(activityCount(7, "en")).toBe("Activity · 7");
  expect(activityCount(16, "ru")).toBe("Работа · 16");
  expect(activityCount(2, "es")).toBe("Actividad · 2");
  expect([1, 2, 5, 11, 21].map((n) => eventsLabel(n, "ru"))).toEqual([
    "1 событие",
    "2 события",
    "5 событий",
    "11 событий",
    "21 событие",
  ]);
  expect(agentNames(["Forge", "Scout", "Forge", "Architect", "Hub", "Chief"])).toBe(
    "Forge, Scout, Architect +2",
  );
  expect(agentNames(["Forge", "Scout"])).toBe("Forge, Scout");
});
