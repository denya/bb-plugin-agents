#!/bin/sh
# AGT-604 (D-168): a build is installed over a quiet plugin. Waits until no agent has a
# running worker, up to $WAIT_MIN minutes (default 15). Exit 0 only when the plugin answered
# with a list in which every agent reports zero running workers. A failed call, an empty or
# malformed answer, or an agent without the counter is never read as «quiet»: exit 1, and the
# caller installs nothing. An old copy that is disposed mid-work can still write.
wait_min="${WAIT_MIN:-15}"
i=0
while :; do
  if ! out=$(bb agents list --json); then
    echo "cannot ask the plugin which agents are working" >&2
    exit 1
  fi
  if ! busy=$(printf '%s' "$out" | jq -er '
      if type != "array" then error("not a list")
      elif length == 0 then error("no agents listed")
      elif any(.[]; (.running | type) != "number") then error("an agent has no running counter")
      else [.[] | select(.running != 0) | "\(.name) \(.running)"] | join(", ") | if . == "" then "-" else . end
      end'); then
    echo "the plugin's answer about running workers could not be read" >&2
    exit 1
  fi
  [ "$busy" = "-" ] && exit 0
  if [ "$i" -ge "$((wait_min * 4))" ]; then
    echo "still busy after ${wait_min} min: $busy" >&2
    exit 1
  fi
  [ "$i" -eq 0 ] && echo "waiting for running workers: $busy" >&2
  i=$((i + 1))
  sleep 15
done
