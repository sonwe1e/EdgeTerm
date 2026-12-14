// Visual evidence for the UI refinement: the surfaces the font-chain gate
// does not reach. Real App, real stores, real production CSS — the IPC
// boundary is an explicit synthetic fixture. Unknown commands are recorded
// and answered with an empty value so the remaining evidence can be captured,
// but they fail the run at the end rather than silently passing the gate.
//
// Pictures for a human, numbers for the machine. Each popover scene also runs
// the reusable audit in layout-audit.mjs, and its measured geometry, row
// rhythm, status-bar trigger metrics and text contrast land in the manifest
// under `layout`. Missing selectors are collected without aborting the other
// scenes, then fail the run alongside failed layout assertions and page errors.
//
// Boundaries: the stubbed IPC proves nothing about WebView2, GPU renderers,
// real servers or other platforms' engines. It proves what the front end
// draws given the state the store is handed.
import { build } from "vite";
import { createRequire } from "node:module";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { auditLayout } from "./layout-audit.mjs";

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const resultsArg = process.argv[2] ?? "";
if (!/^[a-z0-9-]+$/.test(resultsArg)) {
  console.error(
    "usage: node scripts/check-refinement-shots.mjs <results-name> [--only=scene1,scene2]",
  );
  process.exit(2);
}
const onlyArg = process.argv.slice(3).find((arg) => arg.startsWith("--only="));
const onlyScenes = onlyArg
  ? new Set(
      onlyArg
        .slice("--only=".length)
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean),
    )
  : null;
const wantsScene = (name) => !onlyScenes || onlyScenes.has(name);
const wantsAny = (...names) => !onlyScenes || names.some((name) => onlyScenes.has(name));
const outDir = path.join(repoRoot, ".tmp", "records", "refinement-shots", resultsArg);
const buildDir = path.join(repoRoot, ".tmp", "refinement-shots-build", `dist-${resultsArg}`);
// Optional copies of the earlier tab component and stylesheet let a visual
// comparison keep all other source, fixture data and viewport settings equal.
const tabBaselineDir = process.env.REFINEMENT_TAB_BASELINE_DIR?.trim();

// The fixture entry: the real App over the permissive stub, with helpers the
// driver uses to put the stores into each state before a shot.
const entryId = "\0refinement-shots-fixture.js";
const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import App from ${JSON.stringify(path.join(repoRoot, "src/App.tsx"))};
import { useStore } from ${JSON.stringify(path.join(repoRoot, "src/store.ts"))};
import { useAgents } from ${JSON.stringify(path.join(repoRoot, "src/agents/model.ts"))};
import { useFileTransfers } from ${JSON.stringify(path.join(repoRoot, "src/fileTransfers.ts"))};
import ${JSON.stringify(path.join(repoRoot, "src/styles.css"))};

const calls = [], unknown = [];

// Deterministic, synthetic files reached through the production Filer. The
// PNG is encoded by the browser, then decoded through the real Blob preview
// path; no external image, editable copy or upload watcher is involved.
const imageName = "preview-1280x720.png";
const logName = "worker.log";
const logSize = 8 * 1024 * 1024 * 1024;
const logContent = Array.from({ length: 180 }, (_, index) =>
  "[INFO] step " + String(index + 1).padStart(4, "0") +
  " | synthetic worker | loss=" + (0.25 / (index + 1)).toFixed(6) +
  " | checkpoint=" + (index % 30 === 29 ? "saved" : "pending")
).join("\\n") + "\\n[INFO] latest result: ready\\n";
const logLength = new TextEncoder().encode(logContent).length;
let imageBytes;
const readPreviewImage = async () => {
  if (!imageBytes) {
    const canvas = document.createElement("canvas");
    canvas.width = 1280;
    canvas.height = 720;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("canvas unavailable for synthetic PNG");
    context.fillStyle = "#16212e";
    context.fillRect(0, 0, canvas.width, canvas.height);
    const colors = ["#699edf", "#67b9a7", "#d5b477", "#b198d3"];
    for (let index = 0; index < colors.length; index += 1) {
      context.fillStyle = colors[index];
      context.fillRect(64 + index * 296, 208, 264, 320);
    }
    context.fillStyle = "#e6edf3";
    context.font = "36px monospace";
    context.fillText("Synthetic image preview", 64, 104);
    context.font = "24px monospace";
    context.fillText("1280 x 720  |  Read-only fixture", 64, 152);
    context.fillText("Fit / 100% / zoom / pan", 64, 620);
    imageBytes = new Promise((resolve, reject) => canvas.toBlob((blob) =>
      blob ? resolve(blob.arrayBuffer()) : reject(new Error("PNG encoding failed")), "image/png"));
  }
  return imageBytes;
};
const listingAt = (folder) => ({
  path: folder,
  entries: [imageName, logName].map((name) => ({
    name, path: folder + "/" + name, isDir: false, isSymlink: false,
    size: name === logName ? logSize : 32768, modified: 1700000000,
    permissions: 420, owner: "dev", group: "dev",
  })),
  truncated: false, source: "synthetic fixture",
});

// Synthetic host vitals: each sample moves a little, so the resource
// popover's sparklines have a trend to draw instead of a flat line. The
// field names follow ResourceMetrics (GPU and NPU both present).
let sampleTick = 0;
const resourceSample = () => {
  const phase = [
    { cpu: 18.2, memory: 0.41, down: 812000, up: 96000, gpu: 31 },
    { cpu: 22.9, memory: 0.43, down: 1940000, up: 143000, gpu: 44 },
    { cpu: 15.6, memory: 0.42, down: 642000, up: 51000, gpu: 27 },
    { cpu: 27.4, memory: 0.46, down: 2680000, up: 388000, gpu: 63 },
    { cpu: 20.1, memory: 0.44, down: 1210000, up: 205000, gpu: 38 },
  ][sampleTick++ % 5];
  const totalMemory = 33554432000;
  return {
    status: "ok",
    cpuPercent: phase.cpu, cpuStatus: "ok",
    memory: { usedBytes: totalMemory * phase.memory, totalBytes: totalMemory }, memoryStatus: "ok",
    capacity: { usedBytes: 348966912000, totalBytes: 512110190592, mount: "/" }, capacityStatus: "ok",
    diskReadBps: 1887436, diskWriteBps: 524288, diskStatus: "ok",
    networkReceiveBps: phase.down, networkSendBps: phase.up, networkStatus: "ok",
    gpus: [{ index: 0, name: "NVIDIA GeForce RTX 4090", utilization: phase.gpu,
      usedBytes: 5368709120, totalBytes: 25769803776, temperature: 64 }],
    gpuStatus: "ok",
    npus: [{ index: 0, name: "Ascend 910B", utilization: phase.cpu + 12,
      usedBytes: 9663676416, totalBytes: 67108864000, temperature: 58 }],
    npuStatus: "ok",
  };
};

