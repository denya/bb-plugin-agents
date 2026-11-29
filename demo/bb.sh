#!/usr/bin/env bash
# The bb CLI pointed at the demo server only. Refuses if it would reach another data dir.
set -euo pipefail
. "$(dirname "$0")/env.sh"
require_demo_home
dir=$(demo_env "$NODE_BIN" "$BB_APP_DIR/dist/bb.js" status --json 2>/dev/null | jq -r '.dataDir // empty' || true)
if [ "$dir" != "$DEMO_DATA" ]; then echo "refusing: bb status reports data dir '$dir', not $DEMO_DATA" >&2; exit 3; fi
exec env -i HOME="$DEMO_HOME" USER=demo PATH="$(dirname "$NODE_BIN"):$(dirname "$BUN_BIN"):/usr/bin:/bin" \
  BB_SERVER_URL="http://127.0.0.1:$DEMO_PORT" BB_HOST_DAEMON_PORT="$DEMO_DAEMON_PORT" \
  "$NODE_BIN" "$BB_APP_DIR/dist/bb.js" "$@"
