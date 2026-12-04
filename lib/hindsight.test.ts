import { expect, test } from "bun:test";
import { hindsightBase } from "./hindsight.ts";

test("only https on the tailnet; no credentials; trailing dot handled", () => {
  for (const bad of [
    "https://example.com",
    "http://host.example.ts.net",
    "https://user:pass@host.example.ts.net",
    "https://evil.com.",
    "https://ts.net.evil.com",
    "https://8.8.8.8",
  ])
    expect(hindsightBase(bad), bad).toMatchObject({ ok: false });
  expect(hindsightBase("https://Host.example.ts.net.:8447/")).toEqual({
    ok: true,
    base: "https://host.example.ts.net:8447",
  });
  expect(hindsightBase("https://100.100.100.100")).toMatchObject({ ok: true });
});
