// AGT-639: a push can open only a thread; the front-desk thread leads on to the chat.
import { beforeAll, expect, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { forThreads } from "./bindings.ts";
import { fakeRuntime } from "./fakes.ts";

let rows: unknown;
const asked = new Set<string>();

beforeAll(() => {
  const query = (o: { method: string }) => {
    asked.add(o.method);
    return { data: o.method === "bindings.forThreads" ? rows : undefined };
  };
  const known: Record<string, unknown> = {
    experimental_useRpcQuery: query,
    experimental_useRpcKeyedQuery: query,
    useRpc: () => ({}),
    useBbNavigate: () => ({}),
    useSettings: () => ({ values: { showAgentInThread: false } }),
    experimental_Icon: () => null,
  };
  (globalThis as { __bbPluginRuntime?: unknown }).__bbPluginRuntime = {
    react: React,
    pluginSdkApp: new Proxy(known, { get: (t, k) => t[k as string] ?? (() => null) }),
  };
});

test("AGT-639: every front-desk thread, also a replaced one, has the way to the agent's chat", async () => {
  const made: Record<string, object> = {
    thr_old: { role: "front-desk", agent: "s" },
    thr_work: { role: "worker", agent: "s" },
  };
  const { rt } = await fakeRuntime({
    list: async () =>
      ["thr_fd", "thr_old", "thr_work", "thr_plain"].map((id) => ({
        id,
        originPluginId: id === "thr_plain" ? null : "agents",
      })),
    experimental_listPluginMetadata: async (a: { threadIds: string[] }) => ({
      threads: a.threadIds.map((id) => ({ threadId: id, metadata: made[id] ?? {} })),
    }),
  });
  const { ThreadAgentHeaderRow } = await import("../ui/ThreadAgent.tsx");
  const head = async (threadId: string) => {
    rows = await forThreads(rt, [threadId]);
    asked.clear();
    return renderToStaticMarkup(React.createElement(ThreadAgentHeaderRow, { threadId } as never));
  };
  // `showAgentInThread` is off here (above): the button does not depend on it.
  expect(await head("thr_fd")).toContain("Open in Agents");
  expect(await head("thr_old")).toContain("Open in Agents");
  expect(await head("thr_work")).toBe("");
  expect(await head("thr_plain")).toBe("");
  // An ordinary thread asks what the header row always asked, and no chat.
  expect([...asked].sort()).toEqual(["agents.list", "bindings.forThreads"]);
});
