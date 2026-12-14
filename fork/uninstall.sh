#!/bin/sh
# Removes what this fork installed on this Mac: the panel bridge with its launch agent and every
# plugin server it started, and the installed app. Leaves T3 Code's own data (~/.t3/userdata),
# the plugins themselves and this checkout alone.
set -eu

cd "$(dirname "$0")/.."
target="${T3_FORK_INSTALL_PATH:-$PWD/../T3 Code (Fork).app}"

if pgrep -f "$target/Contents/MacOS/" >/dev/null 2>&1; then
  echo "uninstall: quit the running copy of $target first" >&2
  exit 1
fi

./fork/auto-install.sh --disable
# Stopping the agent ends the bridge, and the bridge ends its plugins' servers as it exits.
./fork/panel-bridge/install-launch-agent.sh --remove
# A bridge started by hand is not the agent's; end it too.
pkill -f "panel-bridge/bridge.mjs" 2>/dev/null || true
# The panel list and icons are the user's own; only the bridge's token and log go.
rm -f "$HOME/.t3/panel-bridge/token" "$HOME/.t3/panel-bridge/bridge.log"

rm -rf "$target"
echo "uninstall: removed $target and the panel bridge"
