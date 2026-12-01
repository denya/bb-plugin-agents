#!/bin/sh
# B-192: reload the Agents plugin only when no other agent's worker is running,
# so a reload does not cut work in progress. Waits up to $WAIT_MIN minutes
# (default 15), then reloads anyway; the plugin resumes a turn a restart cut.
# Usage: scripts/reload-when-idle.sh [own-agent-slug]
own="${1:-}"
wait_min="${WAIT_MIN:-15}"
i=0
while :; do
  busy=$(bb agents list --json | jq -r --arg own "$own" \
    '[.[] | select(.slug != $own and .running > 0) | "\(.name) \(.running)"] | join(", ")')
  [ -z "$busy" ] && break
  if [ "$i" -ge "$((wait_min * 4))" ]; then
    echo "still busy after ${wait_min} min ($busy); reloading anyway" >&2
    break
  fi
  [ "$i" -eq 0 ] && echo "waiting for running workers: $busy" >&2
  i=$((i + 1))
  sleep 15
done
bb plugin reload agents
