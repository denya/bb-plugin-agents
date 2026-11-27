// What never goes to Hindsight (spec v3 8.5): numbers and secrets in a note.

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

export const looksSensitive = (text: string): boolean => sensitiveKind(text) !== null;
