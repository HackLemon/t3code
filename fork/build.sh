#!/bin/sh
# Builds the unsigned arm64 desktop app from the current checkout into release/.
# Needs fnm, corepack, and a Rust toolchain new enough for native/resource-monitor.
set -eu

cd "$(dirname "$0")/.."

export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
export RUSTUP_TOOLCHAIN="${RUSTUP_TOOLCHAIN:-1.95.0}"
# No update feed: the official updater would replace this build with an upstream release.
unset GITHUB_REPOSITORY T3CODE_DESKTOP_UPDATE_REPOSITORY

# Without Xcode 26, take the Apple Speech helper from an installed app: an official build, or else
# this fork's own.
if ! xcodebuild -version >/dev/null 2>&1; then
  # Looked for beside this checkout and in /Applications; set T3_FORK_APPLE_SPEECH_HELPER to override.
  helper="${T3_FORK_APPLE_SPEECH_HELPER:-}"
  for app_dir in "$PWD/.." /Applications; do
    candidate="$app_dir/T3 Code (Beta).app/Contents/Resources/apple-speech/t3-apple-speech"
    if [ -z "$helper" ] && [ -x "$candidate" ]; then helper=$candidate; fi
  done
  if [ -z "$helper" ]; then
    # The fork's copy is passed from build to build, so it fits only while its source is unchanged.
    fork_resources="${T3_FORK_INSTALL_PATH:-$PWD/../T3 Code (Fork).app}/Contents/Resources"
    fork_commit=$(awk '{ print $2 }' "$fork_resources/fork-build.txt" 2>/dev/null || true)
    if git diff --quiet "$fork_commit" HEAD -- native/apple-speech 2>/dev/null; then
      helper="$fork_resources/apple-speech/t3-apple-speech"
    fi
  fi
  if [ ! -x "$helper" ]; then
    echo "build: no Xcode, and no installed app has an Apple Speech helper matching this source" >&2
    exit 1
  fi
  export T3_FORK_APPLE_SPEECH_HELPER="$helper"
  export PATH="$PWD/fork/build-shims:$PATH"
fi

# Upstream derives the version from a stable tag pointing at HEAD and otherwise falls back to
# the manifests, which still carry the previous release. This branch sits a few commits past the
# tag, so name the release it is based on.
base_tag=$(/usr/bin/git describe --tags --abbrev=0 --match 'v[0-9]*.[0-9]*.[0-9]*' --exclude '*-*' 2>/dev/null ||
  git describe --tags --abbrev=0 --match 'v[0-9]*.[0-9]*.[0-9]*' --exclude '*-*')
export T3CODE_DESKTOP_VERSION="${T3CODE_DESKTOP_VERSION:-${base_tag#v}}"
echo "build: version $T3CODE_DESKTOP_VERSION"

# fork/auto-install.sh installs a build once this marker names it; drop it while building so a
# half-written archive is never picked up.
marker=release/fork-build.txt
rm -f "$marker"
commit=$(git rev-parse HEAD)

node_version=$(sed -n 's/.*"node": *"\([^"]*\)".*/\1/p' package.json | head -1)
fnm install "$node_version" >/dev/null
fnm exec --using="$node_version" -- corepack pnpm install --frozen-lockfile
fnm exec --using="$node_version" -- corepack pnpm dist:desktop:dmg:arm64
printf '%s %s\n' "$T3CODE_DESKTOP_VERSION" "$commit" > "$marker"
