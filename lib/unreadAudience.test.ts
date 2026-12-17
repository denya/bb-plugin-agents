import { expect, test } from "bun:test";
import { addressedHistory, deskAudience, exchangeRoot } from "./audience.ts";
import { fakeRuntime } from "./fakes.ts";
import { lastPublic } from "./ops.ts";
import { peerFold } from "./peerLine.ts";
import type { ExchangeItem, PublicEntry, Task } from "./types.ts";
import { advanceRead, unreadEntries, unreadSummary } from "./unread.ts";

const read = { cursor: null, ahead: [] };
const x = { id: "x_one", asker: "desk", depth: 1, chain: ["desk", "team"] };
test("old replies are classified before pagination, including a local check without returnedTo", () => {
  const entries = [
    { id: "c_000001", kind: "user", sender: { kind: "agent", slug: "desk", exchange: x } },
    { id: "c_000002", kind: "agent", text: "internal" },
    { id: "c_000003", kind: "task", task: "t_local1", event: "result" },
    { id: "c_000004", kind: "agent", text: "summary", about: "t_local1" },
  ] as PublicEntry[];
  const history = addressedHistory(entries, [
    { ref: "t_local1", revision: 1, exchange: x } as Task,
  ]);
  expect(unreadEntries(history, read).map((e) => e.id)).toEqual(["c_000004"]);
  expect(lastPublic(history).line).toBe("summary");
  expect(unreadSummary(history.slice(1, 3), read).count).toBe(0);
  expect(advanceRead(history, read, []).cursor).toBe("c_000003");
  const legacy = addressedHistory(
    [
      { ...entries[2], returnedTo: "Desk" } as PublicEntry,
      entries[3] as PublicEntry,
      { kind: "user", sender: { kind: "user" }, id: "c_000005" } as PublicEntry,
      { ...entries[3], id: "c_000006" } as PublicEntry,
    ],
    [],
  );
  expect(unreadEntries(legacy, read).map((e) => e.id)).toEqual(["c_000006"]);
  const dispatch = addressedHistory(
    [
      {
        kind: "user",
        id: "c_000001",
        sender: { kind: "agent", slug: "team", exchange: x, returnOf: { kind: "result" } },
      } as PublicEntry,
      { kind: "relay", dir: "out", id: "c_000002" } as PublicEntry,
      { kind: "agent", id: "c_000003", text: "Sent to team" } as PublicEntry,
      entries[3] as PublicEntry,
    ],
    [],
  );
  expect(unreadEntries(dispatch, read).map((e) => e.id)).toEqual(["c_000004"]);
  const at = "2026-01-01T10:00:00Z";
  const progress = addressedHistory(
    [
      dispatch[0] as PublicEntry,
      { ...entries[3], ts: at } as PublicEntry,
      { ...entries[3], id: "c_000005", ts: "2026-01-01T10:00:02Z" } as PublicEntry,
    ],
    [{ ref: "t_local1", turn: "c_000001", exchange: x } as Task],
    [
      {
        id: x.id,
        reportRoot: "c_root",
        state: "resolved",
        askedAt: at,
        resolvedAt: Date.parse(at),
      } as ExchangeItem,
      {
        id: "x_more",
        reportRoot: "c_root",
        state: "resolved",
        askedAt: at,
        resolvedAt: Date.parse(at) + 1000,
      } as ExchangeItem,
    ],
  );
  expect(unreadEntries(progress, read).map((e) => e.id)).toEqual(["c_000005"]);
  expect(entries[1]?.audience).toBeUndefined();
  expect(peerFold(history[1] as PublicEntry)?.peer).toBe("desk");
});

test("separate user turns do not merge; the user’s own request is answered at once (AGT-574)", async () => {
  const { rt } = await fakeRuntime({});
  const r = rt.store.require("s");
  const exchange = { ...x, asker: "s" };
  r.chat.push(
    ...([
      { kind: "user", id: "c_000001", sender: { kind: "user" } },
      {
        kind: "user",
        id: "c_000002",
        sender: { kind: "agent", slug: "team", exchange, returnOf: { kind: "result" } },
      },
      { kind: "user", id: "c_000003", sender: { kind: "user" } },
    ] as PublicEntry[]),
  );
  r.agent.frontDesk.turnEntryId = "c_000001";
  const reportRoot = exchangeRoot(r);
  expect(reportRoot).toBe("c_000001");
  r.exchanges.items.push(
    { id: x.id, reportRoot, state: "resolved", wake: true } as ExchangeItem,
    { id: "x_two", reportRoot, state: "sent", wake: true } as ExchangeItem,
  );
  const target = () => deskAudience(r, "s", "c_000002", false);
  // Another branch is still open: the answer is the user's all the same.
  expect(target()).toEqual({ audience: "user", reportRoot });
  expect(deskAudience(r, "s", "c_000003", false).audience).toBe("user");
  const branch = r.exchanges.items.at(-1) as ExchangeItem;
  branch.state = "resolved";
  expect(target()).toEqual({ audience: "user", reportRoot });
  expect(deskAudience(r, "s", "c_000002", true).audience).toBe("user");
  expect(deskAudience(r, "team", "c_000002", false).audience).toBe("internal");
  expect(deskAudience(JSON.parse(JSON.stringify(r)), "s", "c_000002", false)).toEqual(target());
});

test("a real choice remains visible once and disappears when settled", () => {
  const choice = {
    id: "c_000001",
    kind: "agent",
    audience: "internal",
    choice: { state: "open" },
  } as PublicEntry;
  expect(unreadSummary([choice], read).count).toBe(1);
  expect(peerFold(choice)).toBeNull();
  expect(
    unreadSummary([{ ...choice, choice: { state: "closed" } } as PublicEntry], read).count,
  ).toBe(0);
});
