// Exercise live controllers, registry disposal and the six-context renderer
// pool in a dedicated browser. Weak references never keep a closed tab alive.
export async function measureLifecycle(page, rounds) {
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 100)
    throw new Error("Expected 1–100 lifecycle rounds");
  const session = await page.context().newCDPSession(page);
  async function taskSeconds() {
    const { metrics } = await session.send("Performance.getMetrics");
    return metrics.find((metric) => metric.name === "TaskDuration").value;
  }
  async function snapshot() {
    await session.send("HeapProfiler.collectGarbage");
    const { usedSize, backingStorageSize } = await session.send("Runtime.getHeapUsage");
    const { nodes, jsEventListeners } = await session.send("Memory.getDOMCounters");
    const retained = await page.evaluate(
      () => window.closedTabs.filter((ref) => ref.deref()).length,
    );
    return { usedSize, backingStorageSize, nodes, jsEventListeners, retained };
  }
  try {
    await session.send("Performance.enable");
    await page.evaluate(async () => {
      window.closedTabs = [];
      window.registry = await import("/src/terminalRegistry.ts");
    });
    const cold = await snapshot();
    // First enqueue creates the shared MessageChannel. Measure its listener
    // separately from those owned by individual terminals.
    await page.evaluate(async () => {
      const { BackgroundWrites } = await import("/src/terminalBackgroundWrites.ts");
      const writes = new BackgroundWrites();
      await new Promise((resolve) => writes.enqueue(1, resolve, resolve));
      writes.dispose();
    });
    const initial = await snapshot();
    const samples = [];
    for (let round = 0; round < rounds; round++) {
      const sample = await page.evaluate(cycle, round);
      await page.waitForTimeout(60);
      samples.push({ ...sample, afterClose: await snapshot() });
    }
    await page.waitForTimeout(1600);
    const settled = await snapshot();
    const start = await taskSeconds();
    const idleMs = 5000;
    await page.waitForTimeout(idleMs);
    const idleTaskMs = 1000 * ((await taskSeconds()) - start);
    return [
      {
        mode: "lifecycle",
        cold,
        initial,
        rounds: samples,
        settled,
        idleMs,
        idleTaskMs,
        ok: samples.every((sample) => sample.ok) && settled.retained === 0,
      },
    ];
  } finally {
    await session.detach();
  }
}

async function cycle(round) {
  const { TerminalController, callbacks, nextFrame } = window.fixture;
  const { setController, disposeController, allControllers } = window.registry;
  const stage = document.getElementById("stage");
  const tabs = [];
  const contexts = [];
  const encoder = new TextEncoder();
  const write = (c, text) => new Promise((resolve) => c.write(encoder.encode(text), resolve));
  let peak = 0,
    closed = 0;
  for (let i = 0; i < 8; i++) {
    const id = "cycle-" + round + "-" + i;
    const slot = document.createElement("div");
    slot.className = "pane-slot";
    slot.style.cssText = "left:0;top:0;width:100%;height:100%";
    const host = document.createElement("div");
    host.className = "term-pane";
    slot.append(host);
    stage.append(slot);
    const c = new TerminalController(
      id,
      {
        ...callbacks,
        onDispose() {
          closed++;
        },
      },
      13,
      2000,
    );
    setController(id, c);
    window.closedTabs.push(new WeakRef(c));
    c.attach(host);
    c.setVisible(true);
    c.fit(true);
    const gl = slot.querySelector(".xterm-screen > canvas:not([class])")?.getContext("webgl2");
    if (gl) contexts.push(gl);
    peak = Math.max(peak, contexts.filter((ctx) => !ctx.isContextLost()).length);
    await write(c, "row 10.0.0.1 界\r\n".repeat(1200) + "warning last\r\n$ ");
    c.setVisible(false);
    slot.classList.add("is-hidden");
    tabs.push({ id, c, slot });
  }
  // Reopen an evicted tab, close during its GPU reactivation delay and
  // leave pending output and command-jump timers in flight.
  for (const { slot, c } of tabs) {
    slot.classList.remove("is-hidden");
    c.setVisible(true);
    c.fit(true);
    if (!c.jumpToWatchMark(-1)) throw new Error("Missing warning jump");
  }
  const active = contexts.filter((ctx) => !ctx.isContextLost()).length;
  let credited = 0;
  for (const { id, c, slot } of tabs) {
    c.setVisible(false);
    c.write(new Uint8Array(32768), () => credited++);
    disposeController(id);
    slot.remove();
  }
  await nextFrame();
  await nextFrame();
  const remaining = contexts.filter((ctx) => !ctx.isContextLost()).length;
  const registered = allControllers().length;
  const ok =
    contexts.length === tabs.length &&
    peak === 6 &&
    active === 6 &&
    remaining === 0 &&
    registered === 0 &&
    closed === tabs.length &&
    credited === tabs.length;
  return {
    ok,
    created: tabs.length,
    contexts: contexts.length,
    peak,
    active,
    remaining,
    registered,
    closed,
    credited,
  };
}
