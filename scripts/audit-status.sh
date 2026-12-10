#!/bin/sh
# D-084 (AGT-458): exits 0 only when <commit> carries the commit status
# security-audit=success that Security set with scripts/audit-attest.sh after
# auditing it. scripts/release.sh and the pre-push hook ask it before anything
# reaches the public repository.
#   sh scripts/audit-status.sh <commit>
# The status lives in the private repository, the GitHub repository of remote origin.
set -eu
sha="$(git rev-parse --verify "${1:?usage: audit-status.sh <commit>}^{commit}")"
repo="$(git remote get-url origin | sed -E 's#^.*github\.com[:/]##; s#\.git$##; s#/$##')"
state="$(gh api "repos/$repo/commits/$sha/statuses" --paginate \
  --jq '[.[] | select(.context == "security-audit")][0].state // ""' 2>/dev/null)" || {
  echo "audit: cannot read the commit status of $sha in $repo" >&2
  exit 1
}
[ "$state" = success ] || {
  echo "audit: $sha has no security-audit=success (${state:-none}); ask CEO for a Security audit" >&2
  exit 1
}
