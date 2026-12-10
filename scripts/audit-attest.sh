#!/bin/sh
# D-084 (AGT-458): Security, and only Security, runs this after auditing
# <last public tag>..<commit> (code, commit messages, identities, published files)
# with no blocking finding. It sets the commit status security-audit=success on that
# commit in the private repository; any later commit has none and needs a new audit.
#   sh scripts/audit-attest.sh <commit> <report file>
set -eu
sha="$(git rev-parse --verify "${1:?usage: audit-attest.sh <commit> <report>}^{commit}")"
report="${2:?usage: audit-attest.sh <commit> <report>}"
[ -s "$report" ] || { echo "audit: report $report is missing or empty" >&2; exit 1; }
repo="$(git remote get-url origin | sed -E 's#^.*github\.com[:/]##; s#\.git$##; s#/$##')"
git fetch -q origin
git branch -r --contains "$sha" | grep -q 'origin/' || { echo "audit: $sha is not on origin; push it first" >&2; exit 1; }
prev="$(git describe --tags --abbrev=0 "$sha" 2>/dev/null || echo start)"
gh api -X POST "repos/$repo/statuses/$sha" -f state=success -f context=security-audit \
  -f "description=Security audit of $prev..${sha%"${sha#???????}"}: no blocking finding" >/dev/null
echo "audit: $sha attested (security-audit=success); report: $report"
