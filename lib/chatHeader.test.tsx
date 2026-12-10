// AGT-501 (D-098): one right-hung header line per message in an agent's chat.
import { beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type MessageHeaderProps, MessageHeaderView } from "../ui/MessageHeader.tsx";

// The SDK's Icon looks React and the icon up on the host runtime: a bare svg here.
beforeAll(() => {
  (globalThis as { __bbPluginRuntime?: unknown }).__bbPluginRuntime = {
    react: React,
    pluginSdkApp: { experimental_Icon: () => React.createElement("svg") },
  };
});

const ts = "2026-12-10T22:05:00.000Z";
const html = (p: Partial<MessageHeaderProps> & { shown?: boolean } = {}) =>
  renderToStaticMarkup(
    MessageHeaderView({
      title: "Усыпить Agent Box в UTM",
      tone: "work",
      ts,
      shown: false,
      onToggle: () => undefined,
      ...p,
    }),
  );

test("1-4: title, run time, arrow, then the time last; no word «Open»", () => {
  const h = html({ ranMs: 2000, open: { label: "Open thread: X", onOpen: () => undefined } });
  const at = (s: string) => h.indexOf(s);
  expect(at("Усыпить")).toBeLessThan(at(">2s<"));
  expect(at(">2s<")).toBeLessThan(at('aria-label="Open thread: X"'));
  expect(at('aria-label="Open thread: X"')).toBeLessThan(at('tabular-nums" title='));
  // The time is the row's last element.
  expect(h).toMatch(
    /<span class="shrink-0 tabular-nums" title="[^"]+">[^<]+<\/span><\/div><\/div>$/,
  );
  expect(h).not.toMatch(/>Open</);
  // 2-3: no run time, no thread → no stray separator, an empty slot keeps the time in place.
  const bare = html();
  expect(bare).not.toContain("·");
  expect(bare).toContain('<span aria-hidden="true" class="size-6 shrink-0"></span>');
});

test("5-6: the worker on hover and on a tap, never as text in the row", () => {
  const details = ["Worker: Opus 5.5", "matter: X"];
  const closed = html({ details });
  expect(closed).toContain('title="Worker: Opus 5.5 · matter: X"');
  expect(closed).toContain('aria-expanded="false"');
  expect(closed).not.toContain(">Worker: Opus 5.5<");
  expect(html({ details, shown: true })).toContain(">Worker: Opus 5.5 · matter: X<");
  expect(html()).not.toContain("aria-expanded");
});

test("7: tone colours compile in the plugin (no text-brand)", () => {
  expect(html()).toContain("text-ring");
  expect(html({ tone: "desk" })).toContain("font-medium text-muted-foreground");
  expect(html({ tone: "warning" })).toContain("text-warning-text");
  expect(html({ suffix: "· failed", failed: true })).toContain("text-destructive-text");
});

test("8-12: the chat drops the footer, «Open» text and the width gates on times", () => {
  const src = readFileSync(new URL("../ui/Chat.tsx", import.meta.url), "utf8");
  expect(src).not.toMatch(/>\s*Worker: \{/);
  expect(src).not.toMatch(/· Worker:/);
  // Only a system notice keeps a button with the word (out of scope).
  expect(src.match(/^\s*Open\s*$/gm)?.length ?? 0).toBe(1);
  expect(src).not.toContain('"hidden shrink-0 tabular-nums @lg:inline"');
  expect(src).toContain('anchor="left"');
  expect(src).toContain('header={{ title: "Front desk", tone: "desk", ts: e.ts }}');
});
