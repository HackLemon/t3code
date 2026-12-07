#!/bin/sh
# Installs the app built by fork/build.sh beside this checkout as "T3 Code (Fork).app".
#
# The build keeps upstream's bundle identifier. macOS ties privacy grants (such as access to
# removable volumes) to identifier plus signature, so an unsigned build sharing the official
# identifier is asked again on every access. This gives the installed copy its own identifier.
set -eu

cd "$(dirname "$0")/.."

bundle_id="${T3_FORK_BUNDLE_ID:-local.t3code.fork}"
target="${T3_FORK_INSTALL_PATH:-$PWD/../T3 Code (Fork).app}"
archive=$(ls -t release/T3-Code-*-arm64.zip 2>/dev/null | head -1)
if [ -z "$archive" ]; then
  echo "install: no build in release/; run fork/build.sh first" >&2
  exit 1
fi
# Compare against the resolved path as plain text: the default target holds "..", and pgrep
# reads "(Fork)" as a regex group, so neither matched the running app's command line.
target="$(cd "$(dirname "$target")" && pwd)/$(basename "$target")"
if ps -axo command= | TARGET_MACOS="$target/Contents/MacOS/" \
  awk 'index($0, ENVIRON["TARGET_MACOS"]) == 1 { found = 1 } END { exit !found }'; then
  echo "install: quit the running copy of $target first" >&2
  exit 1
fi

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
ditto -x -k "$archive" "$stage"
app=$(ls -d "$stage"/*.app | head -1)

plist="$app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier $bundle_id" "$plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleDisplayName T3 Code (Fork)" "$plist" 2>/dev/null ||
  /usr/libexec/PlistBuddy -c "Add :CFBundleDisplayName string T3 Code (Fork)" "$plist"
# Editing Info.plist voids the ad hoc signature; sign again, inner code first.
codesign --force --deep --sign - "$app"

rm -rf "$target"
mv "$app" "$target"
echo "install: $(basename "$archive") installed at $target ($bundle_id)"
