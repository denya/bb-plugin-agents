// The key of a lasting matter. No imports: lib/reply.ts, which the UI bundle reads, needs it.

/** NFKC, lower case, punctuation gone, spaces collapsed: «Kitchen, 2nd floor!» → «kitchen 2nd floor». */
export function matterKey(title: string): string {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}
