// B-169: neutral defaults. An empty front desk is BB's pick; an empty send
// check is the front desk's pair with reasoning low; a probe with no source
// setting is refused naming the setting.
import { expect, test } from "bun:test";
import { checkSource } from "./probe-sources.ts";
import { resolveDeskModel } from "./workerModel.ts";

const io = (providers: string[], defaults: Record<string, string>) => ({
  providers: async () => providers,
  defaultModel: async (p: string) => defaults[p] ?? null,
});
const empty = {
  frontDeskProvider: "",
  frontDeskModel: "",
  frontDeskReasoning: "",
  verifierProvider: "",
  verifierModel: "",
  verifierReasoning: "",
};

test("an empty front desk resolves through the catalog; the send check follows it with low", async () => {
  const r = await resolveDeskModel(
    io(["acp-x", "codex"], { codex: "c-default", "acp-x": "x1" }),
    empty,
  );
  expect(r).toEqual({
    frontDeskProvider: "codex",
    frontDeskModel: "c-default",
    frontDeskReasoning: "",
    verifierProvider: "codex",
    verifierModel: "c-default",
    verifierReasoning: "low",
  });
});

test("set fields are kept; a check provider without a model takes that provider's default", async () => {
  const r = await resolveDeskModel(
    io(["claude-code", "codex"], { codex: "c-default", "claude-code": "cc" }),
    {
      ...empty,
      frontDeskProvider: "claude-code",
      frontDeskModel: "mine",
      frontDeskReasoning: "medium",
      verifierProvider: "codex",
      verifierReasoning: "minimal",
    },
  );
  expect(r).toMatchObject({
    frontDeskProvider: "claude-code",
    frontDeskModel: "mine",
    verifierProvider: "codex",
    verifierModel: "c-default",
    verifierReasoning: "minimal",
  });
});

test("no provider at all is one error naming BB Settings", async () => {
  expect(await resolveDeskModel(io([], {}), empty)).toEqual({
    error: "No model provider is connected. Connect one in BB Settings.",
  });
});

test("a probe source with no setting is refused naming the setting", () => {
  const settings = { whatsappMessagesDb: "", telegramArchives: "" };
  expect(
    checkSource({ kind: "wa-db", jids: ["1@s.whatsapp.net"] } as never, settings as never),
  ).toContain("whatsappMessagesDb");
  expect(
    checkSource(
      { kind: "tg-archive", path: "/x/imported/latest.db", chatIds: [1] } as never,
      settings as never,
    ),
  ).toContain("telegramArchives");
});
