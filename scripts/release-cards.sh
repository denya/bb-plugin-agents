#!/bin/sh
# AGT-180/AGT-466: after a release tag, the AGT cards named in its commits move to Done.
# Only finished work moves (In Progress or In Review); Done and Canceled stay.
# A card left in Backlog or Todo, one that cannot be read and one that fails to move
# are listed, and the script exits 1: a release never leaves the board stale silently.
#   release-cards.sh AGT-1 AGT-2 ...      (BB overrides the bb CLI, for tests)
bb=${BB:-bb}
unmoved=""
for k in "$@"; do
  st=$("$bb" tasks show "$k" --json 2>/dev/null | jq -r '(.task // .).status // empty' 2>/dev/null)
  case "$st" in
    in_progress|in_review)
      if "$bb" tasks update "$k" --status done >/dev/null 2>&1; then echo "$k → done"
      else unmoved="$unmoved $k(${st}: update failed)"; fi ;;
    done|canceled) echo "$k already $st" ;;
    *) unmoved="$unmoved $k(${st:-unreadable})" ;;
  esac
done
if [ -n "$unmoved" ]; then
  echo "cards not moved to Done:$unmoved — move them by hand or say why they stay open" >&2
  exit 1
fi
