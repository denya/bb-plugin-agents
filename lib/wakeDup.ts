// AGT-448 (D-070): a front desk's wake reply that only retells a result card the
// user already sees in full. Pure: the runtime decides what to do with the verdict.

/** The result card the reply is compared with. */
export interface CardText {
  text: string;
  details?: string | undefined;
  files?: readonly string[] | undefined;
}

export interface WakeRepeat {
  /** Data rows of Markdown tables in the reply, and how many are in the card's tables. */
  rows: number;
  rowsCovered: number;
  /** Numbers of two digits or more in the reply, and how many are in the card. */
  nums: number;
  numsCovered: number;
  /** Every URL and absolute path of the reply is in the card. */
  linksCovered: boolean;
  /** A line ends with a question mark. */
  asks: boolean;
}

const SPACE = /[\s  ]+/g;

function clean(line: string): string {
  return line
    .replace(/\*\*/g, "")
    .replace(SPACE, " ")
    .replace(/ ?\| ?/g, "|")
    .trim();
}

const separator = (line: string) => /^\|?[\s:|-]+\|?$/.test(line) && line.includes("-");

/** Rows of Markdown tables; with `header` false, the row above each separator is left out. */
export function tableRows(text: string, header: boolean): string[] {
  const lines = text.split("\n").map((l) => l.trim());
  const out: string[] = [];
  for (const [i, line] of lines.entries()) {
    if (!line.startsWith("|") || separator(line)) continue;
    const next = lines[i + 1] ?? "";
    if (!header && next.startsWith("|") && separator(next)) continue;
    out.push(clean(line));
  }
  return out;
}

