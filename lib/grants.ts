// AGT-268 (owner 02.12, Architect's design decisions 6–7): an `authorised` item
// matters only when it names one of the three bans; everything else is technical
// work, which needs no approval and passes as information in the brief.

export type Grant = "people" | "publish" | "destroy";

// Security's verdict on 0.5.9 (high): Cyrillic stems start at a word boundary (\b in
// JavaScript sees ASCII letters only), so «переотправка» is not «отправь».
// Security's review of 0.5.9 (high): an action that reaches someone, not a bare verb
// («write tests», «translate», «clear the cache» are technical work).
// Payments and orders commit the user to a third party: they need the user's yes too.
const PEOPLE =
  /\b(pay|payment|purchase|checkout|place (the |an )?order|buy|wire|transfer money|send|reply to|forward|tweet|invite|dm|sms|cancel (the |a )?(meeting|event|call|appointment))\b|\b(e-?mail|email|message|write to|text|reply to|call|share [^.]{0,40} with)\s+(the |a )?(\p{Lu}\p{Ll}|client|customer|landlord|school|teacher|them|\w+@)|(?<![\p{L}\p{N}_])(оплат|заплат|купи|закаж|оформи заказ|переведи деньги|отправ|перешл|переслат|позвон|пригласи|отмени (встреч|звон|запис)|(напиши|ответь|сообщи)\s+(\p{Lu}\p{Ll}|клиент|ему|ей|им|школ|учител)|в\s+(telegram|телеграм|whatsapp|ватсап|почту))/u;
const PUBLISH =
  /\b(publish|make (\w+ ){0,3}public|public gist|gist create|npm publish|post (a |the )?tweet)\b|(?<![\p{L}\p{N}_])(опубликова|опубликуй|публику|публиковать|выложи в открыт|сделай [\p{L} ]{0,20}публичн)/iu;
const DESTROY =
  /\b(delete|erase|wipe|purge|destroy|drop (the )?table|truncate)\b|(?<![\p{L}\p{N}_])(удали|удалить|стереть|сотри|снеси)/iu;

/** Every ban an authorised item names ([]: technical work). */
/** UI work that names an action without doing it («payment form UI», «send button styling»). */
const UI_WORK =
  /\b(ui|ux|button|form|component|screen|layout|styling|style|icon|label|copy|text field|mockup|design)\b|(кнопк|форм[ау]|экран|макет|стил|иконк)/iu;
/** Removing someone from a group or chat reaches them (not «remove stale entries from the chat cache»). */
const REMOVE_PERSON =
  /\bremove\s+(\p{Lu}\p{Ll}+|(the |a |that |this )?(user|member|person|participant|guest|admin)s?|them|\S+@\S+)\b[^.]{0,40}\bfrom (the |a |our )?(group|chat|channel|team)\b|(удали|исключи)\s+(\p{Lu}\p{Ll}+|участник\p{L}*|пользовател\p{L}*|его|её|их)[\p{L} ]{0,30}из (группы|чата|канала)/u;
/**
 * Security's delta review of 780181ae (medium): someone the item names as the one it
 * reaches — UI words («the design», «макет») do not cancel a send that has one.
 */
const ADDRESSEE =
  /\b(to|with|for)\s+(the |a |my |our )?(\p{Lu}\p{Ll}+|client|customer|landlord|school|teacher|them|\S+@\S+)|\b(send|email|e-mail|message|text|reply to|forward|dm|write to|call)\s+(\p{Lu}\p{Ll}+|the client|the customer|\S+@\S+)|(отправь|напиши|ответь|сообщи|перешли|пошли)\s+(\p{L}+\s+){0,2}?(\p{Lu}\p{Ll}+|клиент\p{L}*|ему|ей|им)|на (письмо|сообщение)\s+\p{Lu}\p{Ll}+/u;
/** A letter or a message as the thing to write («напиши письмо Анне», "write an email"). */
const LETTER =
  /\b(write|draft and send|send)\s+(an? |the )?(e-?mail|letter|message|reply)\b|(напиши|ответь на|отправь)\s+(письмо|сообщение|ответ)/iu;

/**
 * Security's verdict on 04a71134 (medium): a negated action is not granted («draft a
 * reply, do not send», «ничего не отправляй», «без удаления»): the negation and the
 * word after it are dropped before the bans are read.
 */
const NEGATED =
  /(?:\b(do\s+not|don['’]?t|never|not|no(\s+need)?|nothing|without)(?:\s*,?\s*(?:under\s+any\s+circumstances|in\s+any\s+case|ever|at\s+all|actually|really|yet|just)\s*,?)?\s+((the|a|an|any|to|be)\s+)?[\p{L}-]+|(?<![\p{L}\p{N}_])(не\s+(надо|нужно|стоит|следует|можно|могу|будем)|не|без|нельзя)(?:\s*,?\s*(?:ни\s+в\s+коем\s+случае|никогда|пока)\s*,?)?\s+([\p{L}-]+))(?:\s+(?:or|nor|или|ни)\s+[\p{L}-]+)*/giu;

/** Security's verdict on 59dc8f52 (low, R1): a send to someone named is a send, UI or not. */
const SENT_TO =
  /\b(send|e-?mail|forward|reply|message|text)\b[^.]{0,60}\bto\s+(the\s+)?(\p{Lu}\p{Ll}|client|customer|\S+@)|(?<![\p{L}\p{N}_])(отправ|перешл|напиш)[\p{L}]*[^.]{0,60}(клиент|\p{Lu}\p{Ll})/u;

/**
 * Security's verdict on bfe345ef (medium): a draft is not a send («Draft a reply to
 * Ana», «подготовь черновик письма Анне»); the drafted thing is dropped before reading.
 */
const DRAFTED =
  /\b(draft|prepare|compose)\s+(an?\s+|the\s+)?(reply|response|answer|letter|e-?mail|message|note)(\s+to\s+[\p{L}@.-]+)?|(?<![\p{L}\p{N}_])(подготовь|набросай|сделай)\s+(черновик\p{L}*\s+)?(ответ\p{L}*|письм\p{L}*|сообщени\p{L}*)(\s+[\p{L}]+)?/giu;

export function grantsOfItem(text: string): Grant[] {
  const t = text.normalize("NFC").replace(DRAFTED, " ").replace(NEGATED, " ");
  const out: Grant[] = [];
  if (REMOVE_PERSON.test(t)) out.push("people");
  // Names need their capital letter; verbs match in any case.
  const verb = PEOPLE.test(t) || PEOPLE.test(t.toLowerCase());
  const reaches = ADDRESSEE.test(t) || SENT_TO.test(t);
  if (
    ((verb && (!UI_WORK.test(t) || reaches)) || (LETTER.test(t) && reaches)) &&
    !out.includes("people")
  )
    out.push("people");
  if (PUBLISH.test(t)) out.push("publish");
  if (DESTROY.test(t)) out.push("destroy");
  return out;
}

/** The first ban an item names (null: technical work). */
export function grantOfItem(text: string): Grant | null {
  return grantsOfItem(text)[0] ?? null;
}

/** The ban classes a list of authorised items grants. */
export function grantsOfItems(items: readonly string[]): Grant[] {
  const out = new Set<Grant>();
  for (const a of items) {
    for (const g of grantsOfItem(a)) out.add(g);
  }
  return [...out];
}

/** Only the items that name a ban; technical items need no approval. */
export const banItems = (items: readonly string[] | undefined): string[] =>
  (items ?? []).filter((a) => a.trim() && grantOfItem(a) !== null);
