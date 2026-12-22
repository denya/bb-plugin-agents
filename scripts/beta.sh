#!/bin/sh
# AGT-454 (D-071): the only way to install a private beta of Agents on the
# owner's machine. It installs only pushed main, and only when main holds every
# change of the build installed now, so installed ⊆ main ⊆ release: a beta or a
# release never takes back what the owner already runs. A change reaches the
# owner through main; a change he rejects is reverted in main.
#   sh scripts/beta.sh <n>     from the main checkout: builds <version>-beta.<n>
# BETA_DIR: where the clone goes (default $BB_THREAD_STORAGE, else ~/.bb/agents-betas).
# BETA_BUILD / BETA_WAIT / BETA_RELOAD replace the build, the wait for a quiet plugin and
# the reload (tests).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
n=${1:-}
case "$n" in "" | *[!0-9]*) echo "usage: sh scripts/beta.sh <beta number>" >&2; exit 2 ;; esac
not_main() {
  echo "beta: $1. A beta is installed only from pushed main: merge the branch into main through the gate (git push) and run again." >&2
  exit 1
}
[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || not_main "not on main"
[ -z "$(git status --porcelain --untracked-files=no)" ] || not_main "the tree has uncommitted changes"
git fetch -q origin main || not_main "git fetch origin failed"
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || not_main "HEAD is not origin/main"
# Everything installed now must be in main (content, not commit ancestry).
"${BUN:-bun}" --no-install "$here/beta-check.ts" || {
  echo "beta: this is not in main: merge it, or add it to scripts/beta-reworked.txt with the reason and its decision. Nothing installed." >&2
  exit 1
}
sha=$(git rev-parse HEAD)
version="$(jq -r .version package.json | sed 's/-.*//')-beta.$n"
dir="${BETA_DIR:-${BB_THREAD_STORAGE:-$HOME/.bb/agents-betas}}/agents-$version"
[ ! -e "$dir" ] || { echo "beta: $dir exists; pick the next number" >&2; exit 1; }
mkdir -p "$(dirname "$dir")"
git clone -q "$PWD" "$dir"
git -C "$dir" checkout -q -b "beta-$version" "$sha"
jq --arg v "$version" '.version = $v' "$dir/package.json" > "$dir/package.json.tmp"
mv "$dir/package.json.tmp" "$dir/package.json"
short=$(git rev-parse --short=8 HEAD)
git -C "$dir" -c user.name="$(git config user.name)" -c user.email="$(git config user.email)" \
  commit -q -am "Build private beta $version (main $short)"
(cd "$dir" && sh -c "${BETA_BUILD:-bun install --frozen-lockfile >/dev/null && bun run build >/dev/null}")
# AGT-604 (D-168): install over a quiet plugin only. The copy that is replaced may still
# write for a moment after it is disposed; with no work running there is nothing to lose.
sh -c "${BETA_WAIT:-sh $here/wait-idle.sh}" || {
  rm -rf "$dir"
  echo "beta: agents are busy; nothing installed. Run again when no work is running." >&2
  exit 1
}
bb plugin install "$dir" --yes
sh -c "${BETA_RELOAD:-sh $here/reload-when-idle.sh}"
echo "beta: agents $version from main $sha installed ($dir)"
