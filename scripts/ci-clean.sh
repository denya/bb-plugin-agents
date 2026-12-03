#!/bin/sh
# Pre-push (owner 03.12): CI's exact steps on a clean checkout of the pushed commit, so
# nothing in the working folder (untracked files, node_modules, local edits) makes the
# gate pass where GitHub fails. Steps, as in .github/workflows/privacy.yml:
#   bun install --frozen-lockfile, then scripts/ci-local.sh
# Usage: scripts/ci-clean.sh <commit>
set -eu
sha="$1"
for v in $(env | sed -n 's/^\(GIT_[A-Z_]*\)=.*/\1/p'); do unset "$v"; done
root="$(git rev-parse --show-toplevel)"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/agents-ci-XXXXXX")"
cleanup() {
  git -C "$root" worktree remove --force "$tmp/w" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT INT TERM
git -C "$root" worktree add --quiet --detach "$tmp/w" "$sha"
cd "$tmp/w"
echo "ci-clean: clean checkout of $sha"
bun install --frozen-lockfile
scripts/ci-local.sh
