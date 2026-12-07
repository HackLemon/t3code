# Adding a panel to T3 Code's sidebar

For an agent asked to "add X to the sidebar" or "install this plugin". There is no button for
this in the app: a panel is added by writing files, and it shows up within 30 seconds, with no
rebuild and no restart.

There are two kinds of panel. Pick by what you have.

## A web address

For anything that already has a page: a local dashboard, a hosted tool.

Edit `~/.t3/panel-bridge/panels.json`, a JSON array. Add one object:

```json
[
  { "id": "dashboard", "label": "Dashboard", "url": "http://127.0.0.1:3000/", "icon": "icons/dashboard.svg" }
]
```

| Field   | Meaning                                                                                  |
| ------- | ---------------------------------------------------------------------------------------- |
| `id`    | Unique among panels. Lowercase letters, digits and hyphens.                              |
| `label` | The name in the sidebar. A panel whose label is already taken is left out.               |
| `url`   | `http://` or `https://`.                                                                 |
| `icon`  | Optional. A web address, or an image file (`.svg`, `.png`, `.jpg`, `.webp`, `.ico`): an absolute path, or a path under `~/.t3/panel-bridge/`. Without one the panel shows its first letter. |

Keep the entries that are already there. To remove a panel, delete its object.

A page on this computer loads in a frame, so it must allow framing. Any other page loads in the
desktop app's own webview and keeps its own sign-in.

## A plugin

For a tool with its own logic: an MCP server whose tools carry an MCP Apps page. This is the
format Antigravity plugins use, so one of those usually works after the changes listed below.

Put a folder in `~/.t3/plugins/`:

```text
~/.t3/plugins/<name>/
  plugin.json        { "name", "displayName", "logo": "assets/logo.svg" }
  mcp_config.json    { "mcpServers": { "<server>": { "command", "args", "env" } } }
  ...                the server and its page
```

- `mcp_config.json` starts the server over stdio. `${PLUGIN_ROOT}` in `command`, `args` and `env`
  becomes the plugin's folder. Use an absolute path for `command`: the bridge runs at login with
  a short `PATH`.
- A tool becomes a panel when it names a page (`_meta.ui.resourceUri`) and is marked as a place
  of its own (`_meta["com.google.antigravity/ui"].entrypoints` holds `{ "type": "global" }`). If
  no tool is marked, the first tool with a page is used.
- The panel's name is the entry point's `title`, then the tool's `title`, then `displayName`.
  Its icon is `logo`, which must be a file inside the plugin's folder.
- The panel calls the tool with no arguments when it opens, and hands the result to the page.

To remove a plugin, delete its folder. Its server is stopped.

### Changing a plugin

Edit its files in place. The bridge notices a changed file (anything outside `node_modules`,
`.git`, `workspace` and the plugin's top-level `data` folder) and starts the plugin's server
afresh the next time the panel is opened or reloaded, and within a minute otherwise. Calls the
old server already received still get their answers from it.

Keep what the plugin writes while it runs (saved state, results, logs) in `data/`, in
`workspace/` or outside its folder. A write anywhere else counts as a code change and restarts
its server. If the plugin builds its page, build it, then press
the reload button in the panel's title bar. A panel that is open keeps showing its old page
until it is reloaded.

### Bringing over an Antigravity plugin

Copy the folder from `~/.gemini/config/plugins/<name>/` (leave the original in place), then
check these:

1. **Anything that drives Antigravity**, such as starting a conversation through its
   `agentapi`. Use T3 Code's command line instead: `t3 thread start --provider <id> --model
   <slug> --title <title> <project> <message>` starts a thread and prints its ID. A project with
   no default model needs `--provider` and `--model`.
2. **Text in the page** that names Antigravity.
3. **Absolute paths** that point into `~/.gemini/config/plugins/`, in `mcp_config.json` and in
   any MCP configuration the plugin hands to an agent.
4. **Messages to "the conversation"** (`app.sendMessage`, `ui/update-model-context`). A panel has
   no conversation behind it. The bridge accepts these and drops them, so give the page another
   way, such as starting a thread.

Rebuild the page if the plugin builds one, then open the panel and try each action.

## Checking

```console
curl -s "$(node <checkout>/fork/panel-bridge/bridge.mjs --print)"
```

prints the panels the app will show. A plugin that is missing from the list failed to start or
has no tool with a page; `~/.t3/panel-bridge/bridge.log` says which.

## How it runs

One process, the bridge (`bridge.mjs`), serves every panel on `127.0.0.1:47330` and is started
at login by a launch agent. A plugin's server starts when its panel is first opened and is
stopped after ten minutes without use, when its folder is removed, and when the bridge ends.
Every address starts with a random token kept in `~/.t3/panel-bridge/token`, because a panel can
run the plugin's tools. Do not put that token in anything that leaves this computer.
