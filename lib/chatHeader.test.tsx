// AGT-501 (D-098, Denis 10.12 second pass): one right-hung header line per
// message in an agent's chat: blue title › (opens the thread) · run time · time.
import { beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MessageHeader, type MessageHeaderProps } from "../ui/MessageHeader.tsx";

// The SDK's Icon looks React and the icon up on the host runtime: a bare svg here.
beforeAll(() => {
  (globalThis as { __bbPluginRuntime?: unknown }).__bbPluginRuntime = {
    react: React,
    pluginSdkApp: { experimental_Icon: () => React.createElement("svg") },
  };
});

const ts = "2026-12-10T22:05:00.000Z";
const html = (p: Partial<MessageHeaderProps> = {}) =>
  renderToStaticMarkup(
    React.createElement(MessageHeader, { title: "Усыпить Agent Box", tone: "work", ts, ...p }),
  );

test("1-4: the title opens the thread, › right after it, the time last; no «Open»", () => {
  const h = html({ ranMs: 2000, open: { label: "Open thread: X", onOpen: () => undefined } });
  expect(h).toMatch(
    /<button[^>]*aria-label="Open thread: X"[^>]*><span[^>]*>Усыпить Agent Box<\/span><svg><\/svg><\/button>/,
  );
  expect(h.indexOf("Усыпить")).toBeLessThan(h.indexOf(">2s<"));
  expect(h).toMatch(/<span class="shrink-0 tabular-nums" title="[^"]+">[^<]+<\/span><\/div>$/);
  expect(h).not.toMatch(/>Open</);
  // No thread: a plain title, no arrow, no stray separator.
  const bare = html();
  expect(bare).not.toContain("<button");
  expect(bare).not.toContain("<svg>");
  expect(bare).not.toContain("·");
});

test("5-7: the worker on hover of the whole line; tone colours that compile", () => {
  const h = html({ details: ["Worker: Opus 5.5", "matter: X"] });
  expect(h).toMatch(/^<div data-agents-header="" title="Worker: Opus 5.5 · matter: X"/);
  expect(h).not.toContain(">Worker: Opus 5.5<");
  expect(html()).toContain("text-(--timeline-accent)");
  expect(html({ tone: "desk" })).toContain("font-medium text-muted-foreground");
  expect(html({ tone: "warning" })).toContain("text-warning-text");
  expect(html({ suffix: "· failed", failed: true })).toContain("text-destructive-text");
});

test("8-12: the chat drops the footer, the ⋯ menu, «Open» text and the width gates on times", () => {
  const src = readFileSync(new URL("../ui/Chat.tsx", import.meta.url), "utf8");
  expect(src).not.toMatch(/>\s*Worker: \{/);
  expect(src).not.toMatch(/· Worker:/);
  expect(src).not.toContain("Close this work");
  expect(src).not.toContain('aria-label="More"');
  // Only a system notice keeps a button with the word (out of scope).
  expect(src.match(/^\s*Open\s*$/gm)?.length ?? 0).toBe(1);
  expect(src).not.toContain('"hidden shrink-0 tabular-nums @lg:inline"');
  expect(src).toContain('anchor="left"');
  expect(src).toContain('header={{ title: "Front desk", tone: "desk", ts: e.ts }}');
});
