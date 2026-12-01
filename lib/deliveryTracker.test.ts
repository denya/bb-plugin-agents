// B-162: one delivery tracker. The same cases run for a user message and for a
// wake: queued → dispatched, queued → cancelled, the reconcile on an idle
// thread, and no front desk left.

import { describe, expect, test } from "bun:test";
import { fakeRuntime, waitFor } from "./fakes.ts";
import type { Task, UserEntry, WakeDelivery } from "./types.ts";

type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];

async function world(kind: "user" | "wake") {
  const { rt } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status: "idle", queuedMessageCount: 0 }),
    queuedMessages: { list: async () => [] },
  });
  const clientKey = `ck_${"7".repeat(16)}`;
  let read: () => { delivery: string; queuedMessageId: string | null };
  let key: string;
  if (kind === "user") {
    const e = (await rt.store.append("s", {
      kind: "user",
      text: "hi",
      clientKey,
      sender: { kind: "user" },
      replyTo: null,
      attachments: [],
      delivery: "pending",
      queuedMessageId: null,
      messageSequence: 1,
      intentSeq: 0,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
    })) as UserEntry;
    key = clientKey;
    read = () => {
      const x = rt.store.entry("s", e.id) as UserEntry;
      return { delivery: x.delivery, queuedMessageId: x.queuedMessageId };
    };
  } else {
    const wd: WakeDelivery = {
      key: "wake:t_trk001:1",
      delivery: "pending",
      queuedMessageId: null,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
      intentSeq: 0,
    };
    const task = {
      ref: "t_trk001",
      title: "Work",
      state: "done",
      revision: 1,
      wakeDelivery: wd,
      createdAt: new Date().toISOString(),
    } as unknown as Task;
    rt.store.require("s").tasks.tasks.push(task);
    key = wd.key;
    read = () => ({
      delivery: task.wakeDelivery?.delivery ?? "",
      queuedMessageId: task.wakeDelivery?.queuedMessageId ?? null,
    });
  }
  const row = (id: string) =>
    ({
      id,
      threadId: "thr_fd",
      updatedAt: 1,
      content: [{ type: "text", text: `x <!-- bb-agents:${key} -->` }],
    }) as never;
  const event = async (k: "queued" | "dispatched" | "cancelled", id: string) => {
    rt.onQueueEvent(k, row(id));
    await rt.store.run("s", async () => undefined);
  };
  const reconcile = (r: Rt) =>
    r.store.run("s", () =>
      (r as unknown as { reconcileSends: (s: string) => Promise<string[]> }).reconcileSends("s"),
    );
  return { rt, read, event, reconcile, key };
}

for (const kind of ["user", "wake"] as const) {
  describe(`B-162 tracker: ${kind}`, () => {
    test("queued, then dispatched: sent", async () => {
      const w = await world(kind);
      // The row matches by its id once the plugin knows it.
      await w.rt.store.run("s", async () => {
        const f = (w.rt as unknown as { userTracker: unknown }).userTracker;
        expect(f).toBeDefined();
      });
      const patchId = async () => {
        if (kind === "user") {
          const e = w.rt.store.view("s").find((x) => x.kind === "user") as UserEntry;
          await w.rt.store.patch("s", e.id, { queuedMessageId: "q1" });
        } else {
          const t = w.rt.store.require("s").tasks.tasks[0] as Task;
          (t.wakeDelivery as WakeDelivery).queuedMessageId = "q1";
        }
      };
      await patchId();
      await w.event("queued", "q1");
      await waitFor(() => w.read().delivery === "queued");
      expect(w.read().queuedMessageId).toBe("q1");
      await w.event("dispatched", "q1");
      await waitFor(() => w.read().delivery === "sent");
    });

    test("queued, then cancelled: failed, the queue id kept", async () => {
      const w = await world(kind);
      if (kind === "user") {
        const e = w.rt.store.view("s").find((x) => x.kind === "user") as UserEntry;
        await w.rt.store.patch("s", e.id, { queuedMessageId: "q2" });
      } else
        (
          (w.rt.store.require("s").tasks.tasks[0] as Task).wakeDelivery as WakeDelivery
        ).queuedMessageId = "q2";
      await w.event("cancelled", "q2");
      await waitFor(() => w.read().delivery === "failed");
      expect(w.read().queuedMessageId).toBe("q2");
    });

    test("the reconcile on an idle thread with nothing queued or dispatched: failed, with a note", async () => {
      const w = await world(kind);
      const notes = await w.reconcile(w.rt);
      expect(w.read().delivery).toBe("failed");
      expect(notes[0]).toMatch(kind === "user" ? /message was not delivered/ : /wake for «Work»/);
    });

    test("no front desk left: failed and the queue id dropped", async () => {
      const w = await world(kind);
      const fd = w.rt.store.require("s").agent.frontDesk;
      fd.threadId = null;
      fd.spawnTicket = null;
      if (kind === "user") {
        const e = w.rt.store.view("s").find((x) => x.kind === "user") as UserEntry;
        await w.rt.store.patch("s", e.id, { queuedMessageId: "q3", delivery: "queued" });
      } else {
        const wd = (w.rt.store.require("s").tasks.tasks[0] as Task).wakeDelivery as WakeDelivery;
        wd.queuedMessageId = "q3";
        wd.delivery = "queued";
      }
      await w.reconcile(w.rt);
      expect(w.read()).toEqual({ delivery: "failed", queuedMessageId: null });
    });
  });
}
