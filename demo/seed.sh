#!/usr/bin/env bash
# Re-seeds the running demo: disables the plugin, rewrites the demo agents, enables it again.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
. "$here/env.sh"
require_demo_home
bb() { "$here/bb.sh" "$@"; }
host=$(bb machine list --json | jq -r '[.[] | select(.role == "server")][0].id // .[0].id')
project=$(bb project list --json | jq -r '[.[] | select(.name == "bb-plugin-agents")][0].id // empty')
if [ -z "$project" ]; then
  mkdir -p "$DEMO_HOME/Demo/bb-plugin-agents"
  project=$(bb project create --name bb-plugin-agents --root "$DEMO_HOME/Demo/bb-plugin-agents" --json | jq -r '.id // .project.id')
fi
bb plugin disable agents >/dev/null
"$BUN_BIN" "$here/seed.ts" --root "$DEMO_HOME/.bb/agents" --home "$DEMO_HOME" --host "$host" --project "$project"
bb plugin enable agents >/dev/null
bb plugin config agents set hindsightBank demo-shared >/dev/null
bb agents list
