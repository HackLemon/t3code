#!/bin/sh
# Installs the app built by fork/build.sh beside this checkout as "T3 Code (Fork).app", and
# keeps the launchd background service (if installed) on the same version.
#   fork/install.sh                 install the latest build in release/ and sync the service
#   fork/install.sh --service-only  sync the background service to the already-installed app
#
# The build keeps upstream's bundle identifier. macOS ties privacy grants (such as access to
# removable volumes) to identifier plus signature, so an unsigned build sharing the official
# identifier is asked again on every access. This gives the installed copy its own identifier.
set -eu

cd "$(dirname "$0")/.."

service_only=0
if [ "${1:-}" = "--service-only" ]; then
  service_only=1
fi

bundle_id="${T3_FORK_BUNDLE_ID:-local.t3code.fork}"
target="${T3_FORK_INSTALL_PATH:-$PWD/../T3 Code (Fork).app}"
target="$(cd "$(dirname "$target")" && pwd)/$(basename "$target")"

# Pre-cache the pinned standalone runtime via curl when missing: Node's built-in undici fetch
# frequently times out against release-assets.githubusercontent.com under local proxies/TUNs,
# whereas curl succeeds and `t3 service install` reuses the cached, validated runtime directly.
prefetch_pinned_runtime() {
  _t3_home="$1"
  _version="$2"
  _versions_dir="$_t3_home/runtime/versions"
  _target_dir="$_versions_dir/$_version"
  if [ -f "$_target_dir/.install-complete" ] &&
    [ "$(cat "$_target_dir/.install-complete" 2>/dev/null || true)" = "$_version" ] &&
    [ -x "$_target_dir/t3" ]; then
    return 0
  fi
  case "$(uname -m)" in
    arm64) _arch="arm64" ;;
    x86_64) _arch="x64" ;;
    *) return 1 ;;
  esac
  _archive_name="t3-${_version}-darwin-${_arch}.tar.gz"
  _base_url="${T3CODE_RELEASE_BASE_URL:-https://github.com/pingdotgg/t3code/releases/download}/v${_version}"
  mkdir -p "$_versions_dir"
  _work_dir=$(mktemp -d "$_versions_dir/.staging-XXXXXX")
  if ! (
    set -eu
    curl -fsSL --retry 3 --connect-timeout 20 --max-time 60 \
      "${_base_url}/SHA256SUMS" -o "${_work_dir}/SHA256SUMS"
    _expected=$(awk -v f="$_archive_name" '$2 == f { print $1; exit }' "${_work_dir}/SHA256SUMS")
    [ -n "$_expected" ]
    echo "install: downloading pinned runtime ${_archive_name} via curl..."
    curl -fSL --retry 3 --connect-timeout 20 --max-time 300 \
      "${_base_url}/${_archive_name}" -o "${_work_dir}/${_archive_name}"
    _actual=$(shasum -a 256 "${_work_dir}/${_archive_name}" | awk '{ print $1 }')
    [ "$_actual" = "$_expected" ]
    mkdir -p "${_work_dir}/out"
    tar -xf "${_work_dir}/${_archive_name}" -C "${_work_dir}/out" --strip-components=1
    _reported=$("${_work_dir}/out/t3" --version)
    case "$_reported" in
      *"v${_version}") ;;
      *) exit 1 ;;
    esac
    printf '%s\n' "$_version" > "${_work_dir}/out/.install-complete"
    chmod 700 "${_work_dir}/out"
    rm -rf "$_target_dir"
    mv "${_work_dir}/out" "$_target_dir"
  ); then
    rm -rf "$_work_dir"
    return 1
  fi
  rm -rf "$_work_dir"
}

# Read the version encoded in the launchd plist ProgramArguments[0] (.../runtime/versions/<ver>/t3).
read_service_plist_version() {
  _plist="$1"
  _prog=$(/usr/libexec/PlistBuddy -c "Print :ProgramArguments:0" "$_plist" 2>/dev/null || true)
  printf '%s\n' "$_prog" | sed -n 's#.*/runtime/versions/\([^/]*\)/t3$#\1#p'
}

read_service_state_version() {
  _state="$1"
  sed -n 's/.*"activeVersion"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$_state" 2>/dev/null | head -1
}

