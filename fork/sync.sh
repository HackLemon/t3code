#!/bin/sh
# Weekly upstream sync for this fork.
#
#   main    mirrors upstream main and is never edited here.
#   custom  is the newest upstream stable release (vX.Y.Z) plus this fork's additions.
#
# Exit codes: 0 up to date or merged cleanly, 2 merge conflict left in the working tree,
# 1 anything else.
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

echo "sync: mirroring upstream main into $fork_repo"
gh repo sync "$fork_repo" --branch main

"$GIT" fetch --quiet upstream main --tags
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
