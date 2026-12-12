import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

export const round4 = (value) => Math.round(value * 1e4) / 1e4;
/** Nearest-rank percentiles. */
export const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
  return {
    count: sorted.length,
    min: round4(sorted[0]),
    p50: round4(pick(50)),
    p95: round4(pick(95)),
    p99: round4(pick(99)),
    max: round4(sorted[sorted.length - 1]),
    mean: round4(sorted.reduce((total, value) => total + value, 0) / sorted.length),
  };
};
/** Abandons a stuck page step instead of hanging the whole script. */
export const withStepTimeout = (timeoutMs) => (promise, label) => {
  let timer;
  promise.catch(() => {});
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`page step timed out after ${timeoutMs} ms: ${label}`)),
        timeoutMs,
      );
    }),
  ]).finally(() => clearTimeout(timer));
};

const BROWSER_PATHS = {
  msedge: "Microsoft/Edge/Application/msedge.exe",
  chrome: "Google/Chrome/Application/chrome.exe",
};

function fallbackExecutable(channel) {
  if (channel === "msedge" || channel === "chrome") {
    const roots = [
      process.env["ProgramFiles(x86)"],
      process.env.ProgramFiles,
      process.env.LOCALAPPDATA,
    ];
    for (const root of roots) {
      if (root) {
        const candidate = join(root, BROWSER_PATHS[channel]);
        if (existsSync(candidate)) return candidate;
      }
    }
    throw new Error(`no installed ${channel} executable found for the fallback launch`);
  }
  const managed = chromium.executablePath();
  if (!existsSync(managed)) throw new Error(`no managed browser at ${managed}`);
  return managed;
}

/** An explicit endpoint belongs to the caller. Only clean up browsers we start. */
export async function launchBrowser(report, { name, endpointVariable, fallbackEndpoint }) {
  const { channel } = report;
  const external = process.env[endpointVariable] || fallbackEndpoint;
  if (external) {
    const browser = await chromium.connectOverCDP(external);
    report.browserLaunch = `external-cdp: ${external}`;
    return { browser, cleanup: null };
  }
  try {
    const browser = await chromium.launch({ channel, headless: true });
    report.browserLaunch = "direct";
    return { browser, cleanup: null };
  } catch (directError) {
    let child = null;
    let profileDir = null;
    let spawnError = null;
    try {
      const port = 20000 + Math.floor(Math.random() * 20000);
      profileDir = await mkdtemp(join(os.tmpdir(), `edgeterm-${name}-`));
      child = spawn(
        fallbackExecutable(channel),
        [
          "--headless=new",
          `--remote-debugging-port=${port}`,
          `--user-data-dir=${profileDir}`,
          "--no-first-run",
          "--no-default-browser-check",
          "about:blank",
        ],
        { stdio: "ignore", windowsHide: true },
      );
      child.on("error", (error) => {
        spawnError = error;
      });
      const endpoint = `http://127.0.0.1:${port}`;
      const deadline = Date.now() + 30000;
      let ready = false;
      while (!ready && !spawnError && Date.now() < deadline) {
        try {
          const response = await fetch(`${endpoint}/json/version`);
          if (response.ok) ready = true;
        } catch {
          // Port not accepting connections yet; keep polling.
        }
        if (!ready && !spawnError) await new Promise((sleep) => setTimeout(sleep, 200));
      }
      if (spawnError) throw new Error(`fallback spawn failed: ${spawnError}`);
      if (!ready) throw new Error(`${endpoint}/json/version never responded`);
      const browser = await chromium.connectOverCDP(endpoint);
      report.browserLaunch = "loopback-cdp-fallback";
      return {
        browser,
        cleanup: async () => {
          child.kill();
          await browser.close().catch(() => {});
          await rm(profileDir, { recursive: true, force: true }).catch(() => {});
        },
      };
    } catch (fallbackError) {
      child?.kill();
      if (profileDir) await rm(profileDir, { recursive: true, force: true }).catch(() => {});
      throw new Error(
        `browser launch failed; direct: ${directError}; fallback: ${fallbackError}; in a sandbox ` +
          "that forbids spawning a browser, start Edge yourself with --remote-debugging-port " +
          `and set ${endpointVariable}=http://127.0.0.1:PORT`,
      );
    }
  }
}
