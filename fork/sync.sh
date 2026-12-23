#!/bin/sh
# Weekly upstream sync for this fork.
#
#   main    mirrors upstream main and is never edited here.
#   custom  is the newest upstream stable release (vX.Y.Z) plus this fork's additions.
#
# After a clean sync it builds custom when release/ does not already hold a build of it.
#
# Exit codes: 0 up to date or merged cleanly (and built), 2 merge conflict left in the working
# tree, 1 anything else.
set -eu

cd "$(dirname "$0")/.."
# The partial clone needs a Git new enough to fetch missing files in one batch.
GIT=/usr/bin/git
[ -x "$GIT" ] || GIT=git

if [ -n "$("$GIT" status --porcelain --untracked-files=no)" ]; then
  echo "sync: working tree has uncommitted changes; commit or stash them first" >&2
  exit 1
fi

fork_repo=$("$GIT" remote get-url origin | sed -E 's#(git@github.com:|https://github.com/)##; s#\.git$##')

# GitHub times out or drops a transfer now and then; a scheduled run should not fail on one blip.
retry() {
  for attempt in 1 2 3; do
    "$@" && return
    [ "$attempt" -lt 3 ] || return 1
    sleep 20
  done
}

echo "sync: mirroring upstream main into $fork_repo"
retry gh repo sync "$fork_repo" --branch main

retry "$GIT" fetch --quiet upstream main --tags
latest=$("$GIT" tag -l 'v*' | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -1)
if [ -z "$latest" ]; then
  echo "sync: no stable release tag found" >&2
  exit 1
fi

"$GIT" checkout --quiet custom
if "$GIT" merge-base --is-ancestor "$latest" custom; then
  echo "sync: custom already includes $latest"
else
  echo "sync: merging $latest into custom"
  if ! "$GIT" merge --no-edit "$latest"; then
    echo "sync: merge conflict; resolve it, commit, then run fork/sync.sh again" >&2
    "$GIT" status --short | grep -E '^(UU|AA|DU|UD|AU|UA) ' >&2 || true
    exit 2
  fi
fi

"$GIT" push origin custom
echo "sync: done; custom is at $("$GIT" describe --tags --always custom)"

# Wake the independent launchd auto-installer so it applies the build as soon as no agent turn is active.
built=$(awk '{ print $2 }' release/fork-build.txt 2>/dev/null || true)
if [ "$built" = "$("$GIT" rev-parse HEAD)" ]; then
  echo "sync: release/ already holds a build of this commit"
else
  echo "sync: building custom"
  ./fork/build.sh || { echo "sync: build failed" >&2; exit 1; }
fi
launchctl kickstart "gui/$(id -u)/local.t3code.fork-auto-install" >/dev/null 2>&1 || true
