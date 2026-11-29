// A worker whose model hit a usage or rate limit: the front desk is woken so it
// can start the work again on another model without waiting for the user.

const LIMIT =
  /\b(usage|rate)[ -]?limits?\b|\bhit your [^.\n]{0,40}\blimit\b|\bquota\b|\btoo many requests\b|\b429\b|\boverloaded\b/i;

/** True when a failed turn's error text says the model ran into a limit. */
export function isLimitError(text: string | null | undefined): boolean {
  return typeof text === "string" && LIMIT.test(text);
}

/** At most this many limit wakes per agent per hour, so a retry cannot loop. */
export const LIMIT_WAKES_PER_HOUR = 3;

export class LimitWakes {
  private readonly bySlug = new Map<string, number[]>();

  /** Records a wake and says whether it is allowed. */
  take(slug: string, now = Date.now()): boolean {
    const recent = (this.bySlug.get(slug) ?? []).filter((t) => now - t < 3_600_000);
    if (recent.length >= LIMIT_WAKES_PER_HOUR) {
      this.bySlug.set(slug, recent);
      return false;
    }
    recent.push(now);
    this.bySlug.set(slug, recent);
    return true;
  }
}
