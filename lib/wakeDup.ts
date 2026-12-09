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

/** D-070: a reply long enough to stand for the card (30 % of its text, or 600 characters). */
export function substantiveReply(reply: string, cardText: string): boolean {
  const n = reply.trim().length;
  return n > 0 && (n >= 600 || n >= 0.3 * cardText.trim().length);
}
