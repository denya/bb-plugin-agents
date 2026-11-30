// What a note may not hold, and what it may hold but never sends (PRINCIPLES
// 11). Refused: secrets and the numbers that identify money or a document
// (passwords, tokens, card and account numbers, document numbers). Kept on
// this machine: a note that looks like an address or a health fact is saved
// like any other, and is never copied to shared memory. Patterns match
// English, Spanish and Russian input: notes are the user's words, whatever
// language they write in.

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const URL = /https?:\/\/\S+/gi;

const PATTERNS: Array<[string, RegExp]> = [
  ["iban", /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/],
  ["card", /(?<!\d)\d{13,19}(?!\d)|\b\d{4}([ -])\d{4}\1\d{4}\1\d{1,7}\b/],
  ["dni/nie", /\b[XYZ]?\d{7,8}[A-Z]\b/],
  ["passport", /\b[A-Z]{1,2}\d{6,9}\b/],
  // \b does not see Cyrillic letters; Unicode look-arounds do.
  ["password", /(?<!\p{L})(password|пароль|contraseña)(?!\p{L})\s*[:=]?\s*\S+/iu],
  [
    "token-prefix",
    /\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[abp]-[A-Za-z0-9-]{8,}|AKIA[A-Z0-9]{16})/,
  ],
  ["jwt", /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]*/],
  ["bearer", /\bBearer\s+\S{20,}/],
  // A street word, a capitalised name and a house number ("Calle Mallorca 245",
  // "ул. Ленина, д. 5"), or the reverse ("221 Baker Street"); a flat or a
  // postal code with its number.
  [
    "address",
    /(?<!\p{L})(?:[Ss]treet|St\.|[Aa]venue|Ave\.|[Rr]oad|Rd\.|[Ll]ane|[Cc]alle|C\/|[Aa]vda\.?|[Aa]venida|[Pp]laza|[Pp]za\.|[Pp]aseo|[Cc]arrer|[Pp]asseig|[Rr]onda|[Tt]ravesía|[Уу]лица|ул\.|[Пп]роспект|пр-т|[Пп]ереулок|пер\.|[Шш]оссе|[Бб]ульвар)\s+(?:(?:de|del|de la|dels|d'|la)\s*)?(?:\p{Lu}[\p{L}'.-]*\s*){1,4},?\s*(?:(?:д\.|дом|no\.|nº|n\.º)\s*)?\d{1,3}[A-Za-z]?(?!\d)|(?<!\d)\d{1,4}\s+(?:\p{Lu}[\p{L}'.-]*\s+){1,3}(?:Street|Avenue|Road|Lane|St\.|Ave\.|Rd\.)(?!\p{L})|(?<!\p{L})(?:кв\.|квартира|apt\.|apartment)\s*\d|(?<!\p{L})(?:C\.P\.|CP|c\.p\.|cp|ZIP|[Zz]ip|[Pp]ostcode|[Ии]ндекс)\s*:?\s*\d{5,6}(?!\d)/u,
  ],
  [
    "health",
    /(?<!\p{L})(diagnosis|diagnosed|medication\p{L}*|prescription\p{L}*|allerg\p{L}*|antidepressant\p{L}*|insulin|chemotherapy|pregnan\p{L}*|diabet\p{L}*|cancer|tumou?r|hiv|depression|anxiety disorder|adhd|surgery|blood pressure|diagnóstico|medicación|medicamento\p{L}*|receta médica|alergi\p{L}*|embarazad\p{L}*|cáncer|depresión|cirugía|диагноз\p{L}*|лекарств\p{L}*|антидепрессант\p{L}*|аллерги\p{L}*|беременн\p{L}*|диабет\p{L}*|онколог\p{L}*|депресси\p{L}*|вич|инсулин\p{L}*|химиотерапи\p{L}*|операци[яиюей] на|давлени[ея] \d)(?!\p{L})|\b\d+(?:[.,]\d+)?\s?(mg|мг)(?!\p{L})/iu,
  ],
];

/** Kinds a note may hold: they only keep it off shared memory. */
const KEPT_LOCAL: ReadonlySet<string> = new Set(["address", "health"]);

/** A long mixed-case token with a digit, after links and UUIDs are removed. */
function looksLikeToken(text: string): boolean {
  const stripped = text.replace(URL, " ").replace(UUID, " ");
  for (const m of stripped.matchAll(/[A-Za-z0-9_-]{32,}/g)) {
    const t = m[0];
    if (/[a-z]/.test(t) && /[A-Z]/.test(t) && /\d/.test(t)) return true;
  }
  return false;
}

/**
 * Why a note is refused, or null: the name of the first secret or number
 * pattern that matches. An address or a health fact never refuses a note, but
 * a note that also holds a secret is still refused.
 */
export function refusedKind(text: string): string | null {
  for (const [name, re] of PATTERNS) {
    if (!KEPT_LOCAL.has(name) && re.test(text)) return name;
  }
  return looksLikeToken(text) ? "token" : null;
}

/**
 * Why a note stays on this machine, or null: the name of the first pattern of
 * any kind that matches. Wider than refusedKind on purpose: whatever looks
 * sensitive is never copied to shared memory.
 */
export function sensitiveKind(text: string): string | null {
  for (const [name, re] of PATTERNS) {
    if (re.test(text)) return name;
  }
  return looksLikeToken(text) ? "token" : null;
}
