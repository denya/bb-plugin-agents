#!/usr/bin/env bash
# Starts the isolated demo BB server in the foreground (Ctrl-C stops it).
set -euo pipefail
. "$(dirname "$0")/env.sh"
# A demo home is a new or empty folder, marked on first start; never your own HOME.
if [ ! -f "$DEMO_MARKER" ]; then
  if [ "$DEMO_HOME" = "$HOME" ] || { [ -d "$DEMO_HOME" ] && [ -n "$(ls -A "$DEMO_HOME")" ]; }; then
    echo "refusing: DEMO_HOME=$DEMO_HOME is not empty; pick a new folder" >&2
    exit 3
  fi
  mkdir -p "$DEMO_HOME" && date -u +%FT%TZ > "$DEMO_MARKER"
fi
mkdir -p "$DEMO_DATA" "$DEMO_HOME/tmp"
demo_env "$NODE_BIN" "$BB_APP_DIR/dist/bb-app.js" --data-dir "$DEMO_DATA" \
  --server-bind-host 127.0.0.1 --server-port "$DEMO_PORT" --host-daemon-port "$DEMO_DAEMON_PORT" \
  --bundled --no-in-app-updates
