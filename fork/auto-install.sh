#!/bin/sh
# Installs the newest fork/build.sh build once T3 Code (Fork) is not running, so upstream
# releases that fork/sync.sh builds reach the installed app without a manual step.
#   fork/auto-install.sh             install now if a new build is waiting and the app is quit
#   fork/auto-install.sh --enable    run it every few minutes from a launch agent (macOS)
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
  <key>StartInterval</key><integer>300</integer>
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

target="${T3_FORK_INSTALL_PATH:-$PWD/../T3 Code (Fork).app}"
target="$(cd "$(dirname "$target")" && pwd)/$(basename "$target")"
built=$(cat release/fork-build.txt 2>/dev/null || true)
[ -n "$built" ] || exit 0
installed=$(cat "$target/Contents/Resources/fork-build.txt" 2>/dev/null || true)
[ "$built" != "$installed" ] || exit 0
version=${built%% *}

if ps -axo command= | TARGET_MACOS="$target/Contents/MacOS/" \
  awk 'index($0, ENVIRON["TARGET_MACOS"]) == 1 { found = 1 } END { exit !found }'; then
  mkdir -p "$state_dir"
  if [ "$(cat "$state_dir/notified" 2>/dev/null || true)" != "$built" ]; then
    printf '%s\n' "$built" > "$state_dir/notified"
    notify "$version 已打包好，退出 T3 Code 后会自动安装"
  fi
  exit 0
fi

mkdir -p "$state_dir"
echo "auto-install: $(date '+%F %T') installing $built"
if ./fork/install.sh; then
  notify "已更新到 $version，可以重新打开了"
else
  # Retried every run; tell the user once per build.
  if [ "$(cat "$state_dir/failed" 2>/dev/null || true)" != "$built" ]; then
    printf '%s\n' "$built" > "$state_dir/failed"
    notify "自动安装 $version 失败，日志在 ~/.t3/fork-auto-install/auto-install.log"
  fi
  exit 1
fi
