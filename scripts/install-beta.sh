#!/bin/sh
# AGT-438: the one way to put a private beta of Agents on the owner's machine.
# A beta is built only from main, and only when it keeps every change of the
# build installed now (scripts/beta-check.ts --into the new beta), so a beta or
# a release can never take back what the owner already runs.
#   scripts/install-beta.sh <n>     from a clean main: builds <version>-beta.<n>
# AGENTS_BETA_DIR (default ~/.bb/agents-betas) holds the beta clones; the
# previous one stays there for a rollback (bb plugin install <its folder>).
set -eu
n=${1:-}
case "$n" in "" | *[!0-9]*) echo "usage: scripts/install-beta.sh <beta number>" >&2; exit 2 ;; esac
[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || { echo "install-beta: not on main; merge the fix into main first" >&2; exit 1; }
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "install-beta: main has uncommitted changes; commit and merge them first" >&2; exit 1; }
sha=$(git rev-parse HEAD)
version="$(jq -r .version package.json | sed 's/-.*//')-beta.$n"
dir="${AGENTS_BETA_DIR:-$HOME/.bb/agents-betas}/agents-$version"
[ ! -e "$dir" ] || { echo "install-beta: $dir exists; pick the next number" >&2; exit 1; }
mkdir -p "$(dirname "$dir")"
git clone -q "$PWD" "$dir"
git -C "$dir" checkout -q -b "beta-$version" "$sha"
jq --arg v "$version" '.version = $v' "$dir/package.json" > "$dir/package.json.tmp"
mv "$dir/package.json.tmp" "$dir/package.json"
git -C "$dir" -c user.name="$(git config user.name)" -c user.email="$(git config user.email)" \
  commit -q -am "Build private beta $version (main ${sha%"${sha#?????????}"})"
# Nothing the owner runs now may be left out of the new beta.
bun scripts/beta-check.ts --into "$dir" || { echo "install-beta: nothing installed; $dir kept for a look" >&2; exit 1; }
(cd "$dir" && bun install --frozen-lockfile >/dev/null && bun run build >/dev/null)
bb plugin install "$dir" --yes
echo "install-beta: agents $version from main $sha installed ($dir)"
