// Activity marks on an avatar, as a pure function so the
// rules are unit-tested apart from the drawing.

export interface ActivityCounts {
  thinking: number;
  working: number;
  waiting: number;
  needsYou: number;
}

/** AGT-637: at work right now: its front desk is writing or a worker of it runs. */
export const worksNow = (a: ActivityCounts): boolean => a.thinking > 0 || a.working > 0;

export type Dot = "needs" | "work" | "wait";

export interface Marks {
  ring: boolean;
  dots: Dot[];
  plus: boolean;
  /** Accessible name; empty when nothing is going on. */
  label: string;
}

export function activityMarks(
  name: string,
  a: ActivityCounts | null | undefined,
  size: number,
): Marks {
  if (!a) return { ring: false, dots: [], plus: false, label: "" };
  const all: Dot[] = [
    ...Array<Dot>(a.needsYou > 0 ? 1 : 0).fill("needs"),
    ...Array<Dot>(Math.max(0, a.working)).fill("work"),
    ...Array<Dot>(Math.max(0, a.waiting)).fill("wait"),
  ];
  const max = size <= 28 ? 2 : 3;
  const plus = all.length > max;
  const dots = plus ? all.slice(0, max - 1) : all;
  const parts = [
    a.thinking ? "thinking" : "",
    a.working ? `${a.working} working` : "",
    a.waiting ? `${a.waiting} waiting` : "",
    a.needsYou ? `${a.needsYou} waiting on you` : "",
  ].filter(Boolean);
  return {
    ring: a.thinking > 0,
    dots,
    plus,
    label: parts.length ? `${name}: ${parts.join(", ")}` : "",
  };
}
