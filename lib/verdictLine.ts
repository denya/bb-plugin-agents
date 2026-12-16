// The `VERDICT:` line of a worker's or an agent's text: what it states, and the
// text as the chat shows it, without that line (AGT-556). Pure, no Node imports:
// the page uses it; lib/cardComment.ts builds the card comment from the same rules.

export const VERDICTS = ["ok", "changes", "blocked", "question", "info"] as const;
export type Verdict = (typeof VERDICTS)[number];

// AGT-333 (CTO spec 03.12): reviewers write «VERDICT: NOT OK — …», «Verdict: OK (0C/0H)»,
// put the line under a heading, or give no verdict and list a critical finding. The
// parser reads what they write; a blocker never becomes a routine note.

/** A word ends here: the end, a space or punctuation (works for Cyrillic too). */
const END = String.raw`(?=$|[\s,.;!?*_)])`;
const WORDS: Array<[RegExp, Verdict]> = [
  [
    new RegExp(
      String.raw`^(not\s+ok|nok|no-go|no\s+go|fail\S*|block\S*|reject\S*|critical|не\s+ок|не\s+ok|блок\S*)${END}`,
    ),
    "blocked",
  ],
  [new RegExp(String.raw`^(request(ed)?\s+changes|needs?\s+changes|changes)${END}`), "changes"],
  [new RegExp(`^(ok|okay|pass(ed)?|approved?|lgtm|ок)${END}`), "ok"],
  [new RegExp(`^question${END}`), "question"],
  [new RegExp(`^info${END}`), "info"],
];

const HEAD = /^[#>*_\s-]*verdict\s*\**\s*:\s*\**\s*/i;

/** The verdict a text states on a `VERDICT:` line in its first 5 non-empty lines; null when none. */
export function statedVerdict(text: string): Verdict | null {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 5);
  for (const line of lines) {
    const m = /^[#>*_\s-]*verdict\s*\**\s*:\s*\**\s*(.*)$/i.exec(line);
    if (!m) continue;
    const word = (m[1] ?? "")
      .split(/\s[—–-]\s|[:(·]/)[0]
      ?.replace(/[*_`]/g, "")
      .trim()
      .toLowerCase();
    if (!word) return "info";
    for (const [re, v] of WORDS) if (re.test(word)) return v;
    return "info";
  }
  return null;
}

/** The text without its leading VERDICT line (the plugin writes its own head). */
export function withoutVerdictLine(text: string): string {
  const lines = text.trim().split("\n");
  const first = lines.findIndex((l) => l.trim());
  if (first >= 0 && statedVerdict(lines[first] ?? "") !== null) {
    const rest = lines
      .slice(first + 1)
      .join("\n")
      .trim();
    return rest;
  }
  return text.trim();
}

/**
 * AGT-556: a result as the chat shows it. A leading `VERDICT: <word>` is
 * protocol between agents, not content: the line goes, and what the author
 * wrote after the word on that same line stays («VERDICT: ok. Checked the
 * build.» reads «Checked the build.»). A plugin head followed by the worker's
 * own verdict line loses both. The stored text never changes.
 */
export function shownResult(text: string): { text: string; verdict: Verdict | null } {
  let verdict: Verdict | null = null;
  let rest = text;
  for (let pass = 0; pass < 3; pass++) {
    const lines = rest.split("\n");
    const first = lines.findIndex((l) => l.trim());
    const line = first < 0 ? "" : (lines[first] ?? "");
    const head = HEAD.exec(line);
    if (!head) break;
    verdict ??= statedVerdict(line) ?? "info";
    let tail = line.slice(head[0].length).replace(/^[*_`\s]+/, "");
    const lower = tail.toLowerCase();
    for (const [re] of WORDS) {
      const word = re.exec(lower);
      if (word) {
        tail = tail.slice(word[0].length);
        break;
      }
    }
    tail = tail.replace(/^[*_`]*\s*(?:[.:;,!—–-]+\s*)?/, "");
    rest = [tail, ...lines.slice(first + 1)].join("\n").replace(/^\s*\n/, "");
  }
  return verdict === null ? { text, verdict } : { text: rest.trim(), verdict };
}
