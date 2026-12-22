#!/bin/sh
# AGT-604 (D-168): a build is installed over a quiet plugin. Waits until no agent has a
# running worker, up to $WAIT_MIN minutes (default 15). Exit 1 if work is still running:
# the caller installs nothing. An old copy that is disposed mid-work can still write.
wait_min="${WAIT_MIN:-15}"
i=0
while :; do
  busy=$(bb agents list --json | jq -r \
    '[.[] | select(.running > 0) | "\(.name) \(.running)"] | join(", ")') || exit 1
  [ -z "$busy" ] && exit 0
  if [ "$i" -ge "$((wait_min * 4))" ]; then
    echo "still busy after ${wait_min} min: $busy" >&2
    exit 1
  fi
  [ "$i" -eq 0 ] && echo "waiting for running workers: $busy" >&2
  i=$((i + 1))
  sleep 15
done
