#!/bin/bash
# protect-plugin.sh — Claude Code PreToolUse hook (P0 v2, AGT-193 rollback).
#
# BB workers of agents that are not on the plugin team (setting pluginTeam)
# may not change the Agents plugin, the agents folder, BB plugins, or any
# .claude/, CLAUDE.md, AGENTS.md, .mcp.json, and may not run `bb plugin …`.
# The hook only allows or denies (exit 2 with a reason); it never asks.
# Outside a BB thread (no BB_THREAD_ID) it allows everything.
#
# Installed by scripts/install-protect-plugin.sh as ~/.claude/hooks/protect-plugin.sh,
# with ~/.claude/hooks/protect-plugin.conf next to it:
#   PROTECT_REPO=<the plugin's repository>        (also its worktrees by path)
#   PROTECT_PROJECT=<the plugin's BB project id>   (threads with no agent there are allowed)
#   PROTECT_AGENTS_ROOT=<agentsRoot>               (default ~/.bb/agents)
# Test hooks: PROTECT_CONF, PROTECT_WHO (a command printing the thread-agent JSON).
set -uo pipefail
set -f # words of a command are never globbed
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

[ -n "${BB_THREAD_ID:-}" ] || exit 0
CONF="${PROTECT_CONF:-$HOME/.claude/hooks/protect-plugin.conf}"
# shellcheck source=/dev/null
[ -f "$CONF" ] && . "$CONF"
REPO="${PROTECT_REPO:-}"
AGENTS="${PROTECT_AGENTS_ROOT:-$HOME/.bb/agents}"
PLUGINS="$HOME/.bb/plugins"

input=$(cat)
tool=$(printf '%s' "$input" | jq -r '.tool_name // ""')

# --- is the target protected? ------------------------------------------------
protected_path() { # $1 = a path or a word of a command
  local p="$1"
  p="${p/#\~/$HOME}"
  p="${p//\$HOME/$HOME}"
  [ -n "$REPO" ] && case "$p" in "$REPO" | "$REPO"/*) return 0 ;; esac
  case "$p" in
  "$AGENTS" | "$AGENTS"/* | "$PLUGINS" | "$PLUGINS"/*) return 0 ;;
  .claude | .claude/* | */.claude | */.claude/*) return 0 ;;
  CLAUDE.md | */CLAUDE.md | AGENTS.md | */AGENTS.md | .mcp.json | */.mcp.json) return 0 ;;
  esac
  return 1
}

# Read-only commands may look at protected paths; anything else may not touch them.
READ_ONLY='^(cat|head|tail|less|ls|ll|stat|file|wc|rg|grep|egrep|fgrep|fd|find|tree|jq|diff|cmp|md5|shasum|du|realpath|readlink|basename|dirname|echo|printf|true|test|\[|pwd|which|type|sqlite3)$'

bash_hits() { # prints a reason when the command touches a protected target
  local cmd="$1"
  # bb plugin(s) …: reload, install, build, enable, remove.
  if printf '%s' "$cmd" | grep -Eq '(^|[;&|(` ]|\$\()[[:space:]]*([^[:space:]]*/)?bb[[:space:]]+plugins?([[:space:]]|$)'; then
    echo "bb plugin commands"
    return
  fi
  local hit=""
  # Words of the command (quotes dropped), incl. `cd X`, `git -C X`, `--prefix=X`.
  local w
  for w in $(printf '%s' "$cmd" | tr "'\"=;|&()<>\`" '           '); do
    if protected_path "$w"; then
      hit="$w"
      break
    fi
  done
  [ -n "$hit" ] || return
  # Every segment read-only and no redirection into a file: allowed.
  if ! printf '%s' "$cmd" | grep -Eq '>|(^|[^[:alnum:]_-])tee([[:space:]]|$)|(^|[[:space:]])-i([[:space:]]|$)|--in-place'; then
    local ok=1 seg first
    while IFS= read -r seg; do
      first=$(printf '%s' "$seg" | sed -E 's/^[[:space:]]*(sudo[[:space:]]+)?//' | awk '{print $1}')
      [ -z "$first" ] && continue
      if [[ "$first" == git ]]; then
        sub=$(printf '%s' "$seg" | sed -E 's/^[[:space:]]*git([[:space:]]+-C[[:space:]]+[^[:space:]]+)*[[:space:]]+//' | awk '{print $1}')
        [[ "$sub" =~ ^(log|show|status|diff|blame|rev-parse|ls-files|branch|worktree)$ ]] && continue
        ok=0
        break
      fi
      if ! [[ "$first" =~ $READ_ONLY ]]; then
        ok=0
        break
      fi
    done < <(printf '%s\n' "$cmd" | sed -E 's/(\&\&|\|\||;|\|)/\n/g')
    [ "$ok" = 1 ] && return
  fi
  echo "$hit"
}

reason=""
case "$tool" in
Edit | Write | MultiEdit | NotebookEdit)
  f=$(printf '%s' "$input" | jq -r '.tool_input.file_path // .tool_input.notebook_path // ""')
  protected_path "$f" && reason="$f"
  ;;
Bash)
  c=$(printf '%s' "$input" | jq -r '.tool_input.command // ""')
  reason=$(bash_hits "$c")
  ;;
*) exit 0 ;;
esac
[ -n "$reason" ] || exit 0

# --- whose thread is it? -------------------------------------------------------
cache="${TMPDIR:-/tmp}/protect-plugin-$BB_THREAD_ID.json"
who=""
if [ -f "$cache" ] && [ -z "$(find "$cache" -mmin +10 2>/dev/null)" ]; then
  who=$(cat "$cache")
else
  if [ -n "${PROTECT_WHO:-}" ]; then
    who=$(eval "$PROTECT_WHO" 2>/dev/null)
  else
    who=$(bb agents thread-agent "$BB_THREAD_ID" --json 2>/dev/null)
  fi
  if printf '%s' "$who" | jq -e 'has("agent")' >/dev/null 2>&1; then
    printf '%s' "$who" >"$cache" 2>/dev/null
  else
    who=""
  fi
fi
agent=$(printf '%s' "$who" | jq -r '.agent // ""' 2>/dev/null)
team=$(printf '%s' "$who" | jq -r '.pluginTeam // false' 2>/dev/null)

[ "$team" = "true" ] && exit 0
# A BB thread of no agent in the plugin's own project (the owner's work there).
if [ -z "$agent" ] && [ -n "$who" ] && [ -n "${PROTECT_PROJECT:-}" ] && [ "${BB_PROJECT_ID:-}" = "$PROTECT_PROJECT" ]; then
  exit 0
fi

echo "Denied by protect-plugin: plugin-team work only (${agent:-no agent}: $reason). Do not change the Agents plugin, the agents' configuration, .claude/, CLAUDE.md, AGENTS.md or .mcp.json; put what should change in your result as a note for the user or Lead." >&2
exit 2
