// AGT-574 (the owner, 17.12): everything the plugin itself writes is English; the
// agents answer in the user's language. PRINCIPLES 17.

import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { blockedAction, blockedEnvelope } from "./blocked.ts";
import { cardRequest } from "./peerLine.ts";
import type { PublicEntry } from "./types.ts";

/**
 * Files that recognise what the user writes, transliterate, parse stored text, or
 * quote an example for an agent. Their words are read, never shown as the plugin's.
 */
const READS = new Set([
  "lib/ask.ts",
  "lib/blocked.ts",
  "lib/blockedTap.ts",
  "lib/cardComment.ts",
  "lib/chatLanguage.ts",
  "lib/choices.ts",
  "lib/cliMore.ts",
  "lib/dispatchContent.ts",
  "lib/fakes.ts",
  "lib/followup.ts",
  "lib/ids.ts",
  "lib/language.ts",
  "lib/oneAnswer.ts",
  "lib/ownerContinuation.ts",
  "lib/peerLine.ts",
  "lib/route.ts",
  "lib/routineEditFixtures.ts",
  "lib/scrub.ts",
  "lib/seed.ts",
  "lib/sensitive.ts",
  "lib/tasks.ts",
  "lib/verdictLine.ts",
  "server.ts",
]);

/** The string, template and JSX texts of a source file, comments left out. */
function texts(file: string): string[] {
  const src = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  if (!/\p{Script=Cyrillic}/u.test(src)) return [];
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteralLike(n) || ts.isJsxText(n) || ts.isRegularExpressionLiteral(n))
      out.push(n.text);
    else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n))
      out.push(n.text);
    ts.forEachChild(n, visit);
  };
  visit(ts.createSourceFile(file, src, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX));
  return out;
}

const sources = ["lib", "ui"].flatMap((dir) =>
  readdirSync(new URL(`../${dir}`, import.meta.url))
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
    .map((f) => `${dir}/${f}`),
);

test("no word the plugin shows is in another language than English", () => {
  const found = [...sources, "server.ts", "contract.ts"]
    .filter((f) => !READS.has(f))
    .flatMap((f) =>
      texts(f)
        .filter((t) => /\p{Script=Cyrillic}/u.test(t))
        .map((t) => `${f}: ${t.slice(0, 60)}`),
    );
  expect(found).toEqual([]);
  // Nor does any of them pick its words by the chat's language.
  const picks = sources
    .filter((f) => f !== "lib/language.ts" && f !== "lib/chatLanguage.ts")
    .filter((f) =>
      /=== "(?:Russian|Spanish)"/.test(readFileSync(new URL(`../${f}`, import.meta.url), "utf8")),
    );
  expect(picks).toEqual([]);
});

test("a blocked step asks with English buttons; the worker's own words and options stay", () => {
  const step = { kind: "step" as const, value: "git push" };
  const asked = blockedEnvelope({ status: "done", text: "Готово." }, step);
  expect(asked).toMatchObject({ status: "question", options: ["Allow", "Don't"] });
  expect(asked.text).toContain("Готово.");
  const own = { status: "question", text: "Запушить?", options: ["Разрешить", "Не надо"] };
  expect(blockedEnvelope(own, step)).toMatchObject({ options: ["Разрешить", "Не надо"] });
  expect(blockedAction({ kind: "host", value: "example.com" })).toBe("open access to example.com");
});

test("requests stored before in Russian words are still read", () => {
  const relay = (who: string) =>
    ({
      kind: "relay",
      dir: "out",
      text: `Forge ${who}: Card AGT-1, comment 01ABC (REQUEST) by «Forge»: bb tasks show AGT-1`,
    }) as PublicEntry;
  expect(cardRequest(relay("просит"))).toEqual({ card: "AGT-1" });
  expect(cardRequest(relay("asks"))).toEqual({ card: "AGT-1" });
});
