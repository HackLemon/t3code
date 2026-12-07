#!/usr/bin/env node
// The panel list for T3 Code's pinned panels. It serves plugins (MCP servers whose tools carry
// an MCP Apps page, the format Antigravity plugins use) as local web pages, and passes on the
// plain web addresses listed in ~/.t3/panel-bridge/panels.json. No dependencies.
// fork/panel-bridge/README.md says how to add a panel.
//
//   node fork/panel-bridge/bridge.mjs            start on 127.0.0.1:47330
//   node fork/panel-bridge/bridge.mjs --print    print the address of the panel list and exit
//
// Every address starts with a random token kept in ~/.t3/panel-bridge/token. Pages can run the
// plugins' tools, so nothing is served without it, and the server only listens on this computer.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve, sep } from "node:path";

const PORT = Number(process.env.T3_PANEL_BRIDGE_PORT ?? 47330);
const PLUGIN_DIRS = (process.env.T3_PANEL_BRIDGE_PLUGINS ?? join(homedir(), ".t3/plugins"))
  .split(":")
  .filter(Boolean);
const STATE_DIR = join(homedir(), ".t3/panel-bridge");
const TOKEN_PATH = join(STATE_DIR, "token");
const PANELS_PATH = join(STATE_DIR, "panels.json");
const ICON_TYPES = { ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon" };
const REQUEST_TIMEOUT_MS = 120_000;
// A plugin nobody has used for this long gives its server process back; the next use starts it again.
const IDLE_STOP_MS = Number(process.env.T3_PANEL_BRIDGE_IDLE_MINUTES ?? 10) * 60_000;
const UI_MIME_TYPE = "text/html;profile=mcp-app";
const RESTARTED = "The plugin's server restarted. Try again.";
/** The call never reached the plugin, so it is safe to send it again to the new server. */
const notSent = () => Object.assign(new Error(RESTARTED), { notSent: true });

function loadToken() {
  if (existsSync(TOKEN_PATH)) return readFileSync(TOKEN_PATH, "utf8").trim();
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const token = randomBytes(24).toString("hex");
  writeFileSync(TOKEN_PATH, token + "\n", { mode: 0o600 });
  return token;
}

const TOKEN = loadToken();
const ORIGIN = `http://127.0.0.1:${PORT}`;

if (process.argv.includes("--print")) {
  console.log(`${ORIGIN}/${TOKEN}/panels`);
  process.exit(0);
}

/** One MCP server over stdio: newline-delimited JSON-RPC. Started on first use. */
class McpServer {
  constructor(pluginRoot, definition) {
    this.pluginRoot = pluginRoot;
    this.definition = definition;
    this.nextId = 1;
    this.pending = new Map();
    this.ready = null;
    this.lastUsed = 0;
  }

  stop(reason = RESTARTED) {
    const child = this.child;
    this.child = undefined;
    this.ready = null;
    this.retiring = false;
    retiringServers.delete(this);
    // Calls still waiting would otherwise hang until REQUEST_TIMEOUT_MS: nothing answers them any more.
    for (const { reject } of this.pending.values()) reject(new Error(reason));
    this.pending.clear();
    if (!child || child.exitCode !== null) return;
    child.kill();
    // A server that ignores the first signal must not outlive the bridge.
    setTimeout(() => child.exitCode === null && child.kill("SIGKILL"), 3_000).unref();
  }

  /**
   * Replaced by a fresh server after the plugin's files changed: new calls already go to the new one,
   * so this one answers the calls it was given and then ends.
   */
  retire() {
    this.closed = true;
    if (!this.child || this.pending.size === 0) return this.stop();
    this.retiring = true;
    retiringServers.add(this);
    // A call that never answers must not keep the old process forever.
    setTimeout(() => this.retiring && this.stop(), REQUEST_TIMEOUT_MS + 1_000).unref();
  }

  settled() {
    if (this.retiring && this.pending.size === 0) this.stop();
  }

  stopIfIdle(now) {
    if (this.child && this.pending.size === 0 && now - this.lastUsed > IDLE_STOP_MS) this.stop();
  }

  start() {
    const substitute = (value) => String(value).replaceAll("${PLUGIN_ROOT}", this.pluginRoot);
    const child = spawn(substitute(this.definition.command), (this.definition.args ?? []).map(substitute), {
      cwd: this.pluginRoot,
      env: {
        ...process.env,
        ...Object.fromEntries(
          Object.entries(this.definition.env ?? {}).map(([key, value]) => [key, substitute(value)]),
        ),
      },
      stdio: ["pipe", "pipe", "inherit"],
    });
    this.child = child;
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) this.receive(line);
      }
    });
    const stop = (reason) => {
      // An old server exiting after a restart must not take the new one's state with it.
      if (this.child !== child) return;
      this.child = undefined;
      this.ready = null;
      for (const { reject } of this.pending.values()) reject(new Error(reason));
      this.pending.clear();
    };
    child.on("exit", () => stop("The plugin's server stopped."));
    child.on("error", (error) => stop(`The plugin's server could not start: ${error.message}`));
    return this.send("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [UI_MIME_TYPE] } } },
      clientInfo: { name: "t3code-panel-bridge", version: "1.0.0" },
    }).then(() => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    });
  }

  receive(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id !== undefined && message.method !== undefined) {
      // The server asks the client for something (sampling, roots). This bridge offers none.
      this.child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Not supported" } }) + "\n",
      );
      return;
    }
    const waiting = this.pending.get(message.id);
    if (!waiting) return;
    this.pending.delete(message.id);
    if (message.error) waiting.reject(Object.assign(new Error(message.error.message), { rpc: message.error }));
    else waiting.resolve(message.result);
    this.settled();
  }

  send(method, params) {
    // Stopped between starting and sending: the caller tries again and reaches the new server.
    if (!this.child) return Promise.reject(notSent());
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The plugin did not answer ${method} in time.`));
        this.settled();
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => (clearTimeout(timer), resolve(value)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async request(method, params) {
    // Replaced or removed: starting it again would leave a process nobody stops.
    if (this.closed) throw notSent();
    this.lastUsed = Date.now();
    this.ready ??= this.start();
    try {
      await this.ready;
    } catch (error) {
      // Stopped while starting: the call itself was never sent.
      if (error.message === RESTARTED) throw notSent();
      throw error;
    }
    return this.send(method, params);
  }
}

/** plugin name -> { root, signature, displayName, servers: Map<server name, McpServer> } */
const plugins = new Map();
/** Servers replaced after a file change that are still answering calls they were given. */
const retiringServers = new Set();

/**
 * Reads the plugin folders again, so a plugin that was added, changed or removed shows up
 * without restarting the bridge. A plugin whose files did not change keeps its running server.
 */
function syncPlugins() {
  const found = new Set();
  for (const directory of PLUGIN_DIRS) {
    if (!existsSync(directory)) continue;
    for (const name of readdirSync(directory).sort()) {
      const root = join(directory, name);
      const configPath = join(root, "mcp_config.json");
      if (found.has(name) || !existsSync(configPath)) continue;
      found.add(name);
      try {
        const configText = readFileSync(configPath, "utf8");
        // The newest change time is part of it, so an edited plugin gets a fresh server.
        const signature = `${root}\n${configText}\n${newestChange(root)}`;
        if (plugins.get(name)?.signature === signature) continue;
        // Changed files: calls in flight finish on the old server, new calls start the new one.
        for (const server of plugins.get(name)?.servers.values() ?? []) server.retire();
        plugins.delete(name);
        const definitions = JSON.parse(configText).mcpServers ?? {};
        let displayName = name;
        let logo = null;
        try {
          const manifest = JSON.parse(readFileSync(join(root, "plugin.json"), "utf8"));
          displayName = manifest.displayName || name;
          // Only a file inside the plugin's own folder is served as its icon.
          const logoPath = typeof manifest.logo === "string" ? resolve(root, manifest.logo) : null;
          if (logoPath?.startsWith(root + sep) && ICON_TYPES[extname(logoPath).toLowerCase()] && existsSync(logoPath)) {
            logo = logoPath;
          }
        } catch {
          // A plugin without plugin.json is shown under its folder name.
        }
        plugins.set(name, {
          root,
          signature,
          displayName,
          logo,
          servers: new Map(
            Object.entries(definitions)
              .filter(([, definition]) => typeof definition?.command === "string")
              .map(([server, definition]) => [server, new McpServer(root, definition)]),
          ),
        });
      } catch (error) {
        console.error(`bridge: skipped ${name}: ${error.message}`);
      }
    }
  }
  for (const name of [...plugins.keys()]) if (!found.has(name)) stopPlugin(name);
}

const UNWATCHED_FOLDERS = new Set(["node_modules", ".git", "workspace"]);
// A plugin's own data folder changes while it runs (saved state, logs); that is not new code.
const UNWATCHED_TOP_FOLDERS = new Set(["data"]);

/** When a plugin's own files last changed. Dependencies, its data and its working folder do not count. */
function newestChange(folder, depth = 0) {
  let newest = 0;
  let entries = [];
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return newest;
  }
  for (const entry of entries) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      const unwatched = UNWATCHED_FOLDERS.has(entry.name) || (depth === 0 && UNWATCHED_TOP_FOLDERS.has(entry.name));
      if (depth < 4 && !unwatched) newest = Math.max(newest, newestChange(path, depth + 1));
    } else if (entry.isFile()) {
      try {
        newest = Math.max(newest, statSync(path).mtimeMs);
      } catch {
        // A file removed while reading the folder counts as no change.
      }
    }
  }
  return newest;
}

function stopPlugin(name) {
  for (const server of plugins.get(name)?.servers.values() ?? []) {
    server.closed = true;
    server.stop();
  }
  plugins.delete(name);
}

// Also notices a removed plugin when no app is asking for the panel list.
setInterval(() => {
  syncPlugins();
  const now = Date.now();
  for (const plugin of plugins.values()) for (const server of plugin.servers.values()) server.stopIfIdle(now);
}, 60_000).unref();

syncPlugins();

const resourceUriOf = (tool) => tool?._meta?.ui?.resourceUri ?? tool?._meta?.["ui/resourceUri"];

/** The tools a plugin marks as a place of their own in the host, or else its first UI tool. */
function panelTools(tools) {
  const withUi = tools.filter((tool) => typeof resourceUriOf(tool) === "string");
  const global = withUi.filter((tool) =>
    (tool._meta?.["com.google.antigravity/ui"]?.entrypoints ?? []).some((entry) => entry?.type === "global"),
  );
  return global.length > 0 ? global : withUi.slice(0, 1);
}

/**
 * A plugin's panels, asked for once and kept until its files change. Asking every time would
 * keep every plugin's server running for as long as an app shows the panel list.
 */
async function panelsOf(pluginName, plugin) {
  if (plugin.panels) return plugin.panels;
  const panels = [];
  for (const [serverName, server] of plugin.servers) {
    try {
      const { tools = [] } = await server.request("tools/list", {});
      for (const tool of panelTools(tools)) {
        const entry = (tool._meta?.["com.google.antigravity/ui"]?.entrypoints ?? []).find(
          (candidate) => candidate?.type === "global",
        );
        panels.push({
          id: `plugin-${pluginName}-${serverName}-${tool.name}`,
          label: entry?.title || tool.title || plugin.displayName,
          url: `${ORIGIN}/${TOKEN}/p/${encodeURIComponent(pluginName)}/${encodeURIComponent(serverName)}/${encodeURIComponent(tool.name)}`,
          ...(plugin.logo ? { icon: `${ORIGIN}/${TOKEN}/icon/plugin/${encodeURIComponent(pluginName)}` } : {}),
        });
      }
      // A server with nothing to show has no reason to stay up until it idles out.
      if (panels.length === 0) server.stop();
    } catch (error) {
      console.error(`bridge: ${pluginName}/${serverName} has no panels: ${error.message}`);
      // Not kept: the plugin may only have failed to start this once.
      return panels;
    }
  }
  plugin.panels = panels;
  return panels;
}

/** Plain web addresses from panels.json: [{ "id", "label", "url", "icon"? }]. */
function listedPanels() {
  let entries;
  try {
    entries = JSON.parse(readFileSync(PANELS_PATH, "utf8"));
  } catch {
    return [];
  }
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry) => {
    const { id, label, url, icon } = entry ?? {};
    if (typeof id !== "string" || typeof label !== "string" || !/^https?:\/\//.test(url ?? "")) return [];
    const panel = { id, label, url };
    // An icon is a web address, or a file on this computer that the bridge then serves.
    if (/^https?:\/\//.test(icon ?? "")) panel.icon = icon;
    else if (typeof icon === "string" && iconFile(icon)) {
      panel.icon = `${ORIGIN}/${TOKEN}/icon/panel/${encodeURIComponent(id)}`;
    }
    return [panel];
  });
}

function iconFile(path) {
  const file = isAbsolute(path) ? path : join(STATE_DIR, path);
  return ICON_TYPES[extname(file).toLowerCase()] && existsSync(file) ? file : null;
}

async function listPanels() {
  syncPlugins();
  const lists = await Promise.all([...plugins].map(([name, plugin]) => panelsOf(name, plugin)));
  return [...listedPanels(), ...lists.flat()];
}

const HOST_PAGE = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>__TITLE__</title>
<style>
  /* Canvas follows the color scheme, so a dark app does not flash white while the page loads. */
  html { color-scheme: light dark; }
  html, body { margin: 0; height: 100%; background: Canvas; }
  iframe { display: block; width: 100%; height: 100%; border: 0; }
  #status { font: 13px system-ui, sans-serif; color: #888; padding: 16px; }
</style>
</head>
<body>
<div id="status">Loading…</div>
<script type="module">
const { rpcUrl, tool } = __CONFIG__;
const status = document.getElementById("status");

async function rpc(method, params) {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  const body = await response.json();
  if (body.error) throw new Error(body.error.message ?? "The plugin reported an error.");
  return body.result;
}

const dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
let frame;
const post = (message) => frame.contentWindow.postMessage({ jsonrpc: "2.0", ...message }, "*");

const handlers = {
  "ui/initialize": (params) => ({
    protocolVersion: params?.protocolVersion ?? "2026-01-26",
    hostInfo: { name: "t3code-panel-bridge", version: "1.0.0" },
    hostCapabilities: { serverTools: {}, serverResources: {}, openLinks: {}, logging: {} },
    hostContext: {
      theme: dark ? "dark" : "light",
      displayMode: "inline",
      availableDisplayModes: ["inline"],
      platform: "desktop",
      locale: navigator.language,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      containerDimensions: { width: window.innerWidth, height: window.innerHeight },
      toolInfo: { tool },
    },
  }),
  "tools/call": (params) => rpc("tools/call", params),
  "tools/list": (params) => rpc("tools/list", params ?? {}),
  "resources/read": (params) => rpc("resources/read", params),
  "resources/list": (params) => rpc("resources/list", params ?? {}),
  "ui/open-link": (params) => {
    if (/^https?:/.test(params?.url ?? "")) window.open(params.url, "_blank", "noopener");
    return {};
  },
  "ui/request-display-mode": () => ({ mode: "inline" }),
  // A panel has no conversation behind it, so there is nowhere to send these.
  "ui/message": () => ({}),
  "ui/update-model-context": () => ({}),
  ping: () => ({}),
};

async function open() {
  post({ method: "ui/notifications/tool-input", params: { arguments: {} } });
  try {
    post({ method: "ui/notifications/tool-result", params: await rpc("tools/call", { name: tool.name, arguments: {} }) });
  } catch (error) {
    post({
      method: "ui/notifications/tool-result",
      params: { isError: true, content: [{ type: "text", text: String(error.message ?? error) }] },
    });
  }
}

window.addEventListener("message", async (event) => {
  if (!frame || event.source !== frame.contentWindow) return;
  const message = event.data;
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") return;
  if (message.id === undefined) {
    if (message.method === "ui/notifications/initialized") await open();
    return;
  }
  const handler = handlers[message.method];
  if (!handler) {
    post({ id: message.id, error: { code: -32601, message: "Not supported in a panel: " + message.method } });
    return;
  }
  try {
    post({ id: message.id, result: await handler(message.params) });
  } catch (error) {
    post({ id: message.id, error: { code: -32000, message: String(error.message ?? error) } });
  }
});

try {
  const resource = await rpc("resources/read", { uri: tool.resourceUri });
  const content = resource.contents?.[0];
  const html = content?.text ?? (content?.blob ? new TextDecoder().decode(Uint8Array.from(atob(content.blob), (c) => c.charCodeAt(0))) : "");
  if (!html) throw new Error("The plugin has no page to show.");
  frame = document.createElement("iframe");
  // No allow-same-origin: the plugin's page must not reach this page or the bridge's address.
  frame.setAttribute("sandbox", "allow-scripts allow-forms allow-popups allow-modals allow-downloads");
  frame.srcdoc = html;
  status.replaceWith(frame);
} catch (error) {
  status.textContent = String(error.message ?? error);
}
</script>
</body>
</html>`;

function send(response, status, body, headers = {}) {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  response.writeHead(status, {
    "content-type": typeof body === "string" ? "text/html; charset=utf-8" : "application/json",
    "cache-control": "no-store",
    ...headers,
  });
  response.end(payload);
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
      if (body.length > 8 * 1024 * 1024) reject(new Error("Request too large"));
    });
    request.on("end", () => resolve(body));
    request.on("error", reject);
  });
}