if [ "$service_only" -eq 0 ]; then
  archive=$(ls -t release/T3-Code-*-arm64.zip 2>/dev/null | head -1)
  if [ -z "$archive" ]; then
    echo "install: no build in release/; run fork/build.sh first" >&2
    exit 1
  fi
  # Compare against the resolved path as plain text: the default target holds "..", and pgrep
  # reads "(Fork)" as a regex group, so neither matched the running app's command line.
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
  # fork/auto-install.sh compares this with release/fork-build.txt to find builds not yet installed.
  if [ -f release/fork-build.txt ]; then cp release/fork-build.txt "$app/Contents/Resources/fork-build.txt"; fi
  # Editing Info.plist voids the ad hoc signature; sign again, inner code first.
  codesign --force --deep --sign - "$app"

  rm -rf "$target"
  mv "$app" "$target"
  echo "install: $(basename "$archive") installed at $target ($bundle_id)"
fi

# Keep the standalone launchd background service (if installed) on the same version as the
# installed app, otherwise the newer bundled CLI hits ServerOwnsDatabaseError against an
# older running server when schema migrations exist.
service_plist="$HOME/Library/LaunchAgents/com.t3tools.t3code.service.plist"
if [ -f "$service_plist" ] && [ "${T3_FORK_SKIP_SERVICE_UPDATE:-0}" != "1" ]; then
  exec_name=$(/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" "$target/Contents/Info.plist" 2>/dev/null || true)
  app_version=$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$target/Contents/Info.plist" 2>/dev/null || true)
  app_bin="$target/Contents/MacOS/$exec_name"
  app_asar="$target/Contents/Resources/app.asar"
  cli_entry="$app_asar/apps/server/dist/bin.mjs"
  if [ -n "$exec_name" ] && [ -x "$app_bin" ] && [ -f "$app_asar" ] && [ -n "$app_version" ]; then
    t3_home="${T3CODE_HOME:-$HOME/.t3}"
    plist_version=$(read_service_plist_version "$service_plist")
    state_version=$(read_service_state_version "$t3_home/runtime/service-state.json")
    service_status=$(
      T3CODE_HOME="$t3_home" ELECTRON_RUN_AS_NODE=1 "$app_bin" "$cli_entry" service status 2>&1 || true
    )
    needs_update=0
    if printf '%s\n' "$service_status" | grep -q "Status: needs an update or repair"; then
      needs_update=1
    elif [ "$plist_version" != "$app_version" ] || [ "$state_version" != "$app_version" ]; then
      # Do not downgrade when the service is already newer than this app.
      if ! printf '%s\n' "$service_status" | grep -q "newer than this"; then
        needs_update=1
      fi
    fi

    if [ "$needs_update" -eq 1 ]; then
      if [ -n "${T3_BOOT_SERVICE_UNIT:-}" ]; then
        echo "install: handing background service update off to local.t3code.fork-auto-install..."
        launchctl kickstart "gui/$(id -u)/local.t3code.fork-auto-install" >/dev/null 2>&1 || true
      else
        echo "install: updating T3 Code background service to $app_version..."
        prefetch_pinned_runtime "$t3_home" "$app_version" ||
          echo "install: note: curl prefetch skipped; falling back to t3's own downloader." >&2
        # Preserve the existing service plist's PATH so running under launchd's minimal PATH
        # never strips user tools (claude, agy, homebrew, fnm, etc.) from the background service.
        existing_service_path=$(/usr/libexec/PlistBuddy -c "Print :EnvironmentVariables:PATH" "$service_plist" 2>/dev/null || true)
        service_path="${existing_service_path:+$existing_service_path:}$PATH"
        if ! PATH="$service_path" T3CODE_HOME="$t3_home" ELECTRON_RUN_AS_NODE=1 "$app_bin" "$cli_entry" service install; then
          echo "install: updating the background service to $app_version failed" >&2
          exit 1
        fi
        new_plist_version=$(read_service_plist_version "$service_plist")
        cli_version=$(T3CODE_HOME="$t3_home" ELECTRON_RUN_AS_NODE=1 "$app_bin" "$cli_entry" --version 2>/dev/null || true)
        echo "install: verified app=$app_version cli=$cli_version service=$new_plist_version"
      fi
    fi
  fi
fi
