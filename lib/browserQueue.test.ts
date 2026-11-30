import { describe, expect, test } from "bun:test";
import { computerBriefLines, screenLink, withScreenLink } from "./computer.ts";
import { fakeRuntime } from "./fakes.ts";
import { BROWSER_HOLD_MS, browserHolder, holdsBrowser, nextToStart } from "./runtime.ts";
import { startTask } from "./tasks.ts";
import type { Task } from "./types.ts";

const NOW = Date.parse("2026-11-30T02:00:00Z");
const t = (ref: string, state: Task["state"], over: Partial<Task> = {}) =>
  ({
    ref,
    title: ref,
    state,
    createdAt: "2026-11-30T01:00:00Z",
    startedAt: "2026-11-30T01:00:00Z",
    finishedAt: null,
    needsYou: null,
    computer: { place: "home-base" },
    ...over,
  }) as unknown as Task;

describe("one browser task per agent", () => {
  test("a running browser task holds the browser; a plain task never does", () => {
    expect(holdsBrowser(t("a", "running"), NOW)).toBe(true);
    expect(holdsBrowser(t("a", "starting"), NOW)).toBe(true);
    expect(holdsBrowser(t("a", "running", { computer: null }), NOW)).toBe(false);
    expect(holdsBrowser(t("a", "done"), NOW)).toBe(false);
  });
  test("a question waiting for the user holds it, until dismissed or after the hold time", () => {
    const q = (over: Partial<Task>) =>
      t("a", "needs_you", {
        needsYou: { type: "question", text: "log in", interactionId: null },
        finishedAt: "2026-11-30T01:30:00Z",
        ...over,
      });
    expect(holdsBrowser(q({}), NOW)).toBe(true);
    expect(
      holdsBrowser(
        q({
          needsYou: {
            type: "question",
            text: "x",
            interactionId: null,
            dismissedAt: "2026-11-30T01:40:00Z",
          },
        }),
        NOW,
      ),
    ).toBe(false);
    expect(holdsBrowser(q({}), Date.parse("2026-11-30T01:30:00Z") + BROWSER_HOLD_MS + 1)).toBe(
      false,
    );
  });
  test("a queued browser task waits while another holds; plain work still starts", () => {
    const holder = t("a", "running", { createdAt: "2026-11-30T00:00:00Z" });
    const browser = t("b", "queued", { createdAt: "2026-11-30T00:10:00Z" });
    const plain = t("c", "queued", { computer: null, createdAt: "2026-11-30T00:20:00Z" });
    expect(nextToStart([holder, browser, plain], 4, NOW)?.ref).toBe("c");
    expect(nextToStart([holder, browser], 4, NOW)).toBeNull();
    expect(nextToStart([t("a", "done"), browser], 4, NOW)?.ref).toBe("b");
  });
  test("the holder is never its own blocker", () => {
    const a = t("a", "running");
    expect(browserHolder([a], a, NOW)).toBeNull();
    expect(browserHolder([a, t("b", "queued")], t("b", "queued"), NOW)?.ref).toBe("a");
  });
});

describe("screen link", () => {
  test("absolute URL first, else the path", () => {
    expect(screenLink({ screenPath: "/p", screenUrl: "https://bb.ts.net/p" })).toBe(
      "https://bb.ts.net/p",
    );
    expect(screenLink({ screenPath: "/p", screenUrl: null })).toBe("/p");
    expect(screenLink({ screenPath: null })).toBeNull();
  });
  test("a question gets the link once, as a Markdown link", () => {
    const out = withScreenLink("Log in, please.", "home-base", "https://bb/s?place=home-base");
    expect(out).toContain("[open the live view](https://bb/s?place=home-base)");
    expect(withScreenLink(out, "home-base", "https://bb/s?place=home-base")).toBe(out);
    expect(withScreenLink("x", "home-base", null)).toBe("x");
  });
  test("the brief names the link, the tab rule and the secret tool", () => {
    const text = computerBriefLines({
      place: "home-base",
      screenPath: "/s",
      screenUrl: "https://bb/s",
    }).join("\n");
    expect(text).toContain("[open the live view](https://bb/s)");
    expect(text).toContain("browser_tabs");
    expect(text).toContain("browser_fill_secret");
  });
});

describe("two browser tasks of one agent (runtime)", () => {
  const vm = {
    providers: {
      list: async () => [],
      models: async () => ({
        models: [
          { id: "claude-opus-5-5", model: "claude-opus-5-5", displayName: "Opus", isDefault: true },
        ],
        modelLoadError: null,
      }),
    },
    plugins: {
      callRpc: async ({ method }: { method: string }) => {
        if (method === "integration_info") return { api: 1, configured: true, reachable: true };
        if (method === "owner_ensure_place")
          return { place: "s", created: false, screenPath: "/s", screenUrl: "https://bb/s" };
        return { place: "s" };
      },
    },
  };
  test("the second waits in the queue; it starts when the first ends", async () => {
    const spawned: string[] = [];
    const { rt } = await fakeRuntime(
      {
        spawn: async (a: { title: string }) => {
          spawned.push(a.title);
          return { id: `thr_${spawned.length}` };
        },
        list: async () => [],
      },
      vm,
    );
    // Attaching a worker reads live thread state; not needed for the queue decision.
    rt.attachWorker = async (_slug, task, threadId) => {
      task.threadId = threadId;
      task.state = "running";
    };
    const brief = {
      brief: "Go.",
      kind: "text" as const,
      provider: "claude-code",
      model: "claude-opus-5-5",
      where: { mode: "scratch" as const },
    };
    const first = await startTask(rt, "s", { ...brief, title: "Zoo", computer: true });
    const second = await startTask(rt, "s", { ...brief, title: "Tibidabo", computer: true });
    const plain = await startTask(rt, "s", { ...brief, title: "Plain" });
    expect(first.state).toBe("starting");
    expect(second.state).toBe("queued");
    expect(plain.state).toBe("starting");
    expect(spawned).toEqual(["Zoo", "Plain"]);
    const tasks = rt.store.require("s").tasks.tasks;
    const zoo = tasks.find((x) => x.title === "Zoo") as Task;
    zoo.state = "done";
    await rt.drain("s");
    expect(spawned).toEqual(["Zoo", "Plain", "Tibidabo"]);
  });
});
