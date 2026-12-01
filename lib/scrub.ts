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
  /t_[a-z0-9]{6}|thr_[a-z0-9]+|att_[a-z0-9]+|ck_[a-z0-9]+|src:|env_|proj_/;

const NOTE_REF = /\bn_[a-z0-9]{6}\b/g;

export function scrub(
  text: string,
  titleOf: (ref: string) => string | null = () => null,
  isNote: (id: string) => boolean = () => false,
): string {
  let out = text.replace(TASK_REF, (ref) => {
    const title = titleOf(ref);
    return title ? `«${title}»` : "";
  });
  // Only ids of this agent's existing notes; ordinary words stay.
  out = out.replace(NOTE_REF, (id) => (isNote(id) ? "" : id));
  for (const pattern of INTERNAL) out = out.replace(pattern, "");
  // Tidy what removal leaves behind: empty brackets, doubled spaces.
  return out
    .replace(/\(\s*(ref)?\s*\)/g, "")
    .replace(/\[\s*\]/g, "")
    .replace(/(\S)[ \t]{2,}(?=\S)/g, "$1 ")
    .replace(/ +([,.;:!?])/g, "$1")
    .trim();
}

/** B-170: token shapes that never reach a chat or an agent's tool result in full. */
const SECRET_SHAPES: RegExp[] = [
  /\bops_[A-Za-z0-9_-]{20,}/g, // 1Password service account
  /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bsk-(ant-|proj-)?[A-Za-z0-9_-]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];

/** Masks token-shaped secrets, keeping a short prefix so the reader knows what it was. */
export function maskSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_SHAPES) out = out.replace(re, (m) => `${m.slice(0, 6)}…[hidden]`);
  return out;
}
