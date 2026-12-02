/**
 * B-038 (review cycle 2): "@Name" in the user's message names that agent only
 * as a whole word: "@Ann" does not match "@Anna", "@Ann," and "@Ann" at the end do.
 */
export function mentions(text: string, name: string): boolean {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{N}_])@${esc}(?![\\p{L}\\p{N}_])`, "iu").test(text);
}
