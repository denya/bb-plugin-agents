// The language of a chat, from what the user writes. Pure, no I/O.

export function detectLanguage(text: string): string {
  if (/[а-яё]/i.test(text)) return "Russian";
  if (/[ñ¿¡]|\b(que|para|por|una|los|las|del|está|hola|gracias)\b/i.test(text)) return "Spanish";
  return "English";
}

/**
 * The language of a conversation: the majority over the user's recent messages
 * that have letters, so a short Latin word ("BudgetApp redot") or a bare screenshot
 * does not switch it. A tie goes to the latest decisive message. Without any
 * text, the fallback text decides.
 */
export function conversationLanguage(texts: readonly string[], fallback: string): string {
  const counts = new Map<string, number>();
  let latest = "";
  for (const t of texts) {
    if (!/\p{L}{2,}/u.test(t)) continue;
    const lang = detectLanguage(t);
    counts.set(lang, (counts.get(lang) ?? 0) + 1);
    latest = lang;
  }
  if (!counts.size) return detectLanguage(fallback);
  let best = latest;
  for (const [lang, n] of counts) if (n > (counts.get(best) ?? 0)) best = lang;
  return best;
}
