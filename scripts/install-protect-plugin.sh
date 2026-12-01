#!/bin/bash
# Installs the protect-plugin PreToolUse hook for Claude Code (run once, by the owner):
#   scripts/install-protect-plugin.sh [BB project id of this plugin]
# Copies scripts/protect-plugin.sh to ~/.claude/hooks/, writes protect-plugin.conf
# next to it, and adds the hook to ~/.claude/settings.json (kept as is otherwise;
# a backup goes to settings.json.bak-protect-plugin). Running it again is safe.
# Rollback: remove the protect-plugin entry from ~/.claude/settings.json.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(git -C "$here" worktree list --porcelain | awk '/^worktree /{print $2; exit}')"
project="${1:-${BB_PROJECT_ID:-}}"
hooks="$HOME/.claude/hooks"
settings="$HOME/.claude/settings.json"
mkdir -p "$hooks"
install -m 755 "$here/protect-plugin.sh" "$hooks/protect-plugin.sh"
umask 077
cat >"$hooks/protect-plugin.conf" <<EOF
PROTECT_REPO="$repo"
PROTECT_PROJECT="$project"
PROTECT_AGENTS_ROOT="\$HOME/.bb/agents"
EOF
[ -f "$settings" ] || echo '{}' >"$settings"
cp "$settings" "$settings.bak-protect-plugin"
cmd="$hooks/protect-plugin.sh"
tmp="$(mktemp)"
jq --arg cmd "$cmd" '
  .hooks //= {} | .hooks.PreToolUse //= [] |
  if any(.hooks.PreToolUse[]; any(.hooks[]?; .command == $cmd)) then .
  else .hooks.PreToolUse += [{matcher: "Edit|Write|MultiEdit|NotebookEdit|Bash",
                              hooks: [{type: "command", command: $cmd}]}] end
' "$settings" >"$tmp" && mv "$tmp" "$settings"
echo "Installed: $cmd (repo $repo, project ${project:-none}); hook entry in $settings"
