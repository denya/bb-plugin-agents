// Schedule words with no server imports, so the page can use them too
// (AGT-492: the Edit form shows a cron expression in words as it is typed).

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const DAY_ALIASES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const pad = (n: number) => String(n).padStart(2, "0");

/** The days of a cron day-of-week field, or null when it is not a plain list. */
function cronDays(field: string): Set<number> | null {
  if (field === "*" || field === "?") return new Set([0, 1, 2, 3, 4, 5, 6]);
  const out = new Set<number>();
  const one = (s: string): number | null => {
    const low = s.toLowerCase();
    if (low in DAY_ALIASES) return DAY_ALIASES[low] as number;
    if (!/^\d$/.test(s)) return null;
    const n = Number(s);
    return n === 7 ? 0 : n <= 6 ? n : null;
  };
  for (const part of field.split(",")) {
    const range = part.split("-");
    if (range.length === 1) {
      const n = one(part);
      if (n === null) return null;
      out.add(n);
    } else if (range.length === 2) {
      const a = one(range[0] as string);
      // "5-7" means Fri..Sun: 7 is Sunday at the end of a range.
      const bRaw = range[1] as string;
      const b = bRaw === "7" ? 7 : one(bRaw);
      if (a === null || b === null || b < a) return null;
      for (let d = a; d <= b; d++) out.add(d % 7);
    } else return null;
  }
  return out;
}

function daysWords(days: Set<number>): string {
  const list = [...days].sort((a, b) => a - b);
  const key = list.join(",");
  if (key === "0,1,2,3,4,5,6") return "every day";
  if (key === "1,2,3,4,5") return "every weekday";
  if (key === "0,6") return "every Saturday and Sunday";
  if (list.length === 1) return `every ${DAY_NAMES[list[0] as number]}`;
  // Monday first, as people say it.
  const ordered = [...list.filter((d) => d !== 0), ...list.filter((d) => d === 0)];
  return `every ${ordered.map((d) => (DAY_NAMES[d] as string).slice(0, 3)).join(", ")}`;
}

/** A five-field cron in words ("every weekday 9:00"), or null for shapes it does not know. */
export function cronWords(cron: string): string | null {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return null;
  const [mi, h, dom, mon, dow] = f as [string, string, string, string, string];
  const restAny = dom === "*" && mon === "*" && dow === "*";
  const step = (s: string) => /^\*\/(\d+)$/.exec(s)?.[1];
  const num = (s: string, max: number) => /^\d+$/.test(s) && Number(s) <= max;
  if (step(mi) && h === "*" && restAny) return `every ${step(mi)} minutes`;
  if (num(mi, 59) && h === "*" && restAny)
    return Number(mi) === 0 ? "every hour" : `every hour at :${pad(Number(mi))}`;
  if (num(mi, 59) && step(h) && restAny)
    return `every ${step(h)} hours${Number(mi) ? ` at :${pad(Number(mi))}` : ""}`;
  if (!num(mi, 59) || mon !== "*") return null;
  const hours = h.split(",");
  if (!hours.every((x) => num(x, 23))) return null;
  const times = hours.map((x) => `${Number(x)}:${pad(Number(mi))}`).join(", ");
  if (dom === "*") {
    const days = cronDays(dow);
    return days ? `${daysWords(days)} ${times}` : null;
  }
  if (num(dom, 31) && Number(dom) >= 1 && dow === "*")
    return `on day ${Number(dom)} of every month ${times}`;
  return null;
}

/** "every 15 minutes", "every 4 hours", "every 2 days", "every 1 h 30 min". */
export function everyWords(minutes: number): string {
  if (minutes % (24 * 60) === 0) {
    const d = minutes / (24 * 60);
    return d === 1 ? "every day" : `every ${d} days`;
  }
  if (minutes % 60 === 0) {
    const h = minutes / 60;
    return h === 1 ? "every hour" : `every ${h} hours`;
  }
  if (minutes < 60) return `every ${minutes} minutes`;
  return `every ${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
