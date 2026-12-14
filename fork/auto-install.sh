#!/bin/sh
# Automatically installs the newest fork/build.sh build and keeps the background service in sync
# with zero manual steps.
#   fork/auto-install.sh             check now and install/sync when no agent turn is active
#   fork/auto-install.sh --enable    run it every minute from a launch agent (macOS)
#   fork/auto-install.sh --disable   remove that launch agent
#
# It runs from launchd rather than from T3 Code because installing replaces the app and restarts
# the background service, which would end any agent that tried it from inside.
set -eu

cd "$(dirname "$0")/.."
checkout=$PWD
label="local.t3code.fork-auto-install"
plist="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"
state_dir="$HOME/.t3/fork-auto-install"
bundle_id="${T3_FORK_BUNDLE_ID:-local.t3code.fork}"

case "${1:-}" in
--enable | --disable)
  launchctl bootout "$domain/$label" 2>/dev/null || true
  if [ "$1" = "--disable" ]; then
    rm -f "$plist"
    echo "auto-install: launch agent removed"
    exit 0
  fi
  mkdir -p "$state_dir" "$HOME/Library/LaunchAgents"
  # macOS refuses launchd's /bin/sh access to external volumes such as the one holding this
  # checkout, but keeps a grant given to node (the panel bridge's runtime); start through it.
  node_path="${T3_FORK_AUTO_INSTALL_NODE:-$(command -v node)}"
  cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>$node_path</string>
    <string>-e</string>
    <string>process.exit(require("child_process").spawnSync("/bin/sh", [process.argv[1]], { stdio: "inherit" }).status ?? 1)</string>
    <string>$checkout/fork/auto-install.sh</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key><string>$HOME</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>StartInterval</key><integer>60</integer>
  <key>StandardOutPath</key><string>$state_dir/auto-install.log</string>
  <key>StandardErrorPath</key><string>$state_dir/auto-install.log</string>
</dict>
</plist>
PLIST
  launchctl bootstrap "$domain" "$plist"
  echo "auto-install: launch agent installed ($plist), log in $state_dir/auto-install.log"
  exit 0
  ;;
esac

notify() {
  osascript -e "display notification \"$1\" with title \"T3 Code (Fork)\"" >/dev/null 2>&1 || true
}

read_service_plist_version() {
  _plist="$1"
  _prog=$(/usr/libexec/PlistBuddy -c "Print :ProgramArguments:0" "$_plist" 2>/dev/null || true)
  printf '%s\n' "$_prog" | sed -n 's#.*/runtime/versions/\([^/]*\)/t3$#\1#p'
}

read_service_state_version() {
  _state="$1"
  sed -n 's/.*"activeVersion"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$_state" 2>/dev/null | head -1
}

# True when $1 is strictly older than $2 (or empty), using version sort.
version_older() {
  [ -z "$1" ] && return 0
  [ "$1" = "$2" ] && return 1
  _first=$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -1)
  [ "$_first" = "$1" ]
}

# Read-only SQLite check so we never restart the background service mid-turn.
has_active_agent_runs() {
  _db="${T3CODE_HOME:-$HOME/.t3}/userdata/statev2.sqlite"
  [ -f "$_db" ] || return 1
  _count=$(/usr/bin/python3 - "$_db" <<'PY' 2>/dev/null || echo 0
import sqlite3, sys
try:
    con = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True, timeout=0.5)
    row = con.execute(
        "SELECT COUNT(*) FROM orchestration_v2_projection_runs "
        "WHERE status IN ('running', 'queued', 'pending', 'starting')"
    ).fetchone()
    con.close()
    print(row[0] if row else 0)
except Exception:
    print(0)
PY
  )
  [ "${_count:-0}" -gt 0 ]
}

app_pids() {
  ps -axo pid=,command= | TARGET_MACOS="$1/Contents/MacOS/" \
    awk '{
      pid = $1
      sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "")
      if (index($0, ENVIRON["TARGET_MACOS"]) == 1) print pid
    }'
}

is_app_running() {
  [ -n "$(app_pids "$1")" ]
}

frontmost_bundle_id() {
  /usr/bin/lsappinfo info -only bundleid "$(/usr/bin/lsappinfo front 2>/dev/null || true)" 2>/dev/null |
    sed -n 's/.*"CFBundleIdentifier"="\([^"]*\)".*/\1/p' || true
}

hid_idle_seconds() {
  /usr/sbin/ioreg -c IOHIDSystem 2>/dev/null |
    awk '/HIDIdleTime/ { print int($NF / 1000000000); exit }' || echo 0
}

target="${T3_FORK_INSTALL_PATH:-$PWD/../T3 Code (Fork).app}"
target="$(cd "$(dirname "$target")" && pwd)/$(basename "$target")"
t3_home="${T3CODE_HOME:-$HOME/.t3}"
service_plist="$HOME/Library/LaunchAgents/com.t3tools.t3code.service.plist"

