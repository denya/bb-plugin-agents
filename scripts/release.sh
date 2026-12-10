#!/bin/sh
# B-203: cut a batch release and keep the board in sync. Run from the main
# checkout on a clean main whose package.json already holds the new version
# and whose CHANGELOG has its section.
#   scripts/release.sh            tag v<package.json version>, publish, close cards,
#                                 then print the release line (scripts/release-notify.sh;
#                                 RELEASE_NOTIFY_AGENT=<name> asks that agent instead)
# Every AGT-<n> key named in the commits since the previous tag moves to Done.
# D-084 (AGT-458): origin is the private repository; this script alone writes to the
# public one (remote `public`): main and the tag, then the GitHub release page, and only
# for a commit Security attested (scripts/audit-status.sh). Without the attestation
# nothing is tagged or published.
set -eu
version=$(jq -r .version package.json)
tag="v$version"
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "working tree not clean" >&2; exit 1; }
[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || { echo "not on main" >&2; exit 1; }
git rev-parse -q --verify "refs/tags/$tag" >/dev/null && { echo "$tag exists" >&2; exit 1; }
grep -qE "^## $version( |$)" CHANGELOG.md || { echo "CHANGELOG has no ## $version" >&2; exit 1; }
prev=$(git describe --tags --abbrev=0 2>/dev/null || true)
# The release commit is fixed now: what is checked and built is what is tagged,
# never a later HEAD of main or another worker's commit (v0.2.93, 01.12).
sha=$(git rev-parse HEAD)
# AGT-438: nothing of the installed private beta may be missing from main.
bun scripts/beta-check.ts || { echo "the installed beta has changes main lacks; nothing tagged" >&2; exit 1; }
bun run check
bun run build
[ "$(git rev-parse HEAD)" = "$sha" ] || { echo "HEAD moved during the build; nothing tagged" >&2; exit 1; }
public_url=$(git remote get-url public 2>/dev/null) || { echo "no remote public (the public repository); nothing tagged" >&2; exit 1; }
# Pushes exactly this commit; refused when origin/main moved on (fetch, rebase, run again).
git push -q origin "$sha:refs/heads/main" || { echo "main moved on origin; nothing tagged" >&2; exit 1; }
sh "$(dirname "$0")/audit-status.sh" "$sha" || { echo "$sha is not audited; nothing tagged or published" >&2; exit 1; }
git tag "$tag" "$sha"
tagged=$(git rev-parse "$tag^{commit}")
[ "$tagged" = "$sha" ] || { echo "$tag points to $tagged, not $sha" >&2; git tag -d "$tag" >/dev/null; exit 1; }
# One push: public main and the tag together (the pre-push hook checks the attestation again).
git push -q public "$sha:refs/heads/main" "refs/tags/$tag" || { echo "push to public failed; $tag stays local" >&2; exit 1; }
remote=$(git ls-remote public "refs/tags/$tag" | cut -f1)
[ "$remote" = "$sha" ] || { echo "remote $tag is $remote, not $sha" >&2; exit 1; }
git push -q origin "refs/tags/$tag" || echo "warning: $tag not pushed to origin" >&2
# The GitHub release page in the public repository, from this version's CHANGELOG section.
notes=$(awk -v v="$version" '$0 ~ "^## "v"( |$)" {on=1; next} on && /^## / {exit} on' CHANGELOG.md)
repo=$(printf '%s\n' "$public_url" | sed -E 's#^.*github\.com[:/]##; s#\.git$##; s#/$##')
printf '%s\n' "$notes" | gh release create "$tag" -R "$repo" --verify-tag --title "$tag" --notes-file - >/dev/null \
  || echo "warning: release page for $tag not created (gh release create $tag -R $repo)" >&2
keys=$(git log --format=%B ${prev:+"$prev"..}"$sha" | grep -oE 'AGT-[0-9]+' | sort -u)
# Only cards whose work is finished (In Progress or In Review); a card left in
# Next or Backlog shipped only a part and stays open.
for k in $keys; do
  st=$(bb tasks show "$k" --json 2>/dev/null | jq -r '(.task // .).status // empty')
  case "$st" in
    in_progress|in_review) bb tasks update "$k" --status done >/dev/null && echo "$k → done" ;;
    *) echo "$k stays ${st:-unknown}" ;;
  esac
done
echo "released $tag = $sha (${prev:-start}..): $(echo $keys | wc -w | tr -d ' ') cards"
# AGT-225/AGT-295: the release line (or the opt-in ask); a failed notify only warns.
sh "$(dirname "$0")/release-notify.sh" "$version" CHANGELOG.md || echo "warning: release notify failed" >&2
