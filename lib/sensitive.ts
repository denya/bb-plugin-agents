// What a note may not hold (PRINCIPLES 11): document numbers, addresses,
// health or bank data, and secrets. Patterns match English, Spanish and Russian
// input: notes are the user's words, whatever language they write in.
// Exception (): an agent the user switched `healthNotes` on for may
// keep health facts in its own notes; callers pass { allowHealth: true } for the
// refusal only. Sync still uses the full check, so such a note stays local-only
// and never reaches shared memory or any outside service.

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

/**
 * Returns the name of the first pattern that matches, or null. allowHealth
 * skips only the health pattern; every other kind still counts.
 */
export function sensitiveKind(
  text: string,
  opts: { allowHealth?: boolean | undefined } = {},
): string | null {
  for (const [name, re] of PATTERNS) {
    if (opts.allowHealth && name === "health") continue;
    if (re.test(text)) return name;
  }
  // A long mixed-case token with a digit, after links and UUIDs are removed.
  const stripped = text.replace(URL, " ").replace(UUID, " ");
  for (const m of stripped.matchAll(/[A-Za-z0-9_-]{32,}/g)) {
    const t = m[0];
    if (/[a-z]/.test(t) && /[A-Z]/.test(t) && /\d/.test(t)) return "token";
  }
  return null;
}
