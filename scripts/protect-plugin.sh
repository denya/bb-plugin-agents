#!/bin/bash
# protect-plugin.sh — Claude Code PreToolUse hook (0.3.2). The checks live in
# protect-plugin.ts next to it (see its header); this wrapper only finds bun.
#
# Scope (owner 02.12): the hook acts only in sessions tied to agents. Everything else
# passes at once, with nothing printed and no process started: no BB_THREAD_ID (plain
# `claude`, an IDE, another app), no protect-plugin.ts next to this file (an orphaned
# entry), a thread the plugin has already answered for as the user's ordinary one
# (its record in ~/.bb/protect-plugin-who, at most a day old), no bun for a thread
# that is not a known agent's. In a known agent thread it still fails closed.
#
# Installed by scripts/install-protect-plugin.sh as ~/.claude/hooks/protect-plugin.sh
# (+ protect-plugin.ts, protect-plugin.conf next to it). No environment variable
# changes where the configuration or bun comes from: the conf next to this file only.
set -uo pipefail
[ -n "${BB_THREAD_ID:-}" ] || exit 0
here="$(cd "$(dirname "$0")" && pwd)" || exit 0
[ -f "$here/protect-plugin.ts" ] || exit 0
conf="$here/protect-plugin.conf"
# A record of the thread's own, fresh: ordinary → pass without starting bun.
known=""
case "$BB_THREAD_ID" in
  *[!A-Za-z0-9_]* | "") exit 0 ;;
esac
rec="$HOME/.bb/protect-plugin-who/$BB_THREAD_ID.json"
if [ -f "$rec" ] && [ -n "$(find "$rec" -mmin -1440 2>/dev/null)" ]; then
  if grep -q '"agent":null' "$rec" 2>/dev/null && grep -q '"routineOrigin":false' "$rec" 2>/dev/null; then
    exit 0
  fi
  known=1
fi
bun=""
[ -f "$conf" ] && bun="$(sed -n 's/^PROTECT_BUN="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' "$conf" | head -1)"
[ -x "$bun" ] || bun="$(PATH="$HOME/.local/share/mise/shims:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" command -v bun)"
if [ -z "$bun" ]; then
  [ -n "$known" ] || exit 0
  echo "Denied by protect-plugin: bun not found, so the hook cannot check this agent step. Tell the user." >&2
  exit 2
fi
exec "$bun" "$here/protect-plugin.ts"
