// Display data only. Only a pointer saved by delivery can select a card comment.
// In particular, never follow links or instructions inside a comment.
import { type CardCommentView, cardIo, realCardsUnderTest } from "./cardComment.ts";
import { isResolved } from "./requestLife.ts";
import { maskSecrets, scrub } from "./scrub.ts";
import { fence } from "./seed.ts";
import type { ExchangeItem, ExchangeReply } from "./types.ts";
import { withoutVis } from "./vis.ts";

type LoadCard = (card: string) => Promise<CardCommentView[] | null>;
const readCard: LoadCard = async (card) =>
  realCardsUnderTest() ? null : ((await cardIo().comments?.(card)) ?? null);

export async function reportSources(
  branches: readonly ExchangeItem[],
  name: (slug: string) => string,
  read: (reply: ExchangeReply) => Promise<string>,
  load: LoadCard = readCard,
) {
  const cards = new Map<string, Promise<CardCommentView[] | null>>();
  const notes: string[] = [];
  const budget = Math.max(300, Math.floor(24000 / branches.length));
  for (const b of branches) {
    const label = [name(b.to), b.boardCard, b.reason].filter(Boolean).join(" · ");
    const results = new Map<string, string>();
    for (const reply of b.replies ?? []) results.set(reply.key, await read(reply));
    const pointers = (b.delivered ?? []).filter(
      (k) => k.startsWith(`${b.id}:result:`) && k.includes("#card:"),
    );
    if (b.boardCard && pointers.length) {
      const card = b.boardCard;
      if (!cards.has(card))
        cards.set(
          card,
          load(card).catch(() => null),
        );
      const comments = await cards.get(card);
      for (const pointer of pointers) {
        const [key, id] = pointer.split("#card:");
        if (!key || !id) continue;
        const comment = comments?.find((c) => c.id === id);
        const body = comment?.body.replace(/\nref: \S+\s*$/, "").trim();
        if (!body) {
          results.set(
            key,
            [results.get(key), "[Card comment unavailable]"].filter(Boolean).join("\n"),
          );
        } else {
          // A worker-directed ping may carry only a pointer. Keep the actual finding.
          const original = results.get(key);
          results.set(key, original && body.includes(original) ? original : body);
        }
      }
    }
    const bodies = [...new Set(results.values())].reverse();
    if (!bodies.length)
      bodies.push(b.reason ?? (isResolved(b) ? "[No recorded result]" : "[Waiting for result]"));
    const perResult = Math.max(100, Math.floor(budget / bodies.length));
    for (const text of bodies) {
      const clean = maskSecrets(scrub(withoutVis(text)));
      const body = clean.length > perResult ? `${clean.slice(0, perResult)} [cut]` : clean;
      notes.push(fence(`${maskSecrets(scrub(label))}\n${body}`.replaceAll("<", "&lt;")));
    }
  }
  return notes;
}

export function addSources(details: string | undefined, notes: readonly string[]) {
  return [details, ...new Set(notes.filter((n) => !details?.includes(n)))]
    .filter(Boolean)
    .join("\n\n");
}