built=$(cat release/fork-build.txt 2>/dev/null || true)
installed=$(cat "$target/Contents/Resources/fork-build.txt" 2>/dev/null || true)
needs_app_install=0
if [ -n "$built" ] && [ "$built" != "$installed" ]; then
  needs_app_install=1
fi

installed_app_version=""
needs_service_sync=0
if [ "$needs_app_install" -eq 0 ] && [ -f "$target/Contents/Info.plist" ] && [ -f "$service_plist" ]; then
  installed_app_version=$(/usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" "$target/Contents/Info.plist" 2>/dev/null || true)
  plist_version=$(read_service_plist_version "$service_plist")
  state_version=$(read_service_state_version "$t3_home/runtime/service-state.json")
  if [ -n "$installed_app_version" ] &&
    { version_older "$plist_version" "$installed_app_version" || version_older "$state_version" "$installed_app_version"; }; then
    needs_service_sync=1
  fi
fi

[ "$needs_app_install" -eq 1 ] || [ "$needs_service_sync" -eq 1 ] || exit 0

mkdir -p "$state_dir"
lock_dir="$state_dir/.lock"
if ! mkdir "$lock_dir" 2>/dev/null; then
  lock_pid=$(cat "$lock_dir/pid" 2>/dev/null || true)
  if [ -n "$lock_pid" ] && kill -0 "$lock_pid" 2>/dev/null; then
    exit 0
  fi
  rm -rf "$lock_dir"
  mkdir "$lock_dir" 2>/dev/null || exit 0
fi
printf '%s\n' "$$" > "$lock_dir/pid"
trap 'rm -rf "$lock_dir"' EXIT

# Never cut off an in-flight agent run; retry automatically on the next 60s tick.
if has_active_agent_runs; then
  exit 0
fi

if [ "$needs_app_install" -eq 1 ]; then
  version=${built%% *}
  was_running=0
  pids=$(app_pids "$target")
  if [ -n "$pids" ]; then
    front_id=$(frontmost_bundle_id)
    idle_sec=$(hid_idle_seconds)
    # Wait while the user is actively typing in T3 Code; once they switch away or step back for
    # 2 minutes, gracefully restart and reopen in the background.
    if [ "$front_id" = "$bundle_id" ] && [ "${idle_sec:-0}" -lt 120 ]; then
      exit 0
    fi
    was_running=1
    echo "auto-install: $(date '+%F %T') gracefully stopping running app before installing $built"
    for pid in $pids; do
      kill -TERM "$pid" 2>/dev/null || true
    done
    waited=0
    while is_app_running "$target" && [ "$waited" -lt 20 ]; do
      sleep 1
      waited=$((waited + 1))
    done
    if is_app_running "$target"; then
      echo "auto-install: $(date '+%F %T') app did not exit within 20s; will retry next tick"
      exit 0
    fi
  fi

  echo "auto-install: $(date '+%F %T') installing $built"
  if ./fork/install.sh; then
    rm -f "$state_dir/failed" "$state_dir/notified"
    if [ "$was_running" -eq 1 ]; then
      /usr/bin/open -g -a "$target" >/dev/null 2>&1 || true
      notify "已自动更新到 $version 并重启（应用、CLI 与后台服务已同步）"
    else
      notify "已自动更新到 $version（应用、CLI 与后台服务已同步）"
    fi
  else
    if [ "$was_running" -eq 1 ] && [ -d "$target" ] && ! is_app_running "$target"; then
      /usr/bin/open -g -a "$target" >/dev/null 2>&1 || true
    fi
    # Retried every run; tell the user once per build.
    if [ "$(cat "$state_dir/failed" 2>/dev/null || true)" != "$built" ]; then
      printf '%s\n' "$built" > "$state_dir/failed"
      notify "自动安装 $version 失败，日志在 ~/.t3/fork-auto-install/auto-install.log"
    fi
    exit 1
  fi
elif [ "$needs_service_sync" -eq 1 ]; then
  echo "auto-install: $(date '+%F %T') syncing background service to $installed_app_version"
  if ./fork/install.sh --service-only; then
    rm -f "$state_dir/failed-service"
    notify "后台服务与命令已自动同步到 $installed_app_version"
  else
    if [ "$(cat "$state_dir/failed-service" 2>/dev/null || true)" != "$installed_app_version" ]; then
      printf '%s\n' "$installed_app_version" > "$state_dir/failed-service"
      notify "自动同步后台服务到 $installed_app_version 失败，日志在 ~/.t3/fork-auto-install/auto-install.log"
    fi
    exit 1
  fi
fi