// One queue covering the states the transfer popover lays out: a running
// upload under a rate limit, a failed upload with per-file reasons, and a
// completed download.
const transferOptions = { requests: 4, chunkKib: 256, files: 2, durable: false, tar: false, rateLimitBps: 0 };
const route = (local, remote, upload = true, itemCount = 1) => ({
  direction: upload ? "upload" : "download", firstUpload: upload, local, remote,
  server: "dev@build-box:22", protocol: "SFTP", itemCount,
});
const transferJobs = [
  { revision: 7, id: "shot-transfer-running", sessionId: "shot-ssh",
    name: "artifacts/edge-1.2.6-x64.tar.zst", status: "running", phase: "upload",
    context: route("C:/build/artifacts/edge-1.2.6-x64.tar.zst", "/work/releases/edge-1.2.6-x64.tar.zst", true, 9),
    transferred: 26214400, total: 58720256, completedFiles: 4, totalFiles: 9,
    failedFiles: [], error: null, attempt: 1,
    options: Object.assign({}, transferOptions, { rateLimitBps: 8388608 }) },
  { revision: 2, id: "shot-transfer-queued", sessionId: "shot-ssh",
    name: "docs/site-2026-11.zip", status: "queued", phase: "upload",
    context: route("C:/build/docs/site-2026-11.zip", "/work/site/site-2026-11.zip", true, 3),
    transferred: 0, total: 73400320, completedFiles: 0, totalFiles: 3,
    failedFiles: [], error: null, attempt: 0,
    options: Object.assign({}, transferOptions, { files: 3 }) },
  { revision: 4, id: "shot-transfer-failed", sessionId: "shot-ssh",
    name: "models/vfi-weights.bin", status: "error", phase: "upload",
    context: route("C:/models/vfi-weights.bin", "/work/models/vfi-weights.bin"),
    transferred: 1073741824, total: 4294967296, completedFiles: 0, totalFiles: 1,
    failedFiles: ["models/vfi-weights.bin: permission denied (os error 13)",
      "models/vfi-weights.bin.part: no space left on device"],
    error: { code: "sftp", message: "Permission denied", retryable: true }, attempt: 3,
    options: Object.assign({}, transferOptions, { files: 1 }) },
  { revision: 12, id: "shot-transfer-complete", sessionId: "shot-ssh",
    name: "logs/2026-10-15.tar.gz", status: "complete", phase: "download",
    context: route("C:/logs/2026-10-15.tar.gz", "/work/logs/2026-10-15.tar.gz", false),
    transferred: 187695104, total: 187695104, completedFiles: 1, totalFiles: 1,
    failedFiles: [], error: null, attempt: 1,
    options: Object.assign({}, transferOptions, { files: 1 }) },
];
const senderCommands = [
  { id: "shot-status", name: "System status", text: "uptime", ending: "lf", scope: { type: "global" } },
  { id: "shot-disk", name: "Disk usage", text: "df -h", ending: "lf", scope: { type: "global" } },
  { id: "shot-logs", name: "Recent application logs", text: "journalctl -u app -n 50", ending: "lf", scope: { type: "global" } },
];

// A local forward and a dynamic (SOCKS5) one: the two shapes the tunnel
// cards render differently.
const tunnelRows = [
  { id: "shot-tunnel-local", owner: "shot-ssh", address: "10.0.0.5:22",
    spec: { direction: "local", listenHost: "127.0.0.1", listenPort: 41606,
      targetHost: "127.0.0.1", targetPort: 6006, name: "Experiment A · TensorBoard" },
    requestedListenPort: 0, localPortInUse: false,
    targetConnection: { status: "failed", error: "Connection refused" },
    status: "listening", error: null, connections: 0, sentBytes: 1867000, receivedBytes: 24118000 },
  { id: "shot-tunnel-dynamic", owner: "shot-ssh", address: "10.0.0.5:22",
    spec: { direction: "dynamic", listenHost: "127.0.0.1", listenPort: 1080,
      targetHost: null, targetPort: null },
    requestedListenPort: 1080, localPortInUse: false, targetConnection: null,
    status: "listening", error: null, connections: 7, sentBytes: 941000, receivedBytes: 6204000 },
];
const discoveredPorts = { status: "ok", truncated: false, ports: [
  { host: "0.0.0.0", port: 6006, process: "tensorboard" },
  { host: "127.0.0.1", port: 5432, process: "postgres" },
  { host: "::", port: 6379, process: "redis-server" },
] };
let serial = 0;
window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
window.__TAURI_INTERNALS__ = {
  metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
  transformCallback() { return ++serial; },
  unregisterCallback() {},
  async invoke(command, args) {
    calls.push({ command, args });
    if (command === "plugin:event|listen") return ++serial;
    if (command === "plugin:event|unlisten") return;
    if (["list_profiles", "list_session_groups", "list_recoverable_transfers", "list_system_fonts"].includes(command)) return [];
    if (command === "list_sender_commands") return senderCommands;
    if (command === "local_list" || command === "sftp_list") {
      return listingAt(args?.path ?? "/synthetic");
    }
    if (command === "preview_image_file") return readPreviewImage();
    if (command === "project_read_log_window") {
      if (args.anchor !== null && !(args.anchor === logSize && args.before === false))
        throw new Error("unexpected synthetic log window: " + JSON.stringify(args));
      const tail = args.anchor === null;
      return { path: args.path, start: tail ? logSize - logLength : logSize,
        end: logSize, size: logSize, content: tail ? logContent : "",
        encoding: "UTF-8", modifiedAt: 1700000000000 };
    }
    if (command === "local_home" || command === "sftp_home") return "/synthetic";
    if (command === "session_cwd") return "/synthetic";
    if (command === "resize_session") return;
    if (command === "system_monospace_family") return null;
    if (command === "portable_mode") return false;
    if (command === "local_hostname") return "synthetic-host";
    if (command === "default_recording_dir") return "/synthetic/recordings";
    if (command === "credential_store_status") return { persistent: true, reason: null };
    // The three status popovers' own sources: host vitals, the transfer
    // queue, the tunnel list, and the current connection's remote services.
    if (command === "sample_resources") return resourceSample();
    if (command === "cancel_resource_sample") return;
    if (command === "list_file_transfers") return transferJobs;
    if (command === "list_port_forwards") return tunnelRows;
    if (command === "discover_listening_ports") return discoveredPorts;
    if (command === "cancel_port_discovery") return;
    if (command === "plugin:app|version") return "1.0.0";
    if (command === "plugin:window|is_maximized" || command === "plugin:window|is_fullscreen") return false;
    if (command === "plugin:updater|check") return null;
    if (["set_startup_theme", "set_close_to_tray", "set_tray_labels", "show_main_window", "finish_main_window",
         "plugin:window|set_title", "plugin:window|set_focus"].includes(command)) return;
    // Unknown commands invalidate the evidence at the end. First answer with
    // an empty value so the remaining scenes can still be inspected. A
    // command whose name starts with "list_" is answered with
    // an empty array because every caller treats its result as a collection —
    // returning null there crashed the Sender's library on
    // savedCommands.filter(...) and took the whole React tree down with it,
    // which showed up as six black screens.
    unknown.push({ command, args });
    return command.startsWith("list_") ? [] : null;
  },
};

// A live local session, so the status bar has session details to show. The pane id is read from the
// store rather than written literally: ROOT_PANE_ID is generated, not "root".
const paneId = useStore.getState().panes[0]?.id ?? "pane-1";
const localTab = {
  info: { id: "shot-session", profileId: null, name: "Local Shell", kind: "local",
    protocol: "local", address: "", color: "", supportsRemoteFiles: false,
    recording: null, legacyAlgorithms: [], sharedConnection: false },
  profile: { id: "", name: "Local Shell", kind: "local" },
  number: 1, ordinal: 0, state: "connected", commandActivity: "idle",
  activityKind: "command", cols: 120, rows: 30, paneId,
};
// A connected SSH session supplies the remote Filer and status popovers.
const sshTab = {
  info: { id: "shot-ssh", profileId: "shot-profile", name: "build-box", kind: "ssh",
    protocol: "ssh", address: "10.0.0.5:22", color: "#6ea8fe", supportsRemoteFiles: true,
    recording: null, legacyAlgorithms: [], sharedConnection: false },
  profile: { id: "shot-profile", name: "build-box", kind: "ssh", username: "dev" },
  number: 2, ordinal: 0, state: "connected", commandActivity: "idle",
  activityKind: "command", cols: 120, rows: 30, paneId,
};

useStore.setState({
  language: "en", gpuRenderer: false, suggestionsEnabled: false,
  tabs: [localTab], activeId: localTab.info.id,
  panes: [{ id: paneId, activeTabId: localTab.info.id }], activePaneId: paneId,
  panels: { sessions: true, sender: true, filer: true },
  panelDocks: { left: ["sessions"], right: ["filer"], bottom: ["sender"] },
});

const root = createRoot(document.getElementById("root"));
flushSync(() => root.render(React.createElement(App)));
const frames = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));

