#!/bin/sh
# Security step of the gate (AGT-458, D-084), run by scripts/ci-local.sh, so by both
# the pre-push hook and CI:
#   secrets       gitleaks (version in .gitleaks-version, rules in .gitleaks.toml) over
#                 every commit of HEAD; a missing or other gitleaks fails the gate
#   dependencies  bun audit fails on a high or critical advisory not in .audit-waivers;
#                 an audit that cannot reach the registry fails the gate too
set -eu
root="$(git rev-parse --show-toplevel)"
cd "$root"
want="$(tr -d ' \n' < .gitleaks-version)"
command -v gitleaks >/dev/null 2>&1 || { echo "security: gitleaks is not on PATH (want $want)" >&2; exit 1; }
have="$(gitleaks version | tr -d ' \n')"
[ "$have" = "$want" ] || { echo "security: gitleaks $have, the gate uses $want (.gitleaks-version)" >&2; exit 1; }
echo "security: secrets (gitleaks $have, history of HEAD)"
gitleaks git --no-banner --redact --log-level warn --config .gitleaks.toml --log-opts=HEAD . || {
  echo "security: gitleaks found a secret (see above); remove it, or add a fixture to .gitleaks.toml" >&2
  exit 1
}
echo "security: dependencies (bun audit, high and critical)"
ignores=$(grep -v '^#' .audit-waivers 2>/dev/null | awk 'NF {print "--ignore=" $1}')
out="$(mktemp "${TMPDIR:-/tmp}/audit-XXXXXX")"
trap 'rm -f "$out"' EXIT
# shellcheck disable=SC2086
if ! bun audit --audit-level=high $ignores > "$out" 2>&1; then
  cat "$out" >&2
  echo "security: bun audit failed: fix the advisory, or waive it in .audit-waivers with a card" >&2
  exit 1
fi
grep -q 'No vulnerabilities found\|vulnerabilities' "$out" || { cat "$out" >&2; echo "security: bun audit gave no verdict" >&2; exit 1; }
echo "security: ok"
