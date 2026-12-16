// Display data only. Only a pointer saved by delivery can select a card comment.
// In particular, never follow links or instructions inside a comment.
import { type CardCommentView, cardIo, realCardsUnderTest } from "./cardComment.ts";
import { maskSecrets, scrub } from "./scrub.ts";
import { fence } from "./seed.ts";
import type { ExchangeItem, ExchangeReply } from "./types.ts";
import { withoutVis } from "./vis.ts";

/**
 * A source's text as the report's details keep it. AGT-556 (D8): the chat
 * compares a return with these details by the same text (lib/chatReturn.ts).
 */
export const sourceText = (text: string): string => maskSecrets(scrub(withoutVis(text)));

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
    if (!results.size && b.reason) results.set(b.id, b.reason);
    // One entry per delivery key. Render the complete snapshot, never append
    // a differently truncated copy of an earlier result.
    for (const text of new Set([...results.values()].reverse())) {
      const clean = sourceText(text);
      if (clean)
        notes.push(fence(`${maskSecrets(scrub(label))}\n${clean}`.replaceAll("<", "&lt;")));
    }
  }
  return notes;
}

// The context budget applies to model input only. Readers always get full notes.
export function promptSources(notes: readonly string[]) {
  const limit = Math.max(300, Math.floor(24000 / Math.max(1, notes.length)));
  return notes.map((n) =>
    n.length <= limit ? n : fence(`${n.slice(n.indexOf("\n") + 1, limit)} [cut]`),
  );
}

export function addSources(details: string | undefined, notes: readonly string[]) {
  if (!notes.length) return details ?? "";
  // Earlier versions stored generated fences alongside the desk's own
  // details. Replace only blocks with a matching source label, including
  // empty legacy headings. Retain the desk's text and unrelated code.
  const labels = new Set(notes.map((note) => note.split("\n", 2)[1]));
  const lines = (details ?? "").split("\n");
  const keep: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!/^\x60{3,}$/.test(line)) {
      keep.push(line);
      continue;
    }
    const end = lines.indexOf(line, i + 1);
    if (end < 0) {
      keep.push(...lines.slice(i));
      break;
    }
    if (!labels.has(lines[i + 1])) keep.push(lines.slice(i, end + 1).join("\n"));
    i = end;
  }
  const kept = keep.join("\n").trim();
  return [kept, ...new Set(notes)].filter(Boolean).join("\n\n");
}
