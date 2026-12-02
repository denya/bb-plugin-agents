#!/bin/bash
# Installs the protect-plugin PreToolUse hook for Claude Code (run once by the owner,
# and again after every release that changes the hook: the installed copy does not
# follow the repository):
#   scripts/install-protect-plugin.sh [BB project id of this plugin]
# Copies protect-plugin.sh and protect-plugin.ts to ~/.claude/hooks/, writes
# protect-plugin.conf next to them (repository, project, bun and bb paths: the hook
# reads nothing else), and adds or updates the hook entry in
# ~/.claude/settings.json (kept as is otherwise; a backup goes to
# settings.json.bak-protect-plugin). Running it again is safe.
# Rollback: remove the protect-plugin entry from ~/.claude/settings.json.
# Covers Claude Code workers only; see docs/PROTECT-PLUGIN.md for Codex and ACP.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(git -C "$here" worktree list --porcelain | awk '/^worktree /{print $2; exit}')"
project="${1:-${BB_PROJECT_ID:-}}"
bun="$(command -v bun)"
bb="$(command -v bb || true)"
[ -n "$bb" ] || bb="${BB_CLI:-}"
if [ -z "$bb" ] || [ ! -x "$bb" ]; then
  echo "bb not found (PATH or BB_CLI): the hook needs its path to tell whose thread it is." >&2
  exit 1
fi
hooks="$HOME/.claude/hooks"
settings="$HOME/.claude/settings.json"
mkdir -p "$hooks"
# Design decision 10: never install a build that fails its own ban and tamper vectors.
"$bun" "$here/protect-plugin.ts" --self-test || { echo "protect-plugin --self-test failed: not installed" >&2; exit 1; }
install -m 755 "$here/protect-plugin.sh" "$hooks/protect-plugin.sh"
install -m 644 "$here/protect-plugin.ts" "$hooks/protect-plugin.ts"
# Ban publish: folders whose content is private (comma-separated, ~ allowed). Kept
# from the installed conf unless PROTECT_PRIVATE_PATHS is set; empty = pushes never
# count as publishing private data.
private_paths=""
[ -f "$hooks/protect-plugin.conf" ] && private_paths="$(sed -n 's/^PROTECT_PRIVATE_PATHS="\(.*\)"$/\1/p' "$hooks/protect-plugin.conf")"
private_paths="${PROTECT_PRIVATE_PATHS:-$private_paths}"
umask 077
cat >"$hooks/protect-plugin.conf" <<CONF
PROTECT_REPO="$repo"
PROTECT_PROJECT="$project"
PROTECT_AGENTS_ROOT="\$HOME/.bb/agents"
PROTECT_BUN="$bun"
PROTECT_BB="$bb"
PROTECT_PRIVATE_PATHS="$private_paths"
CONF
[ -f "$settings" ] || echo '{}' >"$settings"
cp "$settings" "$settings.bak-protect-plugin"
cmd="$hooks/protect-plugin.sh"
matcher="Edit|Write|MultiEdit|NotebookEdit|Bash|mcp__.*"
tmp="$(mktemp)"
jq --arg cmd "$cmd" --arg m "$matcher" '
  .hooks //= {} | .hooks.PreToolUse //= [] |
  if any(.hooks.PreToolUse[]; any(.hooks[]?; .command == $cmd))
  then .hooks.PreToolUse |= map(if any(.hooks[]?; .command == $cmd) then .matcher = $m else . end)
  else .hooks.PreToolUse += [{matcher: $m, hooks: [{type: "command", command: $cmd, timeout: 30}]}] end
' "$settings" >"$tmp" && mv "$tmp" "$settings"
echo "Installed: $cmd (repo $repo, project ${project:-none}, bun $bun); matcher $matcher in $settings"
