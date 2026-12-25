// Run only against a trusted, disposable build. See scripts/README.md.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright";
import { percentile, summarize } from "./native-resource-stats.mjs";

const [executable, name, python] = process.argv.slice(2);
assert.equal(process.platform, "win32");
assert.ok(executable && python && /^[\w-]+$/.test(name ?? ""));
const out = resolve(".tmp/records/native-resources", name);
const responder = resolve("scripts/native-echo.cjs");
for (const file of [process.execPath, responder]) assert.doesNotMatch(file, /[%!"\r\n]/);
const report = {
  sha256: createHash("sha256")
    .update(await readFile(executable))
    .digest("hex"),
  startup: [],
  scenarios: [],
  errors: [],
};
await mkdir(resolve(".tmp/records/native-resources"), { recursive: true });
await mkdir(out);
const save = () => writeFile(resolve(out, "results.json"), JSON.stringify(report, null, 2));

async function launch(index) {
  const child = spawn(
    python,
    ["scripts/native-resource-host.py", executable, resolve(out, String(index))],
    {
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    },
  );
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const request = async (cmd) => {
    if (cmd) child.stdin.write(cmd + "\n");
    const line = await lines.next();
    assert.ok(!line.done, "Isolated host stopped");
    return JSON.parse(line.value);
  };
  let browser;
  let page;
  const sessions = new Set();
  const invoke = (command, args = {}) =>
    page.evaluate(([cmd, data]) => window.__TAURI_INTERNALS__.invoke(cmd, data), [command, args]);
  try {
    const { port, started, revealMs, cores } = await request();
    report.logicalCpus = cores;
    const deadline = Date.now() + 20000;
    while (!(await request("owner"))) {
      assert.ok(Date.now() < deadline, "No loopback WebView2 belonging to this process");
      await sleep(80);
    }
    browser = await chromium.connectOverCDP("http://127.0.0.1:" + port);
    const pages = browser.contexts().flatMap((c) => c.pages());
    assert.equal(pages.length, 1);
    page = pages[0];
    page.setDefaultTimeout(15000);
    page.on("pageerror", (error) => report.errors.push(String(error)));
    await page.waitForURL("http://tauri.localhost/**", { waitUntil: "domcontentloaded" });
    await page.locator(".panel-filter input").waitFor();
    assert.equal(await invoke("portable_mode"), true);
    assert.deepEqual(await invoke("list_sessions"), []);
    assert.deepEqual(await invoke("list_profiles"), []);
    await page.waitForFunction(
      () => !!performance.getEntriesByName("first-contentful-paint").length,
    );
    const start = await page.evaluate(() => ({
      userAgent: navigator.userAgent,
      width: innerWidth,
      height: innerHeight,
      fcp:
        performance.timeOrigin +
        performance.getEntriesByName("first-contentful-paint")[0].startTime,
    }));
    const fcpMs = start.fcp - started;
    assert.ok(fcpMs > 0 && fcpMs < 30000);
    report.startup.push({ ...start, fcpMs, revealMs });
    console.log("Fresh profile FCP and native reveal (ms)", fcpMs, revealMs);
    if (index < 2) return;

    const shell = page.getByText(/^(Local Shell|本地 Shell)$/).first();
    for (const tabs of [0, 1, 10, 30]) {
      while (sessions.size < tabs) {
        await shell.dblclick();
        await page.waitForFunction(
          async (n) =>
            document.querySelectorAll(".tab").length === n &&
            (await window.__TAURI_INTERNALS__.invoke("list_sessions")).length === n,
          sessions.size + 1,
        );
        const added = (await invoke("list_sessions")).filter((s) => !sessions.has(s.id));
        assert.equal(added.length, 1);
        sessions.add(added[0].id);
        await page.locator(".xterm-helper-textarea:visible").waitFor();
      }
      await sleep(6500);
      const samples = [await request("sample")];
      for (let i = 0; i < 15; i++) {
        await sleep(1000);
        samples.push(await request("sample"));
      }
      const settled = samples.slice(-6);
      const stats = {
        host: summarize(settled, ["host"]),
        webview: summarize(settled, ["webview"]),
        app: summarize(settled, ["host", "webview"]),
        other: summarize(settled, ["children"]),
        early: summarize(samples.slice(0, 6), ["host", "webview"]),
      };
      assert.ok(stats.webview.processes > 0 && stats.host.processes === 1);
      assert.equal((await invoke("list_sessions")).length, tabs);
      const gpu = await page.evaluate(() => {
        const screens = [...document.querySelectorAll(".xterm-screen")].filter((el) =>
          el.querySelector(":scope > canvas:not([class]), :scope > canvas[class='']"),
        );
        return { holders: screens.length, hidden: screens.filter((el) => !el.clientWidth).length };
      });
      const entry = { tabs, stats, gpu, samples };
      report.scenarios.push(entry);
      console.log(
        "tabs",
        tabs,
        "private MiB",
        stats.app.medianPrivateMiB,
        "WebView2 CPU %",
        stats.webview.cpuPercent,
        gpu,
      );
      await save();
      if (tabs) {
        entry.echo = await echo(page);
        console.log("key to title / screenshot p95 (ms)", entry.echo.titleP95, entry.echo.frameP95);
        await save();
      }
    }
    assert.deepEqual(report.errors, []);
  } finally {
    try {
      for (const id of sessions) await invoke("close_session", { id }).catch(() => {});
      await browser?.close();
    } finally {
      child.stdin.end();
      const [code] = await exited;
      assert.equal(code, 0);
    }
  }
}

// Key events take the actual WebView2 -> Tauri -> ConPTY -> xterm route.
// Check an OSC title in the DOM and the echoed block in a clipped screenshot.
// The latter also includes screenshot scheduling/transport, not scan-out.
async function echo(page) {
  await page.locator(".xterm-helper-textarea:visible").focus();
  await page.keyboard.type('"' + process.execPath + '" "' + responder + '"');
  await page.keyboard.press("Enter");
  await page.waitForFunction(
    () => document.querySelector(".status-remote-title")?.textContent === "probe-0",
  );
  const box = await page.locator(".xterm-screen:visible").boundingBox();
  const clip = { x: Math.round(box.x + 12), y: Math.round(box.y + 5), width: 12, height: 6 };
  await page.evaluate(() => {
    const record = (window.resourceEcho = {});
    const keydown = (e) => {
      if (e.isTrusted && e.key === "a") record.start = performance.now();
    };
    const observer = new MutationObserver(() => {
      if (
        record.titleAt == null &&
        record.start != null &&
        document.querySelector(".status-remote-title")?.textContent === record.expected
      )
        record.titleAt = performance.now();
    });
    observer.observe(document.querySelector(".status-remote-title").parentElement, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    window.addEventListener("keydown", keydown, true);
    record.stop = () => {
      observer.disconnect();
      window.removeEventListener("keydown", keydown, true);
    };
  });
  const results = [];
  for (let i = 1; i <= 26; i++) {
    await page.evaluate((i) => {
      Object.assign(window.resourceEcho, { expected: "probe-" + i, start: null, titleAt: null });
    }, i);
    await page.keyboard.press("a");
    const deadline = Date.now() + 3000;
    for (;;) {
      const png = await page.screenshot({ clip, scale: "css" });
      const probe = await page.evaluate(
        async ({ data, odd }) => {
          const at = performance.now();
          const image = new Image();
          image.src = "data:image/png;base64," + data;
          await image.decode();
          const ctx = document.createElement("canvas").getContext("2d");
          ctx.drawImage(image, 0, 0);
          const [r, g, b] = ctx.getImageData(5, 2, 1, 1).data;
          const match = odd ? r > 200 && g < 60 && b > 200 : r < 60 && g > 200 && b < 60;
          const { start, titleAt } = window.resourceEcho;
          if (!match || start == null || titleAt == null) return null;
          return { titleMs: titleAt - start, frameMs: at - start };
        },
        { data: png.toString("base64"), odd: i % 2 === 1 },
      );
      if (probe) {
        if (i > 2) results.push(probe);
        break;
      }
      assert.ok(Date.now() < deadline, "Missing title or colour for key " + i);
    }
  }
  await page.evaluate(() => window.resourceEcho.stop());
  await page.keyboard.press("q");
  return {
    titleP50: percentile(
      results.map((x) => x.titleMs),
      0.5,
    ),
    titleP95: percentile(
      results.map((x) => x.titleMs),
      0.95,
    ),
    frameP50: percentile(
      results.map((x) => x.frameMs),
      0.5,
    ),
    frameP95: percentile(
      results.map((x) => x.frameMs),
      0.95,
    ),
    results,
  };
}

try {
  for (let i = 0; i < 3; i++) await launch(i);
  report.passed = true;
} finally {
  await save();
}
