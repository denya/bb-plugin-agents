#!/bin/bash
# Removes the protect-plugin hook from Claude Code: its entry in ~/.claude/settings.json
# (a backup goes to settings.json.bak-protect-plugin; every other hook stays) and the copy
# in ~/.claude/hooks. Safe to run again; does nothing when the hook is not registered.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
bun="$(command -v bun)"
exec "$bun" "$here/protect-plugin.ts" --uninstall
