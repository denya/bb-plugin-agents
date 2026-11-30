import { describe, expect, test } from "bun:test";
import { computerBriefLines } from "./computer.ts";
import { fakeRuntime } from "./fakes.ts";
import type { Runtime } from "./runtime.ts";
import type { Task } from "./types.ts";

// The Agent VM plugin's upload card (bb.ui.requestInput, renderer vm/upload-approval)
// in a computer task's worker thread.
const card = (status = "pending") => ({
  id: "int_card",
  createdAt: 1,
  origin: { kind: "plugin", pluginId: "vm", rendererId: "upload-approval" },
  payload: { kind: "plugin", data: { files: ["passport.pdf"] } },
  status,
});

async function setup(pending: unknown[]) {
  const live = { pending };
  const { rt, store } = await fakeRuntime({
    interactions: { list: async () => live.pending },
  });
  const task = {
    ref: "t1",
    title: "Upload passport",
    state: "running",
    threadId: "thr_w",
    revision: 1,
    createdAt: "2026-11-30T01:00:00Z",
    startedAt: "2026-11-30T01:00:00Z",
    finishedAt: null,
    needsYou: null,
    computer: { place: "s" },
  } as unknown as Task;
  store.require("s").tasks.tasks.push(task);
  rt.roles.set("thr_w", { slug: "s", role: "worker", ref: "t1" });
  return { rt, store, task, live };
}

const settle = (rt: Runtime) => rt.store.run("s", async () => undefined);
const cards = (rt: Runtime) =>
  rt.store
    .view("s")
    .filter((e) => e.kind === "task" && e.task === "t1")
    .map((e) => e as unknown as { event: string; text?: string; link?: { threadId: string } });

describe("upload card in a worker thread", () => {
  test("a pending card shows the task as needs_you with a link to the worker thread", async () => {
    const { rt, task } = await setup([card()]);
    rt.onInteractionPending({ id: "thr_w" } as never, card() as never);
    await settle(rt);
    expect(task.state).toBe("needs_you");
    expect(task.needsYou).toMatchObject({
      text: "Approve the files in the card",
      interactionId: "int_card",
    });
    const entry = cards(rt).at(-1);
    expect(entry?.event).toBe("needs_you");
    // The chat line is the card's ask in the chat's language, tied to the card (B-078).
    expect(entry?.text).toBe("Approve the file upload: the card is below.");
    expect((entry as { cardId?: string } | undefined)?.cardId).toBe("int_card");
  });

  test("the state clears when the card settles", async () => {
    const { rt, task, live } = await setup([card()]);
    rt.onInteractionPending({ id: "thr_w" } as never, card() as never);
    await settle(rt);
    live.pending = [card("resolved")];
    await rt.checkInteractions("s");
    expect(task.state).toBe("running");
    expect(task.needsYou).toBeNull();
    expect(cards(rt).at(-1)?.event).toBe("started");
  });

  test("the worker's STATUS: question keeps the card, so it still clears on settle", async () => {
    const { rt, task, live } = await setup([card()]);
    rt.onInteractionPending({ id: "thr_w" } as never, card() as never);
    await settle(rt);
    const outcome = {
      turnId: "turn_1",
      status: "completed",
      text: "STATUS: question\nApprove passport.pdf for the visa form.",
      error: null,
      seq: 10,
      ranMs: 1000,
    };
    await (
      rt as unknown as { onWorkerOutcome: (s: string, t: Task, o: unknown) => Promise<void> }
    ).onWorkerOutcome("s", task, outcome);
    expect(task.state).toBe("needs_you");
    expect(task.needsYou).toMatchObject({ type: "question", interactionId: "int_card" });
    expect(cards(rt).at(-1)?.link?.threadId).toBe("thr_w");
    live.pending = [];
    await rt.checkInteractions("s");
    expect(task.state).toBe("running");
  });

  test("a card still pending keeps needs_you", async () => {
    const { rt, task } = await setup([card()]);
    rt.onInteractionPending({ id: "thr_w" } as never, card() as never);
    await settle(rt);
    await rt.checkInteractions("s");
    expect(task.state).toBe("needs_you");
  });
});

test("the computer brief says how to upload Mac files", () => {
  const text = computerBriefLines({ place: "s", screenPath: "/s" }).join("\n");
  expect(text).toContain("browser_upload_file {ref, path}");
  expect(text).toContain("browser_request_files only if you have doubts");
  expect(text).toContain("~/Library or hidden folders");
});

describe("1Password cards in a worker thread", () => {
  test("Connect and login cards read as plain asks in the agent chat", async () => {
    for (const [renderer, text] of [
      ["secrets-connect", "Connect 1Password in the card"],
      ["secret-login", "Save the login in the card"],
    ] as const) {
      const c = { ...card(), origin: { kind: "plugin", pluginId: "vm", rendererId: renderer } };
      const { rt, task } = await setup([c]);
      rt.onInteractionPending({ id: "thr_w" } as never, c as never);
      await settle(rt);
      expect(task.needsYou?.text).toBe(text);
    }
  });
});
