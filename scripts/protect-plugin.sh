#!/bin/bash
# protect-plugin.sh — Claude Code PreToolUse hook (0.3.2). The checks live in
# protect-plugin.ts next to it (see its header); this wrapper only finds bun.
# Outside a BB thread (no BB_THREAD_ID) it allows everything at once.
# In a BB thread it fails closed: no bun, no step that the hook guards.
#
# Installed by scripts/install-protect-plugin.sh as ~/.claude/hooks/protect-plugin.sh
# (+ protect-plugin.ts, protect-plugin.conf next to it). No environment variable
# changes where the configuration or bun comes from: the conf next to this file only.
set -uo pipefail
[ -n "${BB_THREAD_ID:-}" ] || exit 0
here="$(cd "$(dirname "$0")" && pwd)"
conf="$here/protect-plugin.conf"
bun=""
[ -f "$conf" ] && bun="$(sed -n 's/^PROTECT_BUN="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' "$conf" | head -1)"
[ -x "$bun" ] || bun="$(PATH="$HOME/.local/share/mise/shims:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" command -v bun)"
if [ -z "$bun" ] || [ ! -f "$here/protect-plugin.ts" ]; then
  echo "Denied by protect-plugin: bun or protect-plugin.ts not found, so the hook cannot check this step. Tell the user." >&2
  exit 2
fi
exec "$bun" "$here/protect-plugin.ts"
