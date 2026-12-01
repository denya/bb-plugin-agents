#!/bin/sh
# B-203: cut a batch release and keep the board in sync. Run from the main
# checkout on a clean main whose package.json already holds the new version
# and whose CHANGELOG has its section.
#   scripts/release.sh            tag v<package.json version>, push, close cards
# Every AGT-<n> key named in the commits since the previous tag moves to Done.
set -eu
version=$(jq -r .version package.json)
tag="v$version"
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "working tree not clean" >&2; exit 1; }
[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || { echo "not on main" >&2; exit 1; }
git rev-parse -q --verify "refs/tags/$tag" >/dev/null && { echo "$tag exists" >&2; exit 1; }
grep -qE "^## $version( |$)" CHANGELOG.md || { echo "CHANGELOG has no ## $version" >&2; exit 1; }
prev=$(git describe --tags --abbrev=0 2>/dev/null || true)
bun run check
bun run build
git push -q origin main
git tag "$tag"
git push -q origin "$tag"
keys=$(git log --format=%B ${prev:+"$prev"..}HEAD | grep -oE 'AGT-[0-9]+' | sort -u)
# Only cards whose work is finished (In Progress or In Review); a card left in
# Next or Backlog shipped only a part and stays open.
for k in $keys; do
  st=$(bb tasks show "$k" --json 2>/dev/null | jq -r '(.task // .).status // empty')
  case "$st" in
    in_progress|in_review) bb tasks update "$k" --status done >/dev/null && echo "$k → done" ;;
    *) echo "$k stays ${st:-unknown}" ;;
  esac
done
echo "released $tag (${prev:-start}..HEAD): $(echo $keys | wc -w | tr -d ' ') cards"
