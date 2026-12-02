#!/bin/sh
# Runs the panel bridge at login and restarts it if it stops (macOS).
#   fork/panel-bridge/install-launch-agent.sh            install and start
#   fork/panel-bridge/install-launch-agent.sh --remove   stop and remove
set -eu

label="local.t3code.panel-bridge"
plist="$HOME/Library/LaunchAgents/$label.plist"
domain="gui/$(id -u)"

launchctl bootout "$domain/$label" 2>/dev/null || true
# bootout returns before the old bridge is gone, and bootstrap fails while it still exists.
tries=0
while launchctl print "$domain/$label" >/dev/null 2>&1 && [ "$tries" -lt 20 ]; do
  sleep 0.5
  tries=$((tries + 1))
done
if [ "${1:-}" = "--remove" ]; then
  rm -f "$plist"
  echo "panel bridge: launch agent removed"
  exit 0
fi

bridge="$(cd "$(dirname "$0")" && pwd)/bridge.mjs"
node_path="${T3_PANEL_BRIDGE_NODE:-$(command -v node)}"
log_dir="$HOME/.t3/panel-bridge"
mkdir -p "$log_dir" "$HOME/Library/LaunchAgents"

# launchd starts with a bare PATH; plugins start their own tools, so pass the caller's along.
cat > "$plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>$node_path</string>
    <string>$bridge</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$PATH</string>
    <key>HOME</key><string>$HOME</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$log_dir/bridge.log</string>
  <key>StandardErrorPath</key><string>$log_dir/bridge.log</string>
</dict>
</plist>
PLIST

launchctl bootstrap "$domain" "$plist"
echo "panel bridge: launch agent installed ($plist), log in $log_dir/bridge.log"
