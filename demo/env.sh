# Shared settings for the isolated Agents demo. Source it; never run alone.

export DEMO_HOME="${DEMO_HOME:-$HOME/bb-agents-demo}"
export DEMO_DATA="$DEMO_HOME/.bb"
export DEMO_MARKER="$DEMO_HOME/.agents-demo"
# Every script but start.sh refuses a DEMO_HOME that start.sh did not create.
require_demo_home() {
  [ -f "$DEMO_MARKER" ] || { echo "refusing: $DEMO_HOME is not a demo home (no .agents-demo); run demo/start.sh first" >&2; exit 3; }
}
export DEMO_PORT="${DEMO_PORT:-48886}"
export DEMO_DAEMON_PORT="${DEMO_DAEMON_PORT:-48887}"
BB_APP_DIR="${BB_APP_DIR:-/Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app}"
NODE_BIN="${NODE_BIN:-$(command -v node)}"
BUN_BIN="${BUN_BIN:-$(command -v bun)}"
# A clean environment: no BB_* context of the real BB, HOME is the demo home.
demo_env() {
  env -i HOME="$DEMO_HOME" USER=demo LOGNAME=demo SHELL=/bin/zsh LANG=en_US.UTF-8 \
    TMPDIR="$DEMO_HOME/tmp" \
    PATH="$(dirname "$NODE_BIN"):$(dirname "$BUN_BIN"):/usr/bin:/bin:/usr/sbin:/sbin" \
    BB_SERVER_URL="http://127.0.0.1:$DEMO_PORT" BB_HOST_DAEMON_PORT="$DEMO_DAEMON_PORT" \
    "$@"
}
