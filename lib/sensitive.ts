// What a note may not hold (PRINCIPLES 11): document numbers, addresses,
// health or bank data, and secrets. Patterns match English, Spanish and Russian
// input: notes are the user's words, whatever language they write in.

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
  // A street word next to a house number, either order, or a postal-code line.
  [
    "address",
    /(?<!\p{L})(street|st\.|avenue|ave\.|road|rd\.|lane|calle|c\/|avda\.?|avenida|plaza|pza\.|paseo|carrer|passeig|ronda|travesía|улица|ул\.|проспект|пр-т|переулок|пер\.|шоссе|бульвар)(?!\p{L})[^\n\d]{0,40}\d{1,4}|(?<!\d)\d{1,4}\s*,?\s*(?:[\p{L}.'-]+\s+){0,3}(street|avenue|road|lane)(?!\p{L})|(?<!\p{L})(кв\.|квартира|piso|puerta|apt\.|apartment)\s*\d|(?<!\p{L})(c\.?p\.?|zip|postcode|индекс)\s*:?\s*\d{5,6}(?!\d)/iu,
  ],
  [
    "health",
    /(?<!\p{L})(diagnos\p{L}*|medication\p{L}*|prescri\p{L}*|allerg\p{L}*|antidepressant\p{L}*|insulin|chemotherapy|pregnan\p{L}*|diabet\p{L}*|cancer|tumou?r|hiv|depression|anxiety disorder|adhd|surgery|blood pressure|diagnóstico|medicación|medicamento\p{L}*|receta médica|alergi\p{L}*|embarazad\p{L}*|cáncer|depresión|cirugía|диагноз\p{L}*|лекарств\p{L}*|антидепрессант\p{L}*|аллерги\p{L}*|беременн\p{L}*|диабет\p{L}*|онколог\p{L}*|депресси\p{L}*|вич|инсулин\p{L}*|химиотерапи\p{L}*|операци[яиюей] на|давлени[ея] \d)(?!\p{L})|\b\d+(?:[.,]\d+)?\s?(mg|мг)(?!\p{L})/iu,
  ],
];

/** Returns the name of the first pattern that matches, or null. */
export function sensitiveKind(text: string): string | null {
  for (const [name, re] of PATTERNS) if (re.test(text)) return name;
  // A long mixed-case token with a digit, after links and UUIDs are removed.
  const stripped = text.replace(URL, " ").replace(UUID, " ");
  for (const m of stripped.matchAll(/[A-Za-z0-9_-]{32,}/g)) {
    const t = m[0];
    if (/[a-z]/.test(t) && /[A-Z]/.test(t) && /\d/.test(t)) return "token";
  }
  return null;
}
