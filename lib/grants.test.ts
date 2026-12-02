// AGT-268 (owner 02.12): only items naming a ban need the user's approval.
import { expect, test } from "bun:test";
import { parseWho } from "../scripts/protect-plugin.ts";
import { fakeRuntime } from "./fakes.ts";
import { banItems, grantOfItem, grantsOfItem, grantsOfItems } from "./grants.ts";
import { assertMayAuthorise } from "./tasks.ts";

test("AGT-268: items are classified in Russian and English; technical work names no ban", () => {
  expect(grantOfItem("создай/отредактируй карточки задач BB")).toBeNull();
  expect(grantOfItem("clean up old VMs with utmctl")).toBeNull();
  expect(grantOfItem("отправь Марте письмо")).toBe("people");
  expect(grantOfItem("reply to the school in Telegram")).toBe("people");
  expect(grantOfItem("удали старые VM")).toBe("destroy");
  expect(grantOfItem("publish the package to npm")).toBe("publish");
  expect(grantOfItem("pay the 300 € invoice")).toBe("people");
  expect(grantOfItem("оплати счёт")).toBe("people");
  expect(grantsOfItems(["создай карточки", "send the draft to Anna"])).toEqual(["people"]);
  expect(banItems(["создай карточки", " ", "удали черновики"])).toEqual(["удали черновики"]);
});

test("AGT-268: technical items pass from a turn that is not the user's own (a relay)", async () => {
  const { rt } = await fakeRuntime({});
  // No turn entry: the old rule refused any authorised item here.
  expect(() =>
    assertMayAuthorise(rt, "s", banItems(["создай/отредактируй карточки задач BB"])),
  ).not.toThrow();
  expect(() => assertMayAuthorise(rt, "s", banItems(["отправь письмо клиенту"]))).toThrow(
    /Refused/,
  );
});

test("AGT-268: the hook reads grants from thread-agent", () => {
  const w = parseWho(
    JSON.stringify({
      agent: "x",
      pluginTeam: false,
      routineOrigin: false,
      userApproved: true,
      grants: ["people", "bogus"],
    }),
  );
  expect((w as { grants?: string[] }).grants).toEqual(["people"]);
});

test("Security 0.5.9 (high): technical verbs are not bans; an item can name two", () => {
  for (const t of [
    "написать тесты",
    "переведи документ",
    "очистить кэш",
    "remove unused imports",
    "post-process the CSV",
    "call the API",
  ])
    expect(grantOfItem(t)).toBeNull();
  expect(grantsOfItem("send the email and delete the draft")).toEqual(["people", "destroy"]);
});

test("Security 0.5.10 (medium): real sends to named people and making things public are bans", () => {
  for (const t of [
    "напиши Марии",
    "email Juan the contract",
    "share the folder with Ana",
    "отмени встречу",
    "Send the invoice",
  ])
    expect(grantsOfItem(t)).toContain("people");
  expect(grantsOfItem("make the repo public")).toContain("publish");
  for (const t of ["написать тесты", "переведи документ", "очистить кэш", "call the API"])
    expect(grantOfItem(t)).toBeNull();
});

test("Security 0.5.10 second read: any addressee after напиши/ответь, remove-from-group; UI work is not a send", () => {
  for (const t of ["напиши Анне", "ответь Марии", "remove the user from the group"])
    expect(grantsOfItem(t)).toContain("people");
  for (const t of ["payment form UI", "send button styling"])
    expect(grantsOfItem(t)).not.toContain("people");
});

test("Security's delta review of 780181ae: a named addressee keeps the people grant over UI words", () => {
  for (const t of [
    "send Anna the design mockup",
    "отправь Марии макет",
    "напиши Анне про форму",
    "ответь клиенту в стиле Дениса",
    "напиши письмо Анне",
    "ответь на письмо Хуана",
    "email Ana the design",
    "send a message to Ana about the layout",
    "remove Juan from the group",
  ])
    expect(grantsOfItem(t)).toContain("people");
  for (const t of [
    "remove stale entries from the chat cache",
    "payment form UI",
    "send button styling",
    "напиши тесты для формы",
  ])
    expect(grantsOfItem(t)).not.toContain("people");
});
