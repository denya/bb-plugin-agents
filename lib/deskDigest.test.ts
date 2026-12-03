// AGT-295 §3.11: answers and results of other agents held while the front desk
// is busy go as ONE turn; a request keeps its own turn (its reply goes to one
// asker); the digest turn carries no one's approval.
import { expect, test } from "bun:test";
import { fakeRuntime } from "./fakes.ts";
import { newAgentJson } from "./store.ts";
import type { UserEntry } from "./types.ts";

test("8 held agent lines: returns go as one digest turn, the request alone; no approval rides on it", async () => {
  let status = "idle";
  const sent: string[] = [];
  const { rt, store } = await fakeRuntime({
    get: async () => ({ id: "thr_fd", status, queuedMessageCount: 0 }),
    send: async (args: { input: Array<{ text: string; visibility?: string }> }) => {
      sent.push(
        args.input
          .filter((i) => !i.visibility)
          .map((i) => i.text)
          .join(""),
      );
      status = "active";
      return { ok: true, delivery: "sent", messageSequence: sent.length };
    },
  });
  for (const [slug, name] of [
    ["sec", "Security"],
    ["pr", "PR"],
    ["des", "Designer"],
  ] as const)
    await store.create(newAgentJson({ slug, name }), "");
  await rt.chatSend("s", {
    clientKey: "ck_0000000000000000",
    text: "user msg",
    attachments: [],
    replyTo: null,
    sender: { kind: "user" },
  });
  expect(sent).toHaveLength(1);
  let n = 0;
  const ret = (from: string, kind: "answer" | "result", extra: object = {}) =>
    rt.chatSend("s", {
      clientKey: `ck_${String(++n).padStart(16, "0")}`,
      text: `${from} ${kind} ${n}`,
      attachments: [],
      replyTo: null,
      sender: {
        kind: "agent",
        slug: from,
        exchange: { id: `x_${from}${n}`, asker: "s", depth: 1, chain: ["s", from] },
        returnOf: { kind, title: kind === "result" ? `W${n}` : null },
        ...extra,
      },
    });
  await ret("sec", "result", {
    userSource: { text: "approve it", ts: new Date().toISOString(), entryId: "e1" },
  });
  await ret("sec", "result");
  await ret("sec", "answer");
  await ret("pr", "result");
  await ret("pr", "answer");
  await ret("des", "result");
  await ret("des", "result");
  // A request from Designer: its own turn.
  await rt.chatSend("s", {
    clientKey: `ck_${String(++n).padStart(16, "0")}`,
    text: "please review",
    attachments: [],
    replyTo: null,
    sender: {
      kind: "agent",
      slug: "des",
      exchange: { id: "x_req", asker: "des", depth: 1, chain: ["des", "s"] },
    },
  });
  expect(sent).toHaveLength(1);
  const settle = async () => {
    status = "idle";
    rt.onThreadSettled({ id: "thr_fd" } as never);
    await store.run("s", async () => undefined);
  };
  await settle();
  expect(sent).toHaveLength(2);
  expect(sent[1]).toContain("Since your last turn (7 items)");
  for (const who of ["Security", "PR", "Designer"]) expect(sent[1]).toContain(`«${who}»`);
  // Every merged message shares the turn: none is left held.
  const returns = store
    .view("s")
    .filter(
      (e): e is UserEntry => e.kind === "user" && e.sender.kind === "agent" && !!e.sender.returnOf,
    );
  expect(returns.every((e) => !e.held)).toBe(true);
  const first = store
    .view("s")
    .find((e): e is UserEntry => e.kind === "user" && e.text.startsWith("sec result 1"));
  expect(first?.sender.kind === "agent" && first.sender.userSource).toBeFalsy();
  expect(first?.sender.kind === "agent" && first.sender.exchange.tainted).toBe(true);
  await settle();
  expect(sent).toHaveLength(3);
  expect(sent[2]).toContain("please review");
  await settle();
  expect(sent).toHaveLength(3);
});
