// Tests only: three agents that ask each other, with a fake board (never the real one).
import { setCardIo } from "./cardComment.ts";
import { setReturnScheduler } from "./exchange.ts";
import { fakeRuntime } from "./fakes.ts";
import { newAgentJson } from "./store.ts";
import type { UserEntry } from "./types.ts";

export const CARD = "EX-1";
type Rt = Awaited<ReturnType<typeof fakeRuntime>>["rt"];
export const A = "sandbox-a";
export const B = "sandbox-b";
export const C = "sandbox-c";

/** Agents A, B and C, a fake board, no worker slots, chatSend reduced to an append. */
export async function handoffWorld() {
  const { rt, store, root } = await fakeRuntime(
    {},
    {
      providers: {
        list: async () => [],
        models: async () => ({
          models: [{ id: "w", model: "w", displayName: "W", isDefault: true }],
          modelLoadError: null,
        }),
      },
    },
  );
  rt.settings.maxWorkers = 0;
  for (const slug of [A, B, C])
    await store.create(
      newAgentJson({ slug, name: slug.replace("sandbox-", "Sandbox ").toUpperCase() }),
      "",
    );
  setReturnScheduler(() => undefined);
  const comments: string[] = [];
  setCardIo({
    known: async () => true,
    comment: async (_key, body) => {
      comments.push(body);
      return { ok: true, detail: "", id: `comment-${comments.length}` };
    },
  });
  rt.chatSend = (async (slug: string, input: Parameters<Rt["chatSend"]>[1]) =>
    store.append(slug, {
      kind: "user",
      text: input.text,
      clientKey: input.clientKey,
      sender: input.sender,
      replyTo: null,
      attachments: [],
      delivery: "sent",
      queuedMessageId: null,
      messageSequence: 1,
      intentSeq: null,
      stateRange: null,
      historyFor: null,
      tasksHash: null,
    })) as unknown as Rt["chatSend"];
  return { rt, store, root, comments };
}

export const work = {
  title: "Example",
  brief: "",
  kind: "other",
  where: { mode: "scratch" },
} as const;

type World = Awaited<ReturnType<typeof handoffWorld>>;

/** The asked agent's turn on the newest request it got. */
export function receive({ store }: Pick<World, "store">, slug = B): UserEntry {
  const entry = store.view(slug).at(-1) as UserEntry;
  store.require(slug).agent.frontDesk.turnEntryId = entry.id;
  return entry;
}
