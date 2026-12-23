# Fork additions

What this fork adds on top of upstream T3 Code. The additions live in new files, and upstream
files only import from them, which keeps upstream merges conflict-free.

## Branches

- `main` mirrors upstream `main` and is never edited here.
- `custom` is the newest upstream stable release (`vX.Y.Z`) plus the additions below. Build and
  run this branch. It follows stable releases rather than `main` so the app's data stays
  compatible with the official stable build.

`fork/sync.sh` updates both: it mirrors `main`, then merges the newest stable tag into `custom`
and pushes. It exits 2 and leaves the conflict in place when the merge does not apply cleanly.
After a clean sync it runs `fork/build.sh` unless `release/` already holds a build of `custom`.

## Automatic updates

A weekly T3 Code scheduled task runs `fork/sync.sh` and resolves merge conflicts. Installing
cannot happen directly inside the T3 background service, because installing replaces the app and
restarts that service. `fork/auto-install.sh --enable` adds an independent launch agent that checks
every minute (and is woken immediately by `fork/sync.sh` after a build).

- When `release/fork-build.txt` names a build the installed app does not carry, `fork/auto-install.sh`
  waits until no agent turn is active (`statev2.sqlite` read-only check) and the user is not
  actively typing in T3 Code (either another app is frontmost or idle >= 2 minutes), then gracefully
  stops `T3 Code (Fork).app`, runs `fork/install.sh` (which updates the app and background service
  while preserving the service's full `PATH`), and reopens the app in the background.
- On every macOS launch of `T3 Code (Fork).app`, `apps/desktop/src/fork/StartupServiceSync.ts`
  (called from `apps/desktop/src/app/DesktopApp.ts`) also verifies whether the `com.t3tools.t3code.service`
  background service lags behind the app's bundled CLI version, and automatically upgrades it in
  place without requiring any manual terminal commands.
- `--disable` removes the auto-install launch agent.

## Building

`fork/build.sh` builds the unsigned arm64 desktop app into `release/`. It sets no update feed, so
the app does not replace itself with an upstream release. On a machine without Xcode 26 it reuses
the Apple Speech helper from an installed official build, or else from the installed
`T3 Code (Fork).app`. The fork's copy is used only while upstream has not changed the helper's
source; after such a change the build stops until an official build or Xcode 26 is available.

`fork/install.sh` installs that build beside this checkout as `T3 Code (Fork).app` under its own
bundle identifier. An unsigned build that keeps the official identifier is asked for the same
macOS privacy permission on every access, because the grant is tied to identifier plus signature.
If the standalone background service (`com.t3tools.t3code.service`) is installed and behind the
newly installed app version, `fork/install.sh` pre-caches the matching pinned runtime with `curl`
(avoiding Node `undici` connect timeouts against GitHub release assets), preserves the existing
service plist's `PATH`, and runs `service install` from the new app so the background server stays
in sync with the bundled `t3` CLI (otherwise schema migrations trigger `ServerOwnsDatabaseError`).
If invoked from inside the T3 service (`T3_BOOT_SERVICE_UNIT` set), `fork/install.sh` kicks off
`local.t3code.fork-auto-install` to apply the service update from outside the service automatically.
Set `T3_FORK_SKIP_SERVICE_UPDATE=1` to skip the service check.

The build takes its version from the stable tag this branch is based on. Upstream only does that
when the tag points at HEAD and otherwise uses the manifests, which carry the previous release.

T3 Connect needs the public account settings in a root `.env.local` (not committed):
`T3CODE_RELAY_URL`, `T3CODE_CLERK_PUBLISHABLE_KEY`, `T3CODE_CLERK_JWT_TEMPLATE` and
`T3CODE_CLERK_CLI_OAUTH_CLIENT_ID`. Without them the build has no T3 Connect sign-in.

## Importing Antigravity conversations

T3 Code imports Claude Code, Codex and Pi history but not Antigravity's. `fork/import-antigravity.py`
writes each local Antigravity conversation as a Claude Code session file under the workspace it
ran in (dry run unless `--write`), keeping only the visible user and assistant text. T3 Code's
own import (Settings > About > Welcome page) then lists them with their project. Titles are kept
as they are; `--title-prefix` marks them when that is wanted. The files also show up in Claude
Code's own session list.

## Pinned panels

`apps/web/src/fork/PinnedPanels.tsx` adds a row under the sidebar's search box, in a "面板"
section, for each panel and shows the panel's web page over the main area when clicked. Each row
has the panel's own icon, or its first letter when it has none.

The app has no control for adding panels. The list comes from the panel bridge, read while the
app runs (every 30 seconds and whenever the window gets focus), so panels come and go without a
rebuild. `fork/panel-bridge/README.md` is the guide for adding one, written for an agent: a web
address goes in `~/.t3/panel-bridge/panels.json`, a plugin goes in `~/.t3/plugins/`.

The app learns the bridge's address at build time from
`apps/web/src/fork/pinnedPanels.local.json`, which is ignored by Git (through
`.git/info/exclude`, so `.gitignore` stays identical to upstream):

```json
[{ "source": "http://127.0.0.1:47330/<token>/panels" }]
```

`node fork/panel-bridge/bridge.mjs --print` prints that address. The file may also hold panels
of its own, as `{ "id", "label", "url", "icon" }`; those need a rebuild to change.

Pages on this computer load in a frame. Other pages load in the desktop app's webview, since
many sites refuse to be framed; they keep their own sign-in, separate from the built-in browser.
In a plain browser everything is framed, so such sites stay blank there.

Upstream files touched (a few lines each):

- `apps/web/src/components/Sidebar.tsx`: renders `<PinnedPanelSidebarItems />` inside the fixed
  header after the search box, and the two sections below.
- `apps/web/src/routes/_chat.tsx`: renders `<PinnedPanelHost />`.

## Sidebar sections

`apps/web/src/fork/SidebarSections.tsx` lays the sidebar out like Codex: small muted section
labels "面板", "项目" and "最近", each folding on click (remembered in the browser's local
storage). "项目" shows only with Labs → Boring sidebar on; folding it hides the folder tree that
follows it (and the "已收尾" shelf inside it) with a sibling selector, so the upstream list is
untouched. "最近" lists the ten threads with the latest activity across projects, newest first,
leaving out workflow steps and threads titled `[工作流]`; a row shows the thread's status when it
has one and otherwise the time it is sorted by. Its rows only open the thread; right-click
actions stay on the rows in the project folders.

### The bridge

`fork/panel-bridge/bridge.mjs` serves plugins (MCP servers whose tools carry an MCP Apps page,
the format Antigravity plugins use) as local web pages and passes on the addresses in
`panels.json`. `fork/panel-bridge/install-launch-agent.sh` runs it at login (`--remove` undoes
it).

Processes: the bridge is the only one that is always there. A plugin's server starts when its
panel is opened and is stopped after ten minutes without use, when the plugin's folder is
removed, and when the bridge itself ends.

The bridge listens on this computer only. Every address starts with a random token kept in
`~/.t3/panel-bridge/token`, because a panel can run the plugin's tools.

## Uninstalling

`fork/uninstall.sh` removes the installed app and the panel bridge with its launch agent, which
also ends every plugin server the bridge started. T3 Code's own data, the plugins in
`~/.t3/plugins` and this checkout stay.

## Telemetry

Not a code change. Set `T3CODE_TELEMETRY_ENABLED=false` in the shell profile; see
`docs/user/telemetry.md`.
