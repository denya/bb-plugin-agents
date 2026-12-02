#!/bin/bash
# protect-plugin.sh — Claude Code PreToolUse hook (0.3.2). The checks live in
# protect-plugin.ts next to it (see its header); this wrapper only finds bun.
#
# Scope (owner 02.12): the hook acts only in sessions tied to agents. Everything else
# passes at once, with nothing printed and no process started: no BB_THREAD_ID (plain
# `claude`, an IDE, another app), no protect-plugin.ts next to this file (an orphaned
# entry), a thread the plugin has already answered for as the user's ordinary one
# (its record in ~/.bb/protect-plugin-who, at most a day old).
# With no bun it does not refuse everything (Architect's M3, 0.5.10; D-013): a keyword
# scan stops only the three bans (a message to a person, publishing, a delete that
# cannot be undone) and writes to the hook's own files; everything else passes.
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
if [ -n "$bun" ] && [ -f "$here/protect-plugin.ts" ]; then
  exec "$bun" "$here/protect-plugin.ts"
fi

# ----- no bun: the three bans read off the call's face ---------------------------
input="$(cat 2>/dev/null || true)"
deny() {
  echo "Denied by protect-plugin: $1 needs the user's own yes (bun is missing, so the hook read this call by keywords); save a draft and ask the user." >&2
  exit 2
}
# A here-string, not a pipe: grep -q closing early would fail the pipe under pipefail.
hit() { grep -Eq -- "$1" <<<"$text"; }

tool="$(printf '%s' "$input" | grep -Eo '"tool_name"[[:space:]]*:[[:space:]]*"[^"]*"' | head -1 | sed 's/.*"\([^"]*\)"$/\1/')"
lower_tool="$(printf '%s' "$tool" | tr '[:upper:]' '[:lower:]')"
case "$tool" in
  mcp__bb-bridge__agents_* | mcp__bb_bridge__agents_*) exit 0 ;;
  mcp__*)
    name="${lower_tool#mcp__*__}"
    case "$name" in *draft*) exit 0 ;; esac
    text="_${name}_"
    hit '[_.-](delete|purge|wipe|destroy|erase|drop|truncate|expunge|empty_?trash|clear_?(history|chat|all|data)|reset_?(database|db|all|data))(s|es|d)?[_.-]' &&
      deny "a delete that cannot be undone"
    # Verbs only: get_messages or list_emails read.
    hit '[_-](send|post|reply|forward|share|invite|publish|comment|respond|notify|tweet|retweet|broadcast)(s|es)?[_-]' &&
      deny "a message to a person"
    exit 0
    ;;
  "" | Bash) ;;
  *)
    # Edit, Write …: only a write to the hook's own files is stopped.
    f="$(printf '%s' "$input" | grep -Eo '"(file_path|notebook_path)"[[:space:]]*:[[:space:]]*"[^"]*"' | head -1)"
    text="$(printf '%s' "$f" | tr '[:upper:]' '[:lower:]')"
    hit 'protect-plugin|\.claude/hooks|\.claude/settings(\.local)?\.json' &&
      deny "a change to the protect hook's own files"
    exit 0
    ;;
esac

# Bash (or input with no readable tool): the command when it can be cut out (else the
# whole input), JSON escapes and quotes read as blanks, a program's folder dropped.
cmd="$(printf '%s' "$input" | sed -nE 's/.*"command"[[:space:]]*:[[:space:]]*"(([^"\\]|\\.)*)".*/\1/p' | head -1)"
[ -n "$cmd" ] && input="$cmd"
text="$(printf '%s' "$input" | tr '[:upper:]' '[:lower:]' | sed -e 's/\\[ntr]/ /g' -e 's/\\"/ /g' -e "s/[\"'\\\\]/ /g" |
  sed -E 's#(^|[[:space:];&|(`{])([[:alnum:]_.~$-]*/)+(rm|shred|find|rsync|git|gh|gws|npm|pnpm|yarn|bun|cargo|uv|poetry|twine|gem|vercel|netlify|wrangler|mail|mailx|mutt|neomutt|swaks|sendmail|msmtp|osascript)([[:space:]]|$)#\1\3\4#g')"
B='(^|[[:space:];&|(`{])'
E='([[:space:]]|$)'

hit "${B}(mail|mailx|mutt|neomutt|swaks|sendmail|msmtp)${E}" && deny "a message to a person"
hit "${B}osascript[[:space:]].*(messages|mail|send)" && deny "a message to a person"
hit "git[[:space:]]+(send-email|imap-send)|gws[[:space:]]+gmail[[:space:]]+\+?send" && deny "a message to a person"
hit "gh[[:space:]]+(pr|issue)[[:space:]]+(comment|review)" && deny "a message to a person"
hit "gh[[:space:]]+api[[:space:]].*[[:space:]](-x[[:space:]]*(post|put|patch)|--method|-f|--field|--raw-field|--input)${E}" &&
  deny "a message to a person"
hit 'api\.telegram\.org|/sendmessage|hooks\.slack\.com|api\.twilio\.com|graph\.facebook\.com' && deny "a message to a person"

hit "${B}(npm|pnpm|yarn|bun|cargo|uv|poetry|twine|gem)[[:space:]]+(publish|upload)${E}" && deny "publishing to a public place"
hit "gh[[:space:]]+release[[:space:]]+create" && deny "publishing to a public place"
hit "gh[[:space:]]+(repo[[:space:]]+(create|edit)|gist[[:space:]]+create).*(--public|--visibility[=[:space:]]+public)" &&
  deny "publishing to a public place"
hit "${B}vercel[[:space:]].*--prod|netlify[[:space:]]+deploy.*--prod" && deny "publishing to a public place"

R="${B}rm[[:space:]]+([^;&|)\`]*[[:space:]])?(-[a-z]*r[a-z]*|--recursive)${E}"
if hit "$R"; then
  # A recursive rm that may reach past the work's folder: after a cd, or an operand
  # that is absolute, under ~ or $, a glob, . or has ..
  hit "${B}(cd|pushd)[[:space:]]" && deny "a delete that cannot be undone"
  hit "${B}rm[[:space:]]+([^;&|)\`]*[[:space:]])?([/~\$*]|\.\.|\.([[:space:]]|$)|[^;&|[:space:]]*[*?[{])" &&
    deny "a delete that cannot be undone"
fi
hit "${B}shred[[:space:]]" && deny "a delete that cannot be undone"
hit "find[[:space:]].*([[:space:]]-delete|-exec(dir)?[[:space:]]+rm)${E}" && deny "a delete that cannot be undone"
hit "rsync[[:space:]].*--delete|git[[:space:]]+clean${E}" && deny "a delete that cannot be undone"
hit "git[[:space:]].*push[[:space:]].*([[:space:]]-f${E}|--force|--delete|[[:space:]]:[^[:space:]])" &&
  deny "a delete that cannot be undone"
hit "(drop|truncate)[[:space:]]+(table|database|schema)${E}" && deny "a delete that cannot be undone"
hit "gh[[:space:]]+(repo|release)[[:space:]]+delete|s3[[:space:]]+(rm|rb)${E}|wrangler[[:space:]].*delete|-x[[:space:]]*delete${E}" &&
  deny "a delete that cannot be undone"
# Writes to the hook's own files (they would switch the bans off).
hit "(${B}(rm|mv|cp|tee|ln|chmod|truncate|sed[[:space:]]+-i)[[:space:]]|>)[^;&|]*(protect-plugin|\.claude/hooks|\.claude/settings(\.local)?\.json)" &&
  deny "a change to the protect hook's own files"
exit 0
