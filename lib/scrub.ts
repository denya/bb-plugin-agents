// Removes internal identifiers from any text that is shown.

const TASK_REF = /\bt_[a-z0-9]{6}\b/g;
const INTERNAL: RegExp[] = [
  /\bthr_[a-z0-9]+\b/g,
  /\bc_[0-9]{6}\b/g,
  /\batt_[a-z0-9]+\b/g,
  /\bck_[a-z0-9]+\b/g,
  /src:[^\s)\]»"'`,;]+/g,
  /\benv_[a-z0-9]+\b/g,
  /\bproj_[a-z0-9]+\b/g,
  /\brt_[a-z0-9]{8}\b/g,
  /\brr_[a-z0-9]{8}\b/g,
];

/** Internal ids: nothing the plugin publishes may match it. */
export const PUBLIC_ID_PATTERN =
  /t_[a-z0-9]{6}|thr_[a-z0-9]+|att_[a-z0-9]+|ck_[a-z0-9]+|src:|env_|proj_|\b[0-7][0-9A-HJKMNP-TV-Z]{25}\b/;

/**
 * AGT-462 (D-085): BB's 26-character ids (card comments, tasks, events). Not inside a
 * path, URL or longer word, so links and file names keep working.
 */
const ULID = /(?<![\w/=.\-:#@])[0-7][0-9A-HJKMNP-TV-Z]{25}(?![\w/=-]|\.\w)/g;
/** A thread mention (and its message) is removed whole, not left as a dangling `@thread:`. */
const THREAD_MENTION = /@thread:(?:thr_[a-z0-9]+)?(?:#msg=\d+)?/g;

function dropUlids(text: string): string {
  if (!/[0-7][0-9A-HJKMNP-TV-Z]{25}/.test(text)) return text;
  return (
    text
      // U+E000 marks where an id was, so the tidy-up touches only those places.
      .replace(ULID, "\uE000")
      // Words that only pointed at the id go with it: «на него ссылается X», "referenced by X".
      .replace(
        /(?:[ \t]*,)?[ \t]*(?<!\p{L})(?:(?:на[ \t]+(?:него|неё|нее|них)[ \t]+)?ссыла(?:ется|ются|лся|лась|лось)(?:[ \t]+на)?|referenced[ \t]+by|refers?[ \t]+to|see|comment|комментари[йяи]|ref)[ \t]*:?[ \t]*(?=\uE000)/giu,
        "",
      )
      // Brackets that held only ids.
      .replace(/[ \t]*\([ \t]*(?:\uE000[ \t,;]*)+\)/g, "")
      // A list separator next to an id.
      .replace(/[ \t]*[,;][ \t]*\uE000(?=[ \t]*(?:[)\],;.]|$))/gm, "")
      .replace(/\uE000[ \t]*[,;][ \t]*/g, "")
      // At the start of a line (or list item): keep the marker and indentation.
      .replace(/(^|\n)([ \t]*(?:[-*+][ \t]+|\d+[.)][ \t]+)?)\uE000[ \t]*/g, "$1$2")
      .replace(/[ \t]*\uE000/g, "")
  );
}

/** Where an id was removed: the tidy-up touches only these places (AGT-579: code keeps its `()`). */
const GAP = "\uE001";

/** What a removal leaves behind: brackets that held only ids, doubled spaces, a space before a full stop. */
const closeGaps = (text: string): string =>
  text
    .replace(/\([ \t]*(?:ref[ \t]*)?(?:\uE001[ \t,;]*)+\)|\[[ \t]*(?:\uE001[ \t,;]*)+\]/g, GAP)
    .replace(/\uE001(?:[ \t]*\uE001)+/g, GAP)
    .replace(/(^|\n)([ \t]*)\uE001[ \t]*/g, "$1$2")
    .replace(/[ \t]*\uE001(?=[ \t]*(?:[,.;:!?]|$))[ \t]*/gm, "")
    .replace(/([ \t])\uE001[ \t]+/g, "$1")
    .replace(/\uE001/g, "");

const NOTE_REF = /\bn_[a-z0-9]{6}\b/g;

export function scrub(
  text: string,
  titleOf: (ref: string) => string | null = () => null,
  isNote: (id: string) => boolean = () => false,
): string {
  let out = dropUlids(text.replace(THREAD_MENTION, GAP)).replace(TASK_REF, (ref) => {
    const title = titleOf(ref);
    return title ? `«${title}»` : GAP;
  });
  // Only ids of this agent's existing notes; ordinary words stay.
  out = out.replace(NOTE_REF, (id) => (isNote(id) ? GAP : id));
  for (const pattern of INTERNAL) out = out.replace(pattern, GAP);
  return closeGaps(out).trim();
}

/** B-170: token shapes that never reach a chat or an agent's tool result in full. */
const SECRET_SHAPES: RegExp[] = [
  /\bops_[A-Za-z0-9_-]{20,}/g, // 1Password service account
  /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bsk-(ant-|proj-)?[A-Za-z0-9_-]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  // Security's review of 0.5.0: Google, Stripe, JWT and Slack app tokens, and key=value secrets.
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\b(sk|rk|pk)_(live|test)_[A-Za-z0-9]{16,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\bxapp-[A-Za-z0-9-]{10,}/g,
  // The value only, and not one of the shapes above (they keep their own prefix).
  /(?<=\b(?:password|passwd|pwd|secret|token|api[_-]?key)[ \t]{0,8}[=:][ \t]{0,8})(?!ops_|gh[pousr]_|github_pat_|sk-|xox|AKIA|AIza|eyJ|xapp-|(?:sk|rk|pk)_(?:live|test)_)\S{4,}/gi,
];

/**
 * Text folded for phrase and place checks: NFKC, lower case, look-alike Cyrillic
 * letters as Latin, slash look-alikes as /, hyphens as spaces, no spaces around
 * . and /, one / at a time (Security's review of 0.5.0).
 */
export function foldLookalikes(text: string): string {
  const map: Record<string, string> = {
    а: "a",
    с: "c",
    е: "e",
    о: "o",
    р: "p",
    х: "x",
    у: "y",
    к: "k",
    і: "i",
    ј: "j",
    ѕ: "s",
    ԁ: "d",
    һ: "h",
    ӏ: "l",
  };
  return text
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[асеорхукіјѕԁһӏ]/g, (c) => map[c] ?? c)
    .replace(/[\u2215\u2044\u29f8]/g, "/")
    .replace(/[\u2010-\u2015\u2212_-]/g, " ")
    .replace(/\s*([./])\s*/g, "$1")
    .replace(/\/+/g, "/");
}

/** Masks token-shaped secrets, keeping a short prefix so the reader knows what it was. */
/** A `::task{…}` card line as plain text («AGT-12 · title»), for a push or one-line preview. */
export function plainTaskMentions(text: string): string {
  return text.replace(/::task\{([^}\n]*)\}/g, (raw, body: string) => {
    const key = /\bkey=["']([A-Za-z][A-Za-z0-9]*-\d+)["']/.exec(body)?.[1];
    const title = /\btitle=(?:"([^"\n]*)"|'([^'\n]*)')/.exec(body);
    if (!key) return raw;
    const name = (title?.[1] ?? title?.[2] ?? "").trim();
    return name ? `${key.toUpperCase()} · ${name}` : key.toUpperCase();
  });
}

export function maskSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_SHAPES) out = out.replace(re, (m) => `${m.slice(0, 6)}…[hidden]`);
  return out;
}
