// Only inspect the page created by the headless diagnostic. Heap figures
// exclude GPU surfaces, the native host and other browser processes.
export async function measureWorkspace(page, seconds, cycles) {
  if (!Number.isInteger(cycles) || cycles < 0 || cycles > 1000)
    throw new Error("Expected 0–1000 output cycles");
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600)
    throw new Error("Expected 1–3600 idle seconds");
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  async function heap() {
    await cdp.send("HeapProfiler.collectGarbage");
    const { usedSize, backingStorageSize } = await cdp.send("Runtime.getHeapUsage");
    return { usedSize, backingStorageSize };
  }
  const metrics = async () =>
    Object.fromEntries(
      (await cdp.send("Performance.getMetrics")).metrics.map((m) => [m.name, m.value]),
    );
  try {
    const before = await heap();
    const sample = await page.evaluate(workspace);
    const loaded = await heap();
    const checkpoints = [];
    const fullyColored = [];
    for (let cycle = 1; cycle <= cycles; cycle++) {
      const sizes = await page.evaluate((n) => window.runWorkspaceCycle(n), cycle);
      if (cycle % 12 === 0 || cycle === cycles)
        checkpoints.push({ cycle, sizes, ...(await heap()) });
      // Compare equally populated caches after the buffer fills. A rapid
      // rotation gives hidden tabs no time to finish their history pass.
      if (cycle === 12 || (cycle > 12 && cycle === cycles)) {
        await page.evaluate(() => window.visitAllTabs());
        fullyColored.push({ cycle, ...(await heap()) });
      }
    }
    await page.evaluate(() => window.settleWorkspace());
    const ready = cycles ? await heap() : loaded;
    const start = await metrics();
    await page.waitForTimeout(seconds * 1000);
    const end = await metrics();
    const idle = await heap();
    const duringIdle = await page.evaluate(() => window.finishWorkspace());
    await page.waitForTimeout(400);
    const disposed = await heap();
    return [
      {
        ...sample,
        idleSeconds: end.Timestamp - start.Timestamp,
        idleTaskMs: 1000 * (end.TaskDuration - start.TaskDuration),
        duringIdle,
        heap: { before, loaded, checkpoints, fullyColored, ready, idle, disposed },
      },
    ];
  } finally {
    await cdp.detach();
  }
}

