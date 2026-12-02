// AGT-268 (owner 02.12, Architect's design decisions 6–7): an `authorised` item
// matters only when it names one of the three bans; everything else is technical
// work, which needs no approval and passes as information in the brief.

export type Grant = "people" | "publish" | "destroy";

// Payments and orders commit the user to a third party: they need the user's yes too.
const PEOPLE =
  /\b(pay|payment|purchase|checkout|order|buy|transfer|send|reply|forward|message|e-?mail|mail|post|tweet|call|invite|share|comment|dm|sms|whatsapp|telegram)\w*|(оплат|заплат|купи|закаж|оформи заказ|перевед|отправ|написа|ответ|перешл|переслат|сообщени|письм|позвон|пригла|поделит|опубликуй пост|в\s+(telegram|телеграм|whatsapp|ватсап|почту))/iu;
const PUBLISH =
  /\b(publish|public|gist|release to npm|npm publish)\w*|(опубликова|опубликуй|публичн)/iu;
const DESTROY =
  /\b(delete|remove|erase|wipe|purge|destroy|drop|truncate)\w*|(удал|стере|стира|очист|снес)/iu;

/** Which ban an authorised item names (null: technical work). */
export function grantOfItem(text: string): Grant | null {
  const t = text.normalize("NFC");
  if (DESTROY.test(t)) return "destroy";
  if (PUBLISH.test(t)) return "publish";
  if (PEOPLE.test(t)) return "people";
  return null;
}

/** The ban classes a list of authorised items grants. */
export function grantsOfItems(items: readonly string[]): Grant[] {
  const out = new Set<Grant>();
  for (const a of items) {
    const g = grantOfItem(a);
    if (g) out.add(g);
  }
  return [...out];
}

/** Only the items that name a ban; technical items need no approval. */
export const banItems = (items: readonly string[] | undefined): string[] =>
  (items ?? []).filter((a) => a.trim() && grantOfItem(a) !== null);