window.__refinement = {
  calls, unknown,
  async terminal(patch) { flushSync(() => useStore.setState(patch)); await frames(); },
  async tabs(list) { flushSync(() => useStore.setState({ tabs: list })); await frames(); },
  async frames() { await frames(); },
  /** A mix of background agents, a finished turn and a disconnected tab. */
  async multiTabs() {
    const extra = [
      ["api", "OpenCode api", "connected", "running", "#4ea1f3"],
      ["web", "OpenCode web", "connected", "running", "#bc8cff"],
      ["docs", "OpenCode docs", "connected", "complete", "#39c5cf"],
      ["worker", "Worker", "error", "idle", "#f0883e"],
    ].map(([id, name, state, commandActivity, color], index) => ({
      ...localTab, info: { ...localTab.info, id, name, color },
      profile: { ...localTab.profile, id, name }, number: index + 2,
      state, commandActivity, activityKind: "ai",
    }));
    flushSync(() => useStore.setState({ tabs: [localTab, ...extra], activeId: localTab.info.id,
      panes: [{ id: paneId, activeTabId: localTab.info.id }] }));
    await frames();
  },
  async workSessions() {
    const remote = ["api", "web", "docs", "tests", "logs"].map((folder, i) => ({
      ...sshTab, info: { ...sshTab.info, id: "dev-" + folder },
      number: i + 2, ordinal: i + 1, directories: { terminal: "/srv/" + folder },
      commandActivity: ["running", "idle", "complete", "complete", "idle"][i],
      attention: i === 4, failedExit: i === 3 ? 1 : undefined,
    }));
    flushSync(() => {
      useStore.setState({ tabs: [{...localTab, directories: { terminal: "/workspace/edge" }}, ...remote],
        activeId: localTab.info.id, panes: [{ id: paneId, activeTabId: localTab.info.id }] });
      useAgents.setState({ recognized: { [localTab.info.id]: "opencode", "dev-web": "pi" } });
    });
    await frames();
  },
  /** Activates the connected SSH tab: the session all three status popovers
      describe (host vitals, transfers, tunnels). */
  async ssh() {
    flushSync(() => useStore.setState({ tabs: [localTab, sshTab], activeId: sshTab.info.id,
      panes: [{ id: paneId, activeTabId: sshTab.info.id }] }));
    await frames();
  },
  /** The theme is store state; App publishes it as data-theme on <html>. */
  async theme(mode) {
    flushSync(() => useStore.setState({ theme: mode }));
    await frames();
  },
  /** Two growing snapshots of the running upload: one snapshot alone leaves
      its bytes-per-second at 0, which is not what a live queue shows. */
  async transferPulse() {
    const current = useFileTransfers.getState().jobs["shot-transfer-running"];
    if (!current) return;
    const move = (transferred, revision) => {
      const next = Object.assign({}, current, { transferred, revision });
      delete next.bytesPerSecond;
      delete next.sampledAt;
      flushSync(() => useFileTransfers.getState().update(next));
    };
    move(current.transferred + 4194304, current.revision + 1);
    await new Promise((resolve) => setTimeout(resolve, 260));
    move(current.transferred + 8388608, current.revision + 2);
    await frames();
  },
  /** Back to the terminal view with every panel docked. */
  async shell() {
    useAgents.setState({ recognized: {} });
    flushSync(() => useStore.setState({
      tabs: [localTab], activeId: localTab.info.id, panes: [{ id: paneId, activeTabId: localTab.info.id }],
      panels: { sessions: true, sender: true, filer: true },
      panelDocks: { left: ["sessions"], right: ["filer"], bottom: ["sender"] },
    }));
    await frames();
  },
  count(selector) { return document.querySelectorAll(selector).length; },
};
await document.fonts.ready;
window.__refinementReady = true;
`;

const shots = [];
const warnings = [];
const errors = [];
const consoleErrors = [];
const badResources = [];
// Geometry, rhythm and contrast numbers per popover scene, plus the assertions
// they broke. A broken assertion here is a real regression, so it turns the
// run red; a surface that is simply absent is the shot's own warning.
const layout = {};
const layoutFailures = [];
const viewerEvidence = {};
let browser;
let server;
let browserVersion = "";
let page = null;
let lastPhase = "start";

try {
  const built = await build({
    root: repoRoot,
    configFile: path.join(repoRoot, "vite.config.ts"),
    logLevel: "warn",
    plugins: [
      {
        name: "refinement-shots-fixture",
        enforce: "pre",
        resolveId(id) {
          if (id === "refinement-shots-fixture-entry") return entryId;
        },
        load(id) {
          if (id === entryId) return entry;
          if (!tabBaselineDir) return;
          const normalized = id.split("?", 1)[0].replaceAll("\\", "/");
          if (normalized.endsWith("/src/components/TabStrip.tsx")) {
            return fs.readFile(path.join(tabBaselineDir, "TabStrip.tsx"), "utf8");
          }
          if (normalized.endsWith("/src/styles/tabs.styles.css")) {
            return fs.readFile(path.join(tabBaselineDir, "tabs.styles.css"), "utf8");
          }
        },
      },
    ],
    build: {
      outDir: buildDir,
      emptyOutDir: false,
      rollupOptions: { input: "refinement-shots-fixture-entry" },
    },
  });
  void built;
  // The build input was a virtual module, so the html is hand-written from
  // whatever the build emitted.
  const distFiles = await fs.readdir(buildDir, { recursive: true });
  const assets = distFiles.filter((name) => /\.(css|js)$/.test(name));
  const entryChunk =
    (Array.isArray(built) ? built[0] : built).output.find(
      (item) => item.type === "chunk" && item.isEntry,
    )?.fileName ?? assets.find((name) => name.endsWith(".js"));
  if (!entryChunk) throw new Error("entry chunk not found in build output");
  const cssLinks = assets
    .filter((name) => name.endsWith(".css"))
    .map((name) => `<link rel="stylesheet" href="/${name.split(path.sep).join("/")}">`)
    .join("");
  await fs.writeFile(
    path.join(buildDir, "index.html"),
    `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,">` +
      `${cssLinks}</head>` +
      `<body><div id="root"></div><script type="module" src="/${entryChunk.split(path.sep).join("/")}"></script></body></html>`,
  );

  const mime = {
    ".js": "text/javascript",
    ".css": "text/css",
    ".html": "text/html",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
  };
  server = http.createServer(async (req, res) => {
    try {
      const name = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
      const target = path.resolve(buildDir, `.${name === "/" ? "/index.html" : name}`);
      if (path.relative(buildDir, target).startsWith("..")) {
        res.writeHead(403).end();
        return;
      }
      const bytes = await fs.readFile(target);
      res.writeHead(200, {
        "content-type": mime[path.extname(target)] ?? "application/octet-stream",
      });
      res.end(bytes);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const { chromium } = require("playwright");
  const channel = process.env.PERF_BROWSER?.trim() || "chromium";
  browser = await chromium.launch(
    channel === "chromium" ? { headless: true } : { channel, headless: true },
  );
  browserVersion = browser.version();
  page = await browser.newPage({ locale: "en", viewport: { width: 1100, height: 720 } });
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("response", (response) => {
    if (response.status() >= 400)
      badResources.push({ status: response.status(), url: response.url() });
  });

  lastPhase = "load";
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => window.__refinementReady === true, undefined, {
    timeout: 30000,
  });

  const call = (method, ...args) =>
    page.evaluate(([method, args]) => window.__refinement[method](...args), [method, args]);
  const count = (selector) => call("count", selector);
  const wait = (ms) => page.waitForTimeout(ms);

  /**
   * Clicks the first of several candidate triggers that is on screen. The
   * feature engineers own their status-bar buttons, so a scene names the
   * wrapper class the shell already styles and the expanded-state attribute
   * the shell promises, and falls back to any button in that wrapper.
   */
  const clickFirst = async (selectors, timeout = 5000) => {
    for (const selector of selectors) {
      const target = page.locator(selector).first();
      if ((await target.count()) > 0) {
        await target.click({ timeout });
        return selector;
      }
    }
    throw new Error(`none of ${selectors.join(", ")} is on screen`);
  };

  /**
   * Closes the shared popover through its own control and waits for the
   * detach: a pointer-outside click only proves the dismiss hook, while the
   * frame's close button is the control the three surfaces promise. A
   * surface that has not migrated to the shared frame yet answers Escape,
   * so the next scene never inherits a panel covering it.
   */
  const closePopover = async () => {
    if ((await page.locator(".status-popover").count()) > 0) {
      try {
        await page.locator(".status-popover-close").first().click({ timeout: 3000 });
        await page.waitForSelector(".status-popover", { state: "detached", timeout: 3000 });
        return;
      } catch (error) {
        warnings.push({ shot: lastPhase, missing: `popover did not close: ${error.message}` });
      }
    }
    await page.keyboard.press("Escape");
    await wait(150);
  };

  // The fixture's module scope runs before React mounts, so "ready" only means
  // the entry evaluated — not that the tree survived it. A render crash leaves
  // every later shot black, which is far cheaper to catch here than to infer
  // from six sets of missing selectors.
  const mounted = await count(".app");
  if (mounted === 0) {
    throw new Error(
      "the App did not mount: the React tree crashed during the first render. " +
        "Check errors/consoleErrors in the manifest — a stub returning the wrong " +
        "shape for a command the tree calls on mount is the usual cause.",
    );
  }

  /**
   * One shot: run its setup, wait for the surface it is meant to show, and
   * record what was actually there. A missing surface is a warning so the
   * remaining shots still run.
   *
   * A modal left open by an earlier shot covers everything behind it while
   * every selector still counts as present, so the counts alone cannot see the
   * occlusion. Unless the shot is itself about a dialog, a standing dialog is
   * reported as a warning.
   */
  const shoot = async (name, setup, expect) => {
    lastPhase = name;
    if (setup) await setup();
    await wait(250);
    const found = {};
    for (const [label, selector] of Object.entries(expect)) {
      found[label] = await count(selector);
      if (found[label] === 0) {
        warnings.push({ shot: name, missing: label, selector });
      }
    }
    if (!expect.dialog && (await count("dialog[open]")) > 0) {
      warnings.push({
        shot: name,
        missing: "a modal dialog is still open and covers this shot",
      });
    }
    const file = path.join(outDir, `${name}.png`);
    await fs.mkdir(outDir, { recursive: true });
    await page.screenshot({ path: file });
    shots.push({ name, file: path.relative(repoRoot, file), found });
  };

  /**
   * Measures the still-open popover and the status bar for the manifest. The
   * numbers are the objective half of the screenshot review: viewport
   * margins, body overflow, row fit and pitch, trigger geometry and text
   * contrast. A failed assertion is recorded under `layout` and fails the run;
   * a missing frame only records why it could not be measured, because the
   * shot's own selector warnings already name that surface.
   */
  const auditScene = async (name, options) => {
    try {
      const record = await auditLayout(page, { scene: name, ...options });
      layout[name] = record;
      for (const failure of record.failures) {
        warnings.push({ shot: name, missing: `layout: ${failure}` });
      }
      if (record.failures.length > 0) {
        layoutFailures.push({ scene: name, failures: record.failures });
      }
      for (const item of record.contrast) {
        if (item.present && item.measured === false) {
          warnings.push({
            shot: name,
            missing: `layout: colour could not be parsed for ${item.selector}`,
          });
        }
      }
      if (record.note) warnings.push({ shot: name, missing: `layout: ${record.note}` });
    } catch (error) {
      warnings.push({ shot: name, missing: `layout audit failed: ${error.message}` });
    }
  };

  // 1. The app shell: session tree, Filer, Sender quickbar and the status bar
  //    with a live session's details.
  if (wantsScene("shell")) {
    await shoot("shell", () => call("shell"), {
      sessionTree: ".panel-body[role=tree]",
      filerList: ".filer-list",
      senderQuickbar: ".sender-quickbar",
      statusbar: ".statusbar",
      statusGroup: ".status-group",
      panelHeaderRule: ".panel-header",
    });
  }

  if (wantsScene("shell-light")) {
    await shoot(
      "shell-light",
      async () => {
        await call("shell");
        await call("theme", "light");
      },
      {
        sessionTree: ".panel-body[role=tree]",
        filerList: ".filer-list",
        senderQuickbar: ".sender-quickbar",
        statusbar: ".statusbar",
      },
    );
    await call("theme", "dark");
  }

  if (wantsScene("shell-serialx-dark")) {
    await shoot(
      "shell-serialx-dark",
      async () => {
        await call("shell");
        await call("theme", "serialx-dark");
      },
      {
        sessionTree: ".panel-body[role=tree]",
        filerList: ".filer-list",
        senderQuickbar: ".sender-quickbar",
        statusbar: ".statusbar",
      },
    );
    await call("theme", "dark");
  }

  if (wantsScene("command-palette")) {
    await shoot(
      "command-palette",
      async () => {
        await call("shell");
        await page.getByRole("menuitem", { name: "View", exact: true }).click({ timeout: 5000 });
        await page
          .locator(".menu-dropdown .menu-entry", { hasText: "Command Palette" })
          .first()
          .click({ timeout: 5000 });
        await page.waitForSelector(".command-palette", { timeout: 5000 });
        await page.locator(".command-palette-input").fill("theme");
      },
      {
        dialog: ".command-palette",
        input: ".command-palette-input",
        option: ".command-palette-option",
        highlight: ".command-palette-label mark",
      },
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".command-palette", { state: "hidden", timeout: 3000 });
  }

  if (wantsScene("search-overlay")) {
    await shoot(
      "search-overlay",
      async () => {
        await call("shell");
        await page.getByRole("menuitem", { name: "Search", exact: true }).click({ timeout: 5000 });
        await page
          .locator(".menu-dropdown .menu-entry", { hasText: "Find" })
          .first()
          .click({ timeout: 5000 });
        await page.waitForSelector(".terminal-search", { timeout: 5000 });
        await page.locator(".terminal-search input").fill("ssh");
      },
      {
        search: ".terminal-search",
        field: ".terminal-search .search-field",
        toggle: ".terminal-search .search-toggle",
      },
    );
    await page.locator(".terminal-search .panel-action").last().click();
    await page.waitForSelector(".terminal-search", { state: "detached", timeout: 3000 });
  }

  if (wantsScene("settings-dialog")) {
    await shoot(
      "settings-dialog",
      async () => {
        await call("shell");
        await page.getByRole("menuitem", { name: "View", exact: true }).click({ timeout: 5000 });
        await page
          .locator(".menu-dropdown .menu-entry", { hasText: "Settings" })
          .last()
          .click({ timeout: 5000 });
        await page.waitForSelector(".settings-dialog", { timeout: 10000 });
      },
      {
        dialog: ".settings-dialog",
        group: ".settings-group",
        choice: ".settings-choice",
      },
    );
    await page.locator(".settings-dialog .btn", { hasText: "Close" }).first().click();
    await page.waitForSelector(".settings-dialog", { state: "detached", timeout: 3000 });
  }

  if (wantsScene("settings-search")) {
    await page.setViewportSize({ width: 900, height: 560 });
    await call("theme", "light");
    await shoot(
      "settings-search",
      async () => {
        await page.getByRole("menuitem", { name: "View", exact: true }).click();
        await page.locator(".menu-dropdown .menu-entry", { hasText: "Settings" }).last().click();
        await call("terminal", { language: "zh-CN" });
        await page.locator(".settings-search input").fill("ssh");
        await page.waitForSelector(".settings-group:visible .ssh-reuse-setting");
      },
      { dialog: ".settings-dialog", matches: ".settings-group:not([hidden])" },
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".settings-group:visible .settings-shell:visible");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".settings-dialog", { state: "detached", timeout: 3000 });
    await call("terminal", { language: "en", theme: "dark" });
    await page.setViewportSize({ width: 1100, height: 720 });
  }

  if (wantsAny("session-switcher", "focus-workspace")) {
    await call("workSessions");
    if (wantsScene("session-switcher")) {
      await shoot(
        "session-switcher",
        async () => {
          await page.keyboard.press("Control+Shift+E");
          await page.waitForSelector(".session-switcher input:focus", { timeout: 3000 });
        },
        { dialog: ".session-switcher", option: ".session-option" },
      );
      await page.keyboard.type("build-box /srv/tests");
      const matches = page.locator(".session-option");
      if ((await matches.count()) !== 1 || !(await matches.locator('[data-state="error"]').count()))
        throw new Error("switcher failed to distinguish the failed session on a shared host");
      await page.keyboard.press("Escape");
      await page.waitForSelector(".session-switcher", { state: "detached", timeout: 3000 });
    }
    if (wantsScene("focus-workspace")) {
      const sidebar = await page.waitForSelector(".main > .sidebar");
      const paneWidth = () =>
        page
          .locator(".pane-stack")
          .first()
          .evaluate((el) => el.clientWidth);
      const initial = await paneWidth();
      await shoot(
        "focus-workspace",
        async () => {
          await page.keyboard.press("Control+Shift+U");
          await page.waitForSelector(".app-body.is-focused-workspace", { timeout: 3000 });
        },
        { pane: ".pane-stack" },
      );
      if ((await sidebar.isVisible()) || (await paneWidth()) <= initial)
        throw new Error("focus mode did not expand the terminal");
      await page.keyboard.press("Control+Shift+U");
      await page.waitForSelector(".main > .sidebar:visible", { timeout: 3000 });
      if (!(await sidebar.isVisible()) || (await paneWidth()) !== initial)
        throw new Error("focus mode did not restore the mounted sidebar and original width");
    }
    await call("shell");
  }

  if (wantsAny("multi-tabs", "multi-tabs-menu", "multi-tabs-narrow-light")) {
    if (wantsAny("multi-tabs", "multi-tabs-menu")) {
      await shoot("multi-tabs", () => call("multiTabs"), {
        running: ".tab.is-command-running",
        complete: ".tab.is-command-complete",
        error: ".tab.is-error",
      });
    }
    if (wantsScene("multi-tabs-menu")) {
      await shoot(
        "multi-tabs-menu",
        async () => {
          const button = page.locator('.tabstrip-actions button[aria-haspopup="menu"]');
          const rect = await button.boundingBox();
          if (!rect) throw new Error("all-sessions button is not visible");
          await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
          await page.waitForSelector(".tab-list-menu", { timeout: 5000 });
        },
        { list: ".tab-list-menu", items: ".tab-list-menu [role=menuitemradio]" },
      );
      await page.keyboard.press("Escape");
    }
    if (wantsScene("multi-tabs-narrow-light")) {
      await page.setViewportSize({ width: 900, height: 560 });
      await call("theme", "light");
      await shoot("multi-tabs-narrow-light", () => call("multiTabs"), {
        running: ".tab.is-command-running",
        complete: ".tab.is-command-complete",
        error: ".tab.is-error",
      });
      await page.setViewportSize({ width: 1100, height: 720 });
      await call("theme", "dark");
    }
    await call("shell");
  }

  /**
   * Dismisses whatever dialog is open and proves it is gone. A click is not a
   * close: the primitive owns the top layer, and a dialog left standing covers
   * the next shot while every selector behind it still counts as present — the
   * DOM counts cannot see that. So the detach is waited for, and when the
   * dialog will not go the page is reloaded: the fixture replays the store
   * state on every load, so a reload lands on the clean terminal view.
   */
  const dismissDialog = async () => {
    if ((await page.locator("dialog[open]").count()) === 0) return;
    try {
      await page
        .locator("dialog[open] .btn", { hasText: "Cancel" })
        .first()
        .click({ timeout: 3000 });
      await page.waitForSelector("dialog[open]", { state: "detached", timeout: 3000 });
      return;
    } catch {
      // The press missed or the dialog refused it; fall through to the reload.
    }
    try {
      await page.locator("dialog[open]").press("Escape", { timeout: 2000 });
      await page.waitForSelector("dialog[open]", { state: "detached", timeout: 2000 });
      return;
    } catch {
      // Still open.
    }
    await page.reload();
    await page.waitForFunction(() => window.__refinementReady === true, undefined, {
      timeout: 30000,
    });
    await call("shell");
  };

  // 2. The session editor — the largest dialog, and the one W3's control
  //    sizing and radius work lands in. The button is pressed for real rather
  //    than through a synthetic event, and the dialog is lazy so the wait has
  //    to cover its chunk arriving.
  if (wantsScene("session-dialog")) {
    await shoot(
      "session-dialog",
      async () => {
        try {
          await page
            .getByRole("button", { name: "New session", exact: true })
            .click({ timeout: 5000 });
          await page.waitForSelector(".session-dialog", { timeout: 15000 });
        } catch (error) {
          warnings.push({
            shot: "session-dialog",
            missing: `dialog did not open: ${error.message}`,
          });
        }
      },
      {
        dialog: ".session-dialog",
        sessionField: ".session-field",
        section: ".session-section",
        primaryButton: ".btn.is-primary",
      },
    );
    await dismissDialog();
  }

  // 3. Display Settings — the dialog with its own multi-column grid, which
  //    §6.2.1 says keeps that layout. Reached through the real menubar.
  if (wantsScene("display-settings")) {
    await shoot(
      "display-settings",
      async () => {
        try {
          // Display Settings lives in the View menu, not Help.
          await page.getByRole("menuitem", { name: "View", exact: true }).click({ timeout: 5000 });
          await page
            .locator(".menu-dropdown .menu-entry", { hasText: "Display Settings" })
            .first()
            .click({ timeout: 5000 });
          await page.waitForSelector(".font-size-dialog", { timeout: 10000 });
        } catch (error) {
          warnings.push({
            shot: "display-settings",
            missing: `dialog did not open: ${error.message}`,
          });
        }
      },
      {
        dialog: ".font-size-dialog",
        setting: ".font-size-setting",
      },
    );
    await dismissDialog();
  }

  /** Viewer checks are additional gates; the existing popover oracles below
      stay unchanged. Deliberate image/log canvas scrolling is not overflow
      of the surrounding dialog chrome. */
  const auditViewer = async (name, kind, callsStart, search = false) => {
    const record = await page.evaluate(
      ({ kind, callsStart, search }) => {
        const failures = [];
        const prefix = kind === "image" ? "image-preview" : "log-viewer";
        const surface = document.querySelector("." + prefix + "-dialog");
        const content = surface?.querySelector(
          kind === "image" ? ".image-preview-stage" : ".log-viewer-content",
        );
        const footer = surface?.querySelector(".dialog-footer");
        const box = (node) => {
          if (!node) return null;
          const rect = node.getBoundingClientRect();
          return {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
          };
        };
        const fits = (rect, margin = 0) =>
          rect &&
          rect.width > 0 &&
          rect.height > 0 &&
          rect.left >= margin - 1 &&
          rect.top >= margin - 1 &&
          rect.right <= innerWidth - margin + 1 &&
          rect.bottom <= innerHeight - margin + 1;
        const check = (pass, description) => {
          if (!pass) failures.push(description);
        };
        const frame = box(surface),
          stage = box(content),
          controls = box(footer);
        check(fits(frame, 8), "viewer frame must keep at least 8px viewport margins");
        check(fits(stage), "viewer content viewport must have positive visible dimensions");
        check(fits(controls), "viewer footer must remain on screen");
        check(
          surface && surface.scrollWidth <= surface.clientWidth + 1,
          "dialog chrome must not overflow horizontally",
        );
        const buttons = Array.from(footer?.querySelectorAll("button") ?? []).map(box);
        check(
          buttons.length > 0 && buttons.every((rect) => fits(rect)),
          "every viewer footer control must remain on screen",
        );
        const expectedName = kind === "image" ? "Image preview" : "Large text viewer · Read-only";
        check(
          surface?.closest("dialog")?.getAttribute("aria-label") === expectedName,
          "viewer must have its accessible name",
        );
        const calls = window.__refinement.calls.slice(callsStart);
        const expectedCommand = kind === "image" ? "preview_image_file" : "project_read_log_window";
        const expectedPath =
          "/synthetic/" + (kind === "image" ? "preview-1280x720.png" : "worker.log");
        const reads = calls.filter((call) => call.command === expectedCommand);
        check(
          reads.some((call) => call.args?.id === "shot-ssh" && call.args?.path === expectedPath),
          "Filer must read the selected file from its own SSH session",
        );
        const editableCommands = [
          "remote_edit_path",
          "watch_remote_edit",
          "transfer_files",
          "project_write_text",
          "open_local_path",
          "open_with_dialog",
        ];
        const unsafeCalls = calls.filter((call) => editableCommands.includes(call.command));
        check(
          unsafeCalls.length === 0,
          "read-only viewing must not start editing, transfer or external-open IPC",
        );
        let decoded = null,
          atTail = null,
          matchVisible = null;
        if (kind === "image") {
          const image = surface?.querySelector("img");
          decoded = { width: image?.naturalWidth, height: image?.naturalHeight };
          check(
            decoded.width === 1280 && decoded.height === 720,
            "preview must decode the real synthetic PNG bytes",
          );
        } else if (content) {
          atTail = Math.abs(content.scrollHeight - content.clientHeight - content.scrollTop) <= 1;
          check(
            content.scrollHeight > content.clientHeight,
            "log fixture must exercise a scrollable tail window",
          );
          if (search) {
            const match = box(surface.querySelector("mark"));
            matchVisible = match && match.top >= stage.top - 1 && match.bottom <= stage.bottom + 1;
            check(matchVisible, "the selected log search match must be visible");
          } else check(atTail, "the initial log window must show its newest lines");
        }
        return {
          viewport: { width: innerWidth, height: innerHeight },
          frame,
          stage,
          controls,
          buttons,
          reads,
          unsafeCalls,
          decoded,
          atTail,
          matchVisible,
          failures,
        };
      },
      { kind, callsStart, search },
    );
    viewerEvidence[name] = record;
    if (record.failures.length > 0) layoutFailures.push({ scene: name, failures: record.failures });
  };

  // 4–5. Current read-only viewers replace the removed workbench scenes.
  // Open through real Filer gestures, not a standalone dialog mount, and
  // repeat at the minimum supported desktop size in the other palette.
  for (const scene of [
    { suffix: "", width: 1100, height: 720, theme: "dark" },
    { suffix: "-narrow-light", width: 900, height: 560, theme: "light" },
  ]) {
    const imageShot = "image-preview" + scene.suffix;
    const logShot = "log-viewer" + scene.suffix;
    if (!wantsAny(imageShot, logShot, logShot + "-search")) continue;
    await page.setViewportSize({ width: scene.width, height: scene.height });
    await call("theme", scene.theme);
    await call("ssh");
    if (wantsScene(imageShot)) {
      const imageRow = page.locator(".filer-entry", { hasText: "preview-1280x720.png" });
      await imageRow.waitFor({ state: "visible", timeout: 8000 });
      const imageCallsStart = await page.evaluate(() => window.__refinement.calls.length);
      await shoot(
        imageShot,
        async () => {
          await imageRow.dblclick();
          await page.getByRole("dialog", { name: "Image preview", exact: true }).waitFor();
          await page.waitForFunction(
            () => document.querySelector(".image-preview-stage img")?.naturalWidth === 1280,
          );
        },
        {
          dialog: ".image-preview-dialog",
          image: ".image-preview-stage img",
          toolbar: ".image-preview-toolbar",
        },
      );
      await auditViewer(imageShot, "image", imageCallsStart);
      await page
        .locator(".image-preview-dialog")
        .getByRole("button", { name: "Close", exact: true })
        .click();
      await page.waitForSelector(".image-preview-dialog", { state: "detached" });
    }

    if (wantsAny(logShot, logShot + "-search")) {
      const logCallsStart = await page.evaluate(() => window.__refinement.calls.length);
      await shoot(
        logShot,
        async () => {
          await page.locator(".filer-entry", { hasText: "worker.log" }).click({ button: "right" });
          await page
            .getByRole("menuitem", { name: "View large text (read-only)", exact: true })
            .click();
          await page
            .getByRole("dialog", { name: "Large text viewer · Read-only", exact: true })
            .waitFor();
          await page.waitForFunction(() =>
            document
              .querySelector(".log-viewer-text")
              ?.textContent?.includes("latest result: ready"),
          );
        },
        {
          dialog: ".log-viewer-dialog",
          text: ".log-viewer-text",
          toolbar: ".log-viewer-toolbar",
          range: ".log-viewer-range",
        },
      );
      await auditViewer(logShot, "log", logCallsStart);
      if (wantsScene(logShot + "-search")) {
        await shoot(
          logShot + "-search",
          async () => {
            await page
              .getByRole("searchbox", { name: "Find in loaded window" })
              .fill("checkpoint=saved");
            await page.locator(".log-viewer-text mark").waitFor();
          },
          { dialog: ".log-viewer-dialog", match: ".log-viewer-text mark" },
        );
        await auditViewer(logShot + "-search", "log", logCallsStart, true);
      }
      await page
        .locator(".log-viewer-dialog")
        .getByRole("button", { name: "Close", exact: true })
        .click();
      await page.waitForSelector(".log-viewer-dialog", { state: "detached" });
    }
  }
  await page.setViewportSize({ width: 1100, height: 720 });
  await call("theme", "dark");

  // 6. The Sender expanded — the compose row and the command library.
  if (wantsScene("sender-expanded")) {
    await shoot(
      "sender-expanded",
      async () => {
        await call("shell");
        // The expanded/collapsed choice is read from localStorage once at mount,
        // so the panel has to be remounted to see the other state.
        await page.evaluate(() =>
          localStorage.setItem(
            "edgeterm.panelSizing",
            JSON.stringify({
              left: 260,
              right: 320,
              bottom: 300,
              senderExpanded: true,
            }),
          ),
        );
        await page.reload();
        await page.waitForFunction(() => window.__refinementReady === true, undefined, {
          timeout: 30000,
        });
        await call("shell");
      },
      {
        compose: ".sender-compose",
        textarea: ".sender-command-input",
        library: ".sender-library",
        saveButton: ".sender-save-btn",
      },
    );
    await page.evaluate(() => localStorage.removeItem("edgeterm.panelSizing"));
    await page.reload();
    await page.waitForFunction(() => window.__refinementReady === true, undefined, {
      timeout: 30000,
    });
  }

  // 7. Host resources on the connected SSH session.
  if (wantsAny("monitor", "monitor-wide")) {
    if (wantsScene("monitor")) {
      await shoot(
        "monitor",
        async () => {
          try {
            await call("ssh");
            await wait(4600);
            await clickFirst([
              ".resource-monitor button[aria-expanded]",
              ".resource-monitor button",
              ".resource-summary",
            ]);
            await page.waitForSelector(".status-popover", { timeout: 8000 });
          } catch (error) {
            warnings.push({
              shot: "monitor",
              missing: `resource popover did not open: ${error.message}`,
            });
          }
        },
        {
          statusPopover: ".status-popover.monitor-popover",
          head: ".status-popover-head",
          body: ".status-popover-body",
          tiles: ".monitor-grid .monitor-tile",
          sparkline: ".monitor-grid .monitor-spark",
          devices: ".monitor-devices",
        },
      );
      await auditScene("monitor", {
        rowGroups: [
          { selector: ".monitor-tile", fit: true },
          { selector: ".monitor-device", fit: true },
          { selector: ".monitor-controls", fit: true },
        ],
        containers: [".status-popover-body", ".monitor-grid", ".monitor-devices"],
        contrast: [
          ".monitor-tile-label",
          ".monitor-tile-value",
          ".monitor-tile-detail",
          ".monitor-device-kind",
          ".monitor-device-name",
          ".monitor-device-value",
          ".monitor-device-meta",
        ],
      });
      await closePopover();
    }

    if (wantsScene("monitor-wide")) {
      await page.setViewportSize({ width: 1440, height: 900 });
      await shoot(
        "monitor-wide",
        async () => {
          try {
            await call("ssh");
            await wait(wantsScene("monitor") ? 600 : 4600);
            await clickFirst([
              ".resource-monitor button[aria-expanded]",
              ".resource-monitor button",
              ".resource-summary",
            ]);
            await page.waitForSelector(".status-popover", { timeout: 8000 });
          } catch (error) {
            warnings.push({
              shot: "monitor-wide",
              missing: `resource popover did not open: ${error.message}`,
            });
          }
        },
        {
          statusPopover: ".status-popover.monitor-popover",
          vitals: ".resource-vitals",
          wide: ".resource-wide",
        },
      );
      await auditScene("monitor-wide", {
        rowGroups: [
          {
            selector: ".monitor-tile",
            fit: true,
            count: 4,
            rowPitch: true,
            grid: { within: ".monitor-grid", rows: 2, columns: 2, gapVar: "--sp-8" },
          },
          { selector: ".monitor-device", fit: true },
          { selector: ".monitor-controls", fit: true },
        ],
        containers: [".status-popover-body", ".monitor-grid", ".monitor-devices"],
        elements: {
          visible: [".resource-wide"],
          hidden: [".resource-compact"],
          fitWithin: [
            { selector: ".resource-vitals", within: ".statusbar" },
            { selector: ".vital", within: ".statusbar", maxHeight: 24 },
          ],
        },
        contrast: [
          ".monitor-tile-label",
          ".monitor-tile-value",
          ".monitor-tile-detail",
          ".monitor-device-kind",
          ".monitor-device-name",
          ".monitor-device-value",
          ".monitor-device-meta",
        ],
      });
      await closePopover();
      await page.setViewportSize({ width: 1100, height: 720 });
    }
  }

  // 8. The transfer queue
  if (wantsScene("transfers")) {
    await shoot(
      "transfers",
      async () => {
        try {
          await call("ssh");
          await call("transferPulse");
          await clickFirst([".transfer-center button[aria-expanded]", ".transfer-center button"]);
          await page.waitForSelector(".status-popover", { timeout: 8000 });
        } catch (error) {
          warnings.push({
            shot: "transfers",
            missing: `transfer popover did not open: ${error.message}`,
          });
        }
      },
      {
        statusPopover: ".status-popover.transfer-center-popover",
        head: ".status-popover-head",
        body: ".status-popover-body",
        jobRows: ".status-popover .transfer-job",
        statusPill: ".status-popover .transfer-status",
        progress: ".status-popover .transfer-job-track",
        failedFilesToggle: ".status-popover .transfer-job-failures",
      },
    );
    await auditScene("transfers", {
      rowGroups: [{ selector: ".transfer-job", fit: true, pitch: 100 }],
      containers: [".status-popover-body", ".transfer-center-jobs"],
      contrast: [".transfer-status", ".transfer-job-name", ".transfer-job-meta-text"],
    });
    await closePopover();
  }

  if (wantsScene("transfers-route-detail")) {
    await shoot(
      "transfers-route-detail",
      async () => {
        try {
          await call("ssh");
          await clickFirst([".transfer-center button[aria-expanded]", ".transfer-center button"]);
          await page.waitForSelector(".status-popover", { timeout: 8000 });
          await page
            .locator(".status-popover .transfer-job-context")
            .first()
            .click({ timeout: 4000 });
          await page.waitForSelector(".transfer-detail-text", { timeout: 4000 });
        } catch (error) {
          warnings.push({
            shot: "transfers-route-detail",
            missing: `route detail did not open: ${error.message}`,
          });
        }
      },
      { details: ".transfer-detail-text", context: ".transfer-job-context" },
    );
    await closePopover();
  }

  if (wantsScene("transfers-failed")) {
    await shoot(
      "transfers-failed",
      async () => {
        try {
          await call("ssh");
          await clickFirst([".transfer-center button[aria-expanded]", ".transfer-center button"]);
          await page.waitForSelector(".status-popover", { timeout: 8000 });
          await page
            .locator(".status-popover .transfer-job-failures")
            .first()
            .click({ timeout: 4000 });
          await page
            .locator(".status-popover .transfer-failures")
            .scrollIntoViewIfNeeded({ timeout: 4000 });
        } catch (error) {
          warnings.push({
            shot: "transfers-failed",
            missing: `failed-file list did not open: ${error.message}`,
          });
        }
      },
      {
        statusPopover: ".status-popover.transfer-center-popover",
        failures: ".status-popover .transfer-failures",
        failureRows: ".status-popover .transfer-failure-row",
      },
    );
    await auditScene("transfers-failed", {
      rowGroups: [
        { selector: ".transfer-job", fit: true, pitch: 100 },
        { selector: ".transfer-failure-row", fit: true, pitch: 24 },
      ],
      containers: [".status-popover-body", ".transfer-center-jobs", ".transfer-failure-rows"],
      contrast: [".transfer-status", ".transfer-job-name", ".transfer-job-meta-text"],
    });
    await closePopover();
  }

  // The tunnel surface is measured three times (dark/light, narrow/wide), so
  // its row and contrast expectations live in one object.
  const tunnelAudit = {
    rowGroups: [
      { selector: ".forward-listener", fit: true, pitchVar: "--forward-service-h" },
      { selector: ".forward-job", fit: true },
    ],
    containers: [".status-popover-body", ".forward-listeners", ".forward-jobs"],
    contrast: [
      ".forward-service-context",
      ".forward-listener-address > span",
      ".forward-job-status",
      ".forward-job-address",
      ".forward-job-result",
    ],
  };

  if (wantsScene("tunnels")) {
    await shoot(
      "tunnels",
      async () => {
        try {
          await call("ssh");
          await clickFirst([".forward-center button[aria-expanded]", ".forward-center button"]);
          await page.waitForSelector(".forward-listener", { timeout: 8000 });
        } catch (error) {
          warnings.push({
            shot: "tunnels",
            missing: `tunnel popover did not open: ${error.message}`,
          });
        }
      },
      {
        statusPopover: ".status-popover.forward-popover",
        head: ".status-popover-head",
        body: ".status-popover-body",
        services: ".status-popover .forward-services",
        manual: ".status-popover .forward-manual",
        tunnelRows: ".status-popover .forward-job",
        route: ".status-popover .forward-route",
        badge: ".status-popover .forward-job-badge",
      },
    );
    await auditScene("tunnels", tunnelAudit);
    await closePopover();
  }

  if (wantsScene("tunnels-wide")) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await call("theme", "light");
    await shoot(
      "tunnels-wide",
      async () => {
        try {
          await call("ssh");
          await clickFirst([".forward-center button[aria-expanded]", ".forward-center button"]);
          await page.waitForSelector(".forward-listener", { timeout: 8000 });
        } catch (error) {
          warnings.push({
            shot: "tunnels-wide",
            missing: `tunnel popover did not open: ${error.message}`,
          });
        }
      },
      {
        statusPopover: ".status-popover.forward-popover",
        head: ".status-popover-head",
        body: ".status-popover-body",
        tunnelRows: ".status-popover .forward-job",
        route: ".status-popover .forward-route",
      },
    );
    await auditScene("tunnels-wide", tunnelAudit);
    await closePopover();
  }

  if (wantsScene("tunnels-narrow")) {
    await page.setViewportSize({ width: 900, height: 560 });
    await call("theme", "dark");
    await shoot(
      "tunnels-narrow",
      async () => {
        try {
          await call("ssh");
          await clickFirst([".forward-center button[aria-expanded]", ".forward-center button"]);
          await page.waitForSelector(".forward-listener", { timeout: 8000 });
        } catch (error) {
          warnings.push({
            shot: "tunnels-narrow",
            missing: `tunnel popover did not open: ${error.message}`,
          });
        }
      },
      {
        statusbar: ".statusbar",
        statusPopover: ".status-popover.forward-popover",
        tunnelRows: ".status-popover .forward-job",
      },
    );
    await auditScene("tunnels-narrow", tunnelAudit);
    await closePopover();
  }

  // 10. Menubar cascading submenus: verify portaled flyouts pop out beside the
  //     parent dropdown without triggering horizontal overflow scrollbars.
  const shootMenubarSubmenu = async (name, themeMode, submenuText) => {
    await page.setViewportSize({ width: 1100, height: 720 });
    await call("shell");
    await call("theme", themeMode);
    await shoot(
      name,
      async () => {
        try {
          const viewTrigger = page.locator(".menubar button.menu-item", { hasText: /^View$/ });
          await viewTrigger.click({ timeout: 5000 });
          await page.waitForSelector(".menubar .menu-dropdown", { timeout: 5000 });
          const subTrigger = page.locator(".menubar .menu-dropdown button.menu-entry", {
            hasText: submenuText,
          });
          await subTrigger.click({ timeout: 5000 });
          await page.waitForSelector(".menubar-submenu", { timeout: 5000 });
          // Let menu-in animations finish before measuring final geometry.
          await page.waitForFunction(
            () =>
              [...document.querySelectorAll(".menu-dropdown")].every((menu) =>
                menu
                  .getAnimations({ subtree: true })
                  .every(
                    (animation) =>
                      animation.playState === "finished" || animation.playState === "idle",
                  ),
              ),
            undefined,
            { timeout: 3000 },
          );
          await call("frames");
          const check = await page.evaluate(() => {
            const parent = document.querySelector(".menubar .menu-dropdown");
            const sub = document.querySelector(".menubar-submenu");
            const trigger = document.querySelector(
              ".menubar .menu-submenu-entry.is-open > button.menu-entry",
            );
            if (!parent || !sub || !trigger) return { ok: false, reason: "missing menu nodes" };
            const pr = parent.getBoundingClientRect();
            const sr = sub.getBoundingClientRect();
            const tr = trigger.getBoundingClientRect();
            const failures = [];
            if (getComputedStyle(sub).visibility !== "visible") {
              failures.push(`submenu hidden: visibility=${getComputedStyle(sub).visibility}`);
            }
            if (parent.scrollWidth > parent.clientWidth + 1) {
              failures.push(
                `parent menu overflow-x: ${parent.scrollWidth} > ${parent.clientWidth}`,
              );
            }
            if (sr.left < tr.right - 1) {
              failures.push(
                `submenu overlaps trigger: left=${sr.left} < trigger.right=${tr.right}`,
              );
            }
            if (
              sr.top < 0 ||
              sr.right > window.innerWidth + 1 ||
              sr.bottom > window.innerHeight + 1
            ) {
              failures.push(
                `submenu clipped by viewport: top=${sr.top}, right=${sr.right}/${window.innerWidth}, bottom=${sr.bottom}/${window.innerHeight}`,
              );
            }
            return {
              ok: failures.length === 0,
              failures,
              parentRect: { left: pr.left, right: pr.right, width: pr.width },
              submenuRect: { left: sr.left, right: sr.right, top: sr.top, bottom: sr.bottom },
            };
          });
          layout[name] = check;
          if (!check.ok) {
            const reasons = check.failures ?? [check.reason];
            for (const reason of reasons)
              warnings.push({ shot: name, missing: `layout: ${reason}` });
            layoutFailures.push({ scene: name, failures: reasons });
          }
        } catch (error) {
          warnings.push({
            shot: name,
            missing: `menubar submenu did not open: ${error.message}`,
          });
        }
      },
      {
        parentMenu: ".menubar .menu-dropdown",
        submenu: ".menubar-submenu",
      },
    );
    await page.keyboard.press("Escape");
    await wait(80);
    await page.keyboard.press("Escape");
    await wait(80);
  };

  if (wantsScene("menubar-view-layout")) {
    await shootMenubarSubmenu("menubar-view-layout", "dark", "Panel Layout");
  }

  if (wantsScene("menubar-view-theme")) {
    await shootMenubarSubmenu("menubar-view-theme", "light", "Theme");
    await call("theme", "dark");
  }

  const unknownIpc = await page.evaluate(() => window.__refinement.unknown);
  const manifest = {
    at: new Date().toISOString(),
    browser: browserVersion,
    channel,
    tabSources: tabBaselineDir ? "supplied baseline component and stylesheet" : "current sources",
    scope:
      "Production build (real vite.config). Real App, real stores, real CSS; explicit synthetic IPC fixture with PNG bytes, bounded log-window data, transfer routes and resource/forward samples. Unknown commands are answered with an empty value so the other scenes can still be captured, but invalidate the run at the end. Screenshots at 1100x720 (dark) for the surfaces check-app-font-chain.mjs does not reach: dialogs, current Filer read-only viewers and the three status-bar popovers (host resources, transfers, tunnels). The viewers are opened through real remote Filer gestures, then repeated at 900x560 in the light theme, including log-search evidence. The `viewerEvidence` key records their viewport/chrome fit, accessible names, image decoding, log-tail/search visibility, selected SSH read target and absence of editable-copy, transfer or external-open IPC. This does not validate real files, backend bounds or network transport. The monitor-wide scene repeats the host-resources popover at 1440x900 so the vitals cluster itself (not only the compact fallback) is measured; tunnels-wide repeats the tunnel popover at 1440x900 in the light theme; tunnels-narrow does it at 900x560 in the dark theme. The `layout` key carries the measured geometry, row rhythm, status-bar trigger metrics, element-cluster visibility/fit and text-contrast ratios behind those screenshots; missing surfaces, unknown IPC, page/resource errors and failed layout or viewer assertions turn the run red.",
    shots,
    warnings,
    layout,
    layoutFailures,
    viewerEvidence,
    unknownIpc,
    errors,
    consoleErrors,
    badResources,
  };
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(
    JSON.stringify(
      {
        shots: shots.map(({ name, file }) => ({ name, file })),
        warnings: warnings.length,
        warningDetails: warnings,
        layoutFailures: layoutFailures.length,
        layoutFailureDetails: layoutFailures,
        unknownIpc: unknownIpc.length,
        unknownCommands: [...new Set(unknownIpc.map(({ command }) => command))],
        errors: errors.length,
        consoleErrors: consoleErrors.length,
        badResources: badResources.length,
        outDir: path.relative(repoRoot, outDir),
      },
      null,
      2,
    ),
  );
  // Capture all scenes before rejecting incomplete or invalid evidence.
  if (
    warnings.length > 0 ||
    unknownIpc.length > 0 ||
    errors.length > 0 ||
    consoleErrors.length > 0 ||
    badResources.length > 0 ||
    layoutFailures.length > 0
  )
    process.exitCode = 1;
} catch (error) {
  let unknownIpcLate = null;
  try {
    unknownIpcLate = (await page?.evaluate(() => window.__refinement?.unknown)) ?? null;
  } catch {
    /* page already gone */
  }
  const manifest = {
    at: new Date().toISOString(),
    browser: browserVersion,
    lastPhase,
    error: String(error),
    shots,
    warnings,
    layout,
    layoutFailures,
    viewerEvidence,
    unknownIpc: unknownIpcLate,
    errors,
    consoleErrors,
    badResources,
  };
  await fs.mkdir(outDir, { recursive: true });
  await fs.writeFile(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.error("refinement shots failed:", String(error));
  process.exitCode = 1;
} finally {
  await browser?.close();
  if (server) await new Promise((resolve) => server.close(resolve));
}