async function workspace() {
  const { TerminalController, callbacks, nextFrame } = window.fixture;
  const stage = document.getElementById("stage");
  const encoder = new TextEncoder();
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const tabs = [];
  const counts = { slices: 0, scanMs: 0, renders: 0, hiddenRenders: 0, scans: 0 };
  const reset = () => {
    for (const k of Object.keys(counts)) counts[k] = 0;
  };
  const show = (item, visible) => {
    item.slot.classList.toggle("is-hidden", !visible);
    item.c.setVisible(visible);
    if (visible) item.c.fit(true);
  };
  function stats(times) {
    const sorted = times.toSorted((a, b) => a - b);
    return {
      median: sorted[Math.ceil(times.length / 2) - 1],
      p95: sorted[Math.ceil(times.length * 0.95) - 1],
      max: sorted.at(-1),
    };
  }
  const rows = 10000;
  const text = Array.from(
    { length: rows },
    (_, i) =>
      "row " +
      i +
      " 界 host 10.0.0.1 GET /path " +
      (i % 4 ? "ok" : "reading build output from the remote worktree") +
      "\r\n",
  ).join("");
  for (let i = 0; i < 6; i++) {
    const slot = document.createElement("div");
    slot.className = "pane-slot";
    slot.style.cssText = "left:0;top:0;width:100%;height:100%";
    const host = document.createElement("div");
    host.className = "term-pane";
    slot.append(host);
    stage.append(slot);
    const c = new TerminalController("work-" + i, callbacks, 13, 20000);
    c.attach(host);
    const item = { slot, c };
    tabs.push(item);
    show(item, true);
    show(item, false);
    const semantic = c.semantic;
    const backlog = semantic.runBacklog.bind(semantic);
    semantic.runBacklog = () => {
      const t = performance.now();
      try {
        return backlog();
      } finally {
        counts.slices++;
        counts.scanMs += performance.now() - t;
      }
    };
    const refresh = semantic.refreshSemanticColors.bind(semantic);
    semantic.refreshSemanticColors = () => {
      counts.scans++;
      return refresh();
    };
    c.term.onRender(() => {
      if (c.visible) counts.renders++;
      else counts.hiddenRenders++;
    });
    await new Promise((resolve) => c.write(encoder.encode(text + "END-" + i), resolve));
  }
  async function settle(c) {
    await nextFrame();
    await nextFrame();
    const start = performance.now();
    while (c.semantic.backlogTimer !== null) {
      if (performance.now() - start > 8000) throw new Error("History scan did not settle");
      await wait(25);
    }
  }
  // Let each tab finish its initial history coloring before measuring repeat visits.
  for (const tab of tabs) {
    show(tab, true);
    await settle(tab.c);
    show(tab, false);
  }
  const current = tabs[0];
  show(current, true);
  await settle(current.c);
  const term = current.c.term;
  reset();
  const scroll = [],
    switchMs = [],
    fitMs = [],
    fitFrames = [];
  for (let i = 0; i < 80; i++) {
    const start = performance.now();
    term.scrollLines(i < 40 ? -150 : 150);
    await nextFrame();
    scroll.push(performance.now() - start);
  }
  if (term.buffer.active.viewportY !== term.buffer.active.baseY)
    throw new Error("Scroll position lost");
  const scrolling = { ...counts, frameMs: stats(scroll) };
  reset();
  for (let i = 0; i < 12; i++) {
    const start = performance.now();
    show(tabs[i % 6], false);
    const tab = tabs[(i + 1) % 6];
    show(tab, true);
    await nextFrame();
    switchMs.push(performance.now() - start);
    // Hold each visit past the history scan's quiet period, equally on both builds.
    await wait(260);
  }
  const switching = { ...counts, frameMs: stats(switchMs) };
  reset();
  const wide = term.cols;
  const widths = [];
  for (let i = 0; i < 12; i++) {
    const start = performance.now();
    current.slot.style.width = i % 2 ? "100%" : "52%";
    current.c.fit(true);
    widths.push(term.cols);
    fitMs.push(performance.now() - start);
    await nextFrame();
    fitFrames.push(performance.now() - start);
    await nextFrame();
  }
  if (widths.some((cols, i) => (i % 2 ? cols !== wide : cols >= wide)))
    throw new Error("Fixture did not resize");
  await settle(current.c);
  const resizing = { ...counts, widths, fitMs: stats(fitMs), frameMs: stats(fitFrames) };
  const lastText = tabs.map(({ c }, i) => {
    const buf = c.term.buffer.normal;
    return (
      buf.getLine(buf.baseY + buf.cursorY)?.translateToString(true) === "END-" + i &&
      buf.getLine(0)?.translateToString(true).startsWith("row 0 界")
    );
  });
  const renderer = current.slot.querySelector(".xterm-screen > canvas") ? "webgl" : "dom";
  reset();
  let active = 0;
  window.runWorkspaceCycle = async (cycle) => {
    show(tabs[active], false);
    active = (active + 1) % tabs.length;
    show(tabs[active], true);
    const marker = "cycle-" + cycle;
    const data = encoder.encode(
      "\r" + "user@host:~$ output 10.0.0.1 读取记录\r\n".repeat(1024) + marker,
    );
    await Promise.all(tabs.map(({ c }) => new Promise((resolve) => c.write(data, resolve))));
    await nextFrame();
    return tabs.map(({ c }) => {
      const buf = c.term.buffer.normal;
      if (
        buf.length > 20000 + c.term.rows ||
        !buf
          .getLine(buf.baseY + buf.cursorY)
          ?.translateToString(true)
          .startsWith(marker)
      )
        throw new Error("History limit or last output mismatch");
      return buf.length;
    });
  };
  window.visitAllTabs = async () => {
    for (let i = 0; i < tabs.length; i++) {
      show(tabs[active], false);
      active = (active + 1) % tabs.length;
      show(tabs[active], true);
      await settle(tabs[active].c);
    }
  };
  window.settleWorkspace = async () => {
    await settle(tabs[active].c);
    reset();
  };
  window.finishWorkspace = () => {
    const idle = { ...counts };
    for (const { c, slot } of tabs) {
      c.dispose();
      slot.remove();
    }
    delete window.visitAllTabs;
    delete window.runWorkspaceCycle;
    delete window.settleWorkspace;
    delete window.finishWorkspace;
    return idle;
  };
  return {
    mode: "workspace",
    terminals: tabs.length,
    rows,
    renderer,
    scrolling,
    switching,
    resizing,
    lastText,
  };
}
