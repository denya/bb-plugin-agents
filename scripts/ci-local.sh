#!/bin/sh
# The one gate: GitHub Actions (.github/workflows/privacy.yml) and the pre-push hook
# (.githooks/pre-push) both run this script, so a push that passes here does not fail
# on GitHub. Steps: privacy guard on the tree and on the history (CI: everything
# published; pre-push: everything the push would publish), lint, typecheck, tests, plugin build.
#   scripts/ci-local.sh                      CI: tree, HEAD history and every tag
#   scripts/ci-local.sh --history ARGS…      pre-push: the guard's --history ARGS
# Never skip it: `git push --no-verify` is forbidden in this repository.
set -eu
# A git hook runs with GIT_DIR and friends set. Tests make their own repositories
# and must never inherit them (they would commit into this one and rewrite its config).
root="$(git rev-parse --show-toplevel)"
for v in $(env | sed -n 's/^\(GIT_[A-Z_]*\)=.*/\1/p'); do unset "$v"; done
command -v bun >/dev/null 2>&1 || { echo "ci-local: bun is not on PATH" >&2; exit 1; }
cd "$root"
# The Bun that CI uses (.bun-version, read by setup-bun): a gate on another Bun is not CI's.
want="$(tr -d ' \n' < .bun-version)"
have="$(bun --version)"
[ "$have" = "$want" ] || { echo "ci-local: bun $have, CI uses $want (.bun-version)" >&2; exit 1; }
[ -d node_modules ] || bun install --frozen-lockfile
echo "ci-local: privacy (tree)"
bun scripts/privacy-guard.ts
if [ "${1:-}" = "--history" ]; then
  shift
  echo "ci-local: privacy (what this push publishes)"
  bun scripts/privacy-guard.ts --history "$@"
else
  echo "ci-local: privacy (history and tags)"
  # shellcheck disable=SC2046
  bun scripts/privacy-guard.ts --history HEAD $(git tag --list | sed 's#^#refs/tags/#')
fi
echo "ci-local: lint"
bunx biome check .
echo "ci-local: typecheck"
bunx tsc --noEmit
echo "ci-local: tests"
bun test lib
echo "ci-local: build"
bun run build
echo "ci-local: ok"
