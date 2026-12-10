// AGT-438: what of a private beta main lacks (scripts/beta-check.ts runs it
// before a release and scripts/beta.sh before a beta). Version-bump commits are
// skipped.

export interface Commit {
  sha: string;
  pid: string;
  subject: string;
}

const BUMP = /^(Build|Prepare) private (Agents )?(beta|\d)/i;

export function missingFromMain(
  beta: readonly Commit[],
  mainPids: ReadonlySet<string>,
  dropped: readonly string[] = [],
): Commit[] {
  return beta.filter(
    (c) =>
      !BUMP.test(c.subject) &&
      // AGT-454: content only; a matching subject with other content is not in main.
      !mainPids.has(c.pid) &&
      !dropped.some((d) => d.length >= 7 && c.sha.startsWith(d)),
  );
}
