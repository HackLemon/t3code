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

## Building

`fork/build.sh` builds the unsigned arm64 desktop app into `release/`. It sets no update feed, so
the app does not replace itself with an upstream release. On a machine without Xcode 26 it reuses
the Apple Speech helper from an installed official build of the same version.

`fork/install.sh` installs that build beside this checkout as `T3 Code (Fork).app` under its own
bundle identifier. An unsigned build that keeps the official identifier is asked for the same
macOS privacy permission on every access, because the grant is tied to identifier plus signature.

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

`apps/web/src/fork/PinnedPanels.tsx` adds a row at the top of the sidebar for each web page and
shows that page over the main area when clicked. This is the place to plug in any tool that has
a web address.

Panels come from two places:

- **Add panel**, the last row. It asks for a name and an address and keeps the panel in this
  device's browser storage. A panel added this way has a remove button in its title bar.
- `apps/web/src/fork/pinnedPanels.local.json`, read at build time, for panels that should always
  be there. The file is ignored by Git (through `.git/info/exclude`, so `.gitignore` stays
  identical to upstream). Rebuild after changing it.

```json
[
  { "id": "dashboard", "label": "Dashboard", "url": "http://127.0.0.1:3000/" },
  { "source": "http://127.0.0.1:47330/<token>/panels" }
]
```

A `source` entry is an address that answers with a list of panels. It is read while the app
runs, every 30 seconds and whenever the window gets focus, so panels from it come and go without
a rebuild. A panel whose name is already taken is left out.

### Plugins

`fork/panel-bridge/bridge.mjs` is such a source. It reads Antigravity-style plugins, folders
under `~/.gemini/config/plugins` with an `mcp_config.json`, and serves each tool that carries an
MCP Apps page as a local web page. Installing a plugin is putting its folder there; the bridge
reads the folders again each time the list is asked for. One bridge serves every plugin, and a
plugin's own server starts when its panel is first opened.

```console
node fork/panel-bridge/bridge.mjs --print   # the address to put in "source"
node fork/panel-bridge/bridge.mjs           # run it; it must be running for the panels to load
```

`fork/panel-bridge/install-launch-agent.sh` runs the bridge at login (`--remove` undoes it).

Processes: the bridge is the only one that is always there. A plugin's server starts when its
panel is opened and is stopped after ten minutes without use, when the plugin's folder is
removed, and when the bridge itself ends.

The bridge listens on this computer only. Every address starts with a random token kept in
`~/.t3/panel-bridge/token`, because a panel can run the plugin's tools.

Pages on this computer load in a frame. Other pages load in the desktop app's webview, since
many sites refuse to be framed; they keep their own sign-in, separate from the built-in browser.
In a plain browser everything is framed, so such sites stay blank there.

Upstream files touched (two lines each):

- `apps/web/src/components/Sidebar.tsx`: renders `<PinnedPanelSidebarItems />`.
- `apps/web/src/routes/_chat.tsx`: renders `<PinnedPanelHost />`.

## Uninstalling

`fork/uninstall.sh` removes the installed app and the panel bridge with its launch agent, which
also ends every plugin server the bridge started. T3 Code's own data, the plugins and this
checkout stay.

## Telemetry

Not a code change. Set `T3CODE_TELEMETRY_ENABLED=false` in the shell profile; see
`docs/user/telemetry.md`.
