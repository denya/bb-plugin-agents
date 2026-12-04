import { cardIo, cardKey } from "./cardComment.ts";
import type { Runtime } from "./runtime.ts";
import { maskSecrets, scrub } from "./scrub.ts";
import type { Task } from "./types.ts";

function titlePart(text: string, limit: number): string {
  const clean = maskSecrets(scrub(text))
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const chars = Array.from(clean);
  return chars.length > limit
    ? `${chars
        .slice(0, limit - 1)
        .join("")
        .trimEnd()}…`
    : clean;
}

/** Changes the BB title of this work, leaving its task, matter and result routing intact. */
export async function showWorkCard(rt: Runtime, slug: string, task: Task, value: string) {
  const key = cardKey(value);
  if (!key) throw new Error("Name a BB Tasks card by its key.");
  const threadId = task.threadId;
  if (!threadId || task.route || task.state === "closed" || task.matter?.closedAt)
    throw new Error("This work has no active worker thread.");
  const card = await cardIo().preview?.(key);
  if (!card || card.key !== key) throw new Error(`Card ${key} could not be read.`);
  const topic = titlePart(task.matter?.title || rt.store.require(slug).agent.name, 32);
  const title = [topic, key, titlePart(card.title, 52)].filter(Boolean).join(" · ");
  if ((await rt.sdk.threads.get({ threadId })).title !== title)
    await rt.sdk.threads.update({ threadId, title });
  return title;
}