const ALLOWED_RPC_METHODS = new Set(["tools/call", "tools/list", "resources/read", "resources/list"]);

const httpServer = createServer(async (request, response) => {
  try {
    // A page on another site could aim a browser here under its own host name.
    if (request.headers.host !== `127.0.0.1:${PORT}` && request.headers.host !== `localhost:${PORT}`) {
      return send(response, 403, { error: "forbidden" });
    }
    const segments = new URL(request.url, ORIGIN).pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (segments[0] !== TOKEN) return send(response, 404, { error: "not found" });
    const [, route, pluginName, serverName, toolName] = segments;

    if (route === "panels" && request.method === "GET") {
      // Any page that already knows the token may read the list; the list holds nothing else.
      return send(response, 200, await listPanels(), { "access-control-allow-origin": "*" });
    }

    if (route === "icon" && request.method === "GET") {
      // segments: token, "icon", "plugin" | "panel", name
      let file = null;
      if (pluginName === "plugin") file = plugins.get(serverName)?.logo ?? null;
      if (pluginName === "panel") {
        try {
          const entry = JSON.parse(readFileSync(PANELS_PATH, "utf8")).find((panel) => panel?.id === serverName);
          file = typeof entry?.icon === "string" ? iconFile(entry.icon) : null;
        } catch {
          file = null;
        }
      }
      if (!file) return send(response, 404, { error: "no icon" });
      response.writeHead(200, {
        "content-type": ICON_TYPES[extname(file).toLowerCase()],
        "cache-control": "no-cache",
        "access-control-allow-origin": "*",
        // An SVG opened on its own must not run script under this address.
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
        "x-content-type-options": "nosniff",
      });
      return response.end(readFileSync(file));
    }

    // Opening or reloading a panel picks up an edited plugin at once, without waiting for a poll.
    if (route === "p") syncPlugins();
    const server = plugins.get(pluginName)?.servers.get(serverName);
    if (!server) return send(response, 404, { error: "unknown plugin" });
    // The plugin may restart while this request is read; a call that was never sent goes to the new server.
    const call = async (method, params) => {
      try {
        return await server.request(method, params);
      } catch (error) {
        const fresh = plugins.get(pluginName)?.servers.get(serverName);
        if (!error.notSent || !fresh || fresh === server) throw error;
        return fresh.request(method, params);
      }
    };

    if (route === "p" && request.method === "GET") {
      const { tools = [] } = await call("tools/list", {});
      const tool = tools.find((candidate) => candidate.name === toolName);
      const resourceUri = resourceUriOf(tool);
      if (!tool || typeof resourceUri !== "string") return send(response, 404, { error: "unknown panel" });
      const config = {
        rpcUrl: `${ORIGIN}/${TOKEN}/rpc/${encodeURIComponent(pluginName)}/${encodeURIComponent(serverName)}`,
        tool: { name: tool.name, title: tool.title, description: tool.description, inputSchema: tool.inputSchema, resourceUri },
      };
      const title = String(tool.title ?? pluginName).replace(/[<&]/g, "");
      return send(
        response,
        200,
        HOST_PAGE.replace("__TITLE__", title).replace("__CONFIG__", JSON.stringify(config).replace(/</g, "\\u003c")),
      );
    }

    if (route === "rpc" && request.method === "POST") {
      // Only this bridge's own pages may call tools.
      if (request.headers.origin !== ORIGIN) return send(response, 403, { error: "forbidden" });
      const { method, params } = JSON.parse(await readBody(request));
      if (!ALLOWED_RPC_METHODS.has(method)) return send(response, 400, { error: { message: "Method not allowed" } });
      try {
        return send(response, 200, { result: await call(method, params ?? {}) });
      } catch (error) {
        return send(response, 200, { error: { message: error.message, ...(error.rpc ?? {}) } });
      }
    }

    return send(response, 404, { error: "not found" });
  } catch (error) {
    return send(response, 500, { error: { message: String(error.message ?? error) } });
  }
});

httpServer.listen(PORT, "127.0.0.1", () => {
  console.log(`bridge: ${plugins.size} plugin(s) from ${PLUGIN_DIRS.join(", ")}`);
  console.log(`bridge: listening on ${ORIGIN} (panel list: /<token>/panels)`);
});

// However the bridge ends, its plugins' servers end with it.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => process.exit(0));
}
process.on("exit", () => {
  for (const plugin of plugins.values()) for (const server of plugin.servers.values()) server.child?.kill("SIGKILL");
  for (const server of retiringServers) server.child?.kill("SIGKILL");
});
