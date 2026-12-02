#!/bin/sh
# AGT-225 (owner's request): after a release is pushed and tagged, tell the
# team agent «PR» (site and release log) its version, tag and CHANGELOG section.
#   scripts/release-notify.sh <version> [changelog]
# Never fails the release: any problem is a warning on stderr and exit 0.
# RELEASE_NOTIFY_AGENT names the agent (default PR); BB the bb command (tests).
version=${1:-}
changelog=${2:-CHANGELOG.md}
agent=${RELEASE_NOTIFY_AGENT:-PR}
bb=${BB:-bb}
warn() { echo "warning: release notify to «$agent» skipped: $1" >&2; exit 0; }
[ -n "$version" ] || warn "no version"
[ -r "$changelog" ] || warn "no $changelog"
# The version's section: from its "## <version>" heading to the next "## ".
section=$(awk -v v="$version" '
  /^## / { if (on) exit; if ($2 == v) { on = 1; next } }
  on { print }
' "$changelog" | sed '/./,$!d' | head -c 6000)
[ -n "$section" ] || warn "CHANGELOG has no section for $version"
text="Released the agents plugin $version (tag v$version). Changelog:
$section"
"$bb" agents ask "$agent" "$text" >/dev/null 2>&1 || warn "bb agents ask failed"
echo "notified «$agent» of v$version"
