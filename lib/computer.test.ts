import { describe, expect, test } from "bun:test";
import { bindPlace, ensurePlace, type RpcCaller, whyNoComputer } from "./computer.ts";

function fake(answers: Record<string, unknown>, calls: unknown[] = []): RpcCaller {
  return {
    plugins: {
      callRpc: (async (args: { pluginId: string; method: string; input: unknown }) => {
        calls.push(args);
        if (!(args.method in answers)) throw new Error("unknown_method");
        const a = answers[args.method];
        if (a instanceof Error) throw a;
        return a;
      }) as unknown as RpcCaller["plugins"]["callRpc"],
    },
  };
}

describe("Agent VM link", () => {
  test("absent plugin: a plain reason, no throw", async () => {
    expect(await whyNoComputer(fake({}))).toContain("not installed");
  });
  test("installed but not set up, or VM unreachable", async () => {
    expect(
      await whyNoComputer(
        fake({ integration_info: { api: 1, configured: false, reachable: false } }),
      ),
    ).toContain("not set up");
    expect(
      await whyNoComputer(
        fake({ integration_info: { api: 1, configured: true, reachable: false } }),
      ),
    ).toContain("not reachable");
  });
  test("ready", async () => {
    expect(
      await whyNoComputer(
        fake({ integration_info: { api: 1, configured: true, reachable: true } }),
      ),
    ).toBeNull();
  });
  test("the place is keyed by the agent's slug; the plugin id is vm", async () => {
    const calls: { pluginId: string; method: string; input: unknown }[] = [];
    const sdk = fake(
      {
        owner_ensure_place: {
          place: "home-base",
          created: true,
          screenPath: "/s?place=home-base",
        },
        owner_bind_thread: { place: "home-base" },
      },
      calls,
    );
    expect((await ensurePlace(sdk, "home-base")).place).toBe("home-base");
    await bindPlace(sdk, "home-base", "thr_1", "thr_fd");
    expect(calls.map((c) => [c.pluginId, c.method, c.input])).toEqual([
      ["vm", "owner_ensure_place", { key: "home-base" }],
      [
        "vm",
        "owner_bind_thread",
        { key: "home-base", threadId: "thr_1", parentThreadId: "thr_fd" },
      ],
    ]);
  });
});