/** Numbers of two digits or more, outside backticks: "1 351,75" and "1351.75" are one number. */
export function numbersOf(text: string): string[] {
  const plain = text.replace(/`[^`\n]*`/g, " ");
  const out: string[] = [];
  for (const m of plain.matchAll(/\d{1,3}(?:[   ]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?/g)) {
    const n = m[0].replace(SPACE, "").replace(",", ".");
    if (n.replace(/\D/g, "").length >= 2) out.push(n);
  }
  return out;
}

function linksOf(text: string): string[] {
  const urls = text.match(/https?:\/\/[^\s)>\]`"']+/g) ?? [];
  const paths = [...text.matchAll(/(?:^|[\s(`"'])(\/(?:[\w.~-]+\/)+[\w.~-]*)/g)].map((m) => m[1]);
  return [...urls, ...paths].filter((x): x is string => !!x);
}

export function wakeRepeat(reply: string, card: CardText): WakeRepeat {
  const whole = [card.text, card.details ?? "", ...(card.files ?? [])].join("\n");
  const cardRows = new Set(tableRows(whole, true));
  const rows = tableRows(reply, false);
  const cardNums = new Set(numbersOf(whole));
  const nums = numbersOf(reply);
  return {
    rows: rows.length,
    rowsCovered: rows.filter((r) => cardRows.has(r)).length,
    nums: nums.length,
    numsCovered: nums.filter((n) => cardNums.has(n)).length,
    linksCovered: linksOf(reply).every((l) => whole.includes(l)),
    asks: reply.split("\n").some((l) => l.trim().endsWith("?")),
  };
}

/**
 * The reply adds nothing to the full card: it repeats at least two of its table
 * rows (80 %), nine in ten of at least three numbers, no new link, no question.
 * The caller checks the rest: no step started, no other agent answered.
 */
export function repeatsCard(r: WakeRepeat): boolean {
  return (
    !r.asks &&
    r.linksCovered &&
    r.rows >= 2 &&
    r.rowsCovered >= 0.8 * r.rows &&
    r.nums >= 3 &&
    r.numsCovered >= 0.9 * r.nums
  );
}

/** AGT-647: whether a front-desk reply carries enough of a card's facts to fold it. */
export interface CarryCheck {
  carries: boolean;
  anchors: number;
  covered: number;
}

const KEY_RE = /\b[A-Z][A-Z0-9]*-\d+\b/g;
const STEM_RE = /\p{L}{5,}/gu;

/** Normalize calendar dates (DD.MM, DD.MM.YYYY, DD/MM, YYYY-MM-DD) to DD.MM tokens. */
function datesOf(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    out.push(`${m[3]}.${m[2]}`);
  }
  for (const m of text.matchAll(/\b(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?\b/g)) {
    const d = (m[1] ?? "").padStart(2, "0");
    const mo = (m[2] ?? "").padStart(2, "0");
    const day = Number(d);
    const month = Number(mo);
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) out.push(`${d}.${mo}`);
  }
  return out;
}

function highAnchors(text: string): { tokens: Set<string>; links: string[] } {
  const tokens = new Set<string>();
  for (const n of numbersOf(text)) tokens.add(n);
  for (const d of datesOf(text)) tokens.add(`date:${d}`);
  for (const m of text.matchAll(KEY_RE)) tokens.add(`key:${m[0].toLowerCase()}`);
  const links = [...new Set(linksOf(text))];
  return { tokens, links };
}

function contentStems(text: string): Set<string> {
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/https?:\/\/[^\s)>\]`"']+/g, " ")
    .replace(/(?:^|[\s(`"'])\/(?:[\w.~-]+\/)+[\w.~-]*/g, " ");
  const stems = new Set<string>();
  for (const m of plain.matchAll(STEM_RE)) {
    stems.add(m[0].toLowerCase().slice(0, 5));
  }
  return stems;
}

/**
 * AGT-647: check whether a front-desk reply carries the card's factual anchors
 * (numbers, dates, URLs/paths, issue keys, and 5+ letter content-word stems).
 * Pure, display-only, and biased toward keeping the full card when unsure.
 */
export function checkCarries(reply: string, card: CardText): CarryCheck {
  const trimmed = reply.trim();
  const cardSource = [card.text, ...(card.files ?? [])].join("\n");
  const cardHigh = highAnchors(cardSource);
  const cardStems = contentStems(cardSource);
  const highTotal = cardHigh.tokens.size + cardHigh.links.length;
  const stemTotal = cardStems.size;
  const anchors = highTotal + stemTotal;

  if (!trimmed || trimmed === "[[silent]]") {
    return { carries: false, anchors, covered: 0 };
  }

  const replyHigh = highAnchors(trimmed);
  const replyStems = contentStems(trimmed);

  let highCovered = 0;
  for (const t of cardHigh.tokens) if (replyHigh.tokens.has(t)) highCovered += 1;
  for (const l of cardHigh.links) if (trimmed.includes(l)) highCovered += 1;

  let stemCovered = 0;
  for (const s of cardStems) if (replyStems.has(s)) stemCovered += 1;

  const covered = highCovered + stemCovered;

  let carriesCard = false;
  const cardTrimmed = card.text.trim();
  if (anchors === 0) {
    carriesCard =
      trimmed.length >= Math.max(20, cardTrimmed.length) ||
      (cardTrimmed.length >= 3 && trimmed.toLowerCase().includes(cardTrimmed.toLowerCase()));
  } else if (highTotal > 0) {
    if (highCovered >= 1) {
      carriesCard =
        trimmed.length >= 20 || covered >= 2 || trimmed.length >= card.text.trim().length * 0.5;
    } else {
      carriesCard =
        trimmed.length >= 100 &&
        stemCovered >= 3 &&
        (stemCovered >= 4 || stemCovered / Math.max(1, stemTotal) >= 0.25);
    }
  } else if (stemTotal <= 2) {
    carriesCard = stemCovered >= 1 && trimmed.length >= 15;
  } else {
    carriesCard =
      trimmed.length >= 30 &&
      stemCovered >= 2 &&
      (stemCovered >= 3 || stemCovered / stemTotal >= 0.25);
  }

  return { carries: carriesCard, anchors, covered };
}

export function carries(reply: string, card: CardText): boolean {
  return checkCarries(reply, card).carries;
}
