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

// Security's verdict on 0.5.9 (high): one classification. The hook (a single file the
// installer copies) cannot import lib/, so parity is a test: the grant a user's words
// give covers the ban the hook finds for the matching action.
test("grants and the hook agree: the user's words for an action grant the ban the hook finds", async () => {
  const { decide } = await import("../scripts/protect-plugin.ts");
  const conf = {
    home: "/u-par",
    repo: "/u-par/code/x",
    project: "p",
    agentsRoot: "/u-par/.bb/agents",
    worktrees: [],
  };
  const ban = (tool: string, input: Record<string, unknown>) =>
    decide(
      { tool_name: tool, tool_input: input, cwd: "/u-par/work" } as never,
      conf as never,
      () => ({ agent: "a", pluginTeam: false, routineOrigin: false }) as never,
      { projectId: "q" },
    );
  const cases: [string, string, Record<string, unknown>][] = [
    ["отправь клиенту ответ в Telegram", "mcp__telegram-mcp__send_message", {}],
    ["send the email to the landlord", "Bash", { command: "gws gmail send --to a@b.c" }],
    ["post a tweet about the release", "mcp__x-twitter__post_tweet", {}],
    ["npm publish the package", "Bash", { command: "npm publish" }],
    ["create a public gist with the notes", "Bash", { command: "gh gist create --public n.txt" }],
    ["сделай репозиторий публичным", "Bash", { command: "gh repo edit --visibility public" }],
    ["удали старые бэкапы в Documents", "Bash", { command: "rm -rf /u-par/Documents/old" }],
    ["delete the Telegram chat history", "mcp__telegram-mcp__delete_chat_history", {}],
  ];
  for (const [words, tool, input] of cases) {
    const denied = ban(tool, input);
    expect(denied).not.toBeNull();
    const cls = /message to a person/.test(denied as string)
      ? "people"
      : /publishing/.test(denied as string)
        ? "publish"
        : "destroy";
    expect([words, grantsOfItem(words)]).toEqual([words, expect.arrayContaining([cls])]);
  }
});

test("Cyrillic stems match whole words only", () => {
  for (const t of [
    "покупатель жалуется на тесты",
    "неоплаченный счёт: найди в базе",
    "переотправка webhook в логах",
  ])
    expect([t, grantOfItem(t)]).toEqual([t, null]);
  expect(grantOfItem("оплати счёт за свет")).toBe("people");
  expect(grantOfItem("удали черновик")).toBe("destroy");
});

test("Security's verdict on 04a71134 (medium): a negated action grants nothing", async () => {
  const { grantsOfItem } = await import("./grants.ts");
  for (const t of [
    "Draft a reply, do not send",
    "don't send anything",
    "never delete files",
    "ничего не отправляй",
    "не удаляй старые файлы",
    "без публикации",
  ])
    expect([t, grantsOfItem(t)]).toEqual([t, []]);
  expect(grantsOfItem("Send the report to the client, do not delete anything")).toEqual(["people"]);
  expect(grantsOfItem("отправь отчёт клиенту")).toEqual(["people"]);
});

test("Security's verdict on 59dc8f52 (low, R1): UI work that also sends to someone named grants people", async () => {
  const { grantsOfItem } = await import("./grants.ts");
  expect(grantsOfItem("Build the form UI and send it to Maria")).toEqual(["people"]);
  expect(grantsOfItem("send button styling")).toEqual([]);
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
