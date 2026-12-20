// A browser-only open-loop control. An unrelated reply must never stand in
// for a missing marker. Keep every marker on screen until capture finishes.
export async function measureMarkers(page) {
  const samples = [];
  for (const drop of [null, 17]) {
    const { end, points, renderer } = await page.evaluate(start, drop);
    const frames = [];
    // Timestamp each screenshot after receipt on the input clock. Decode
    // offline so PNG decoding cannot delay subsequent inputs or captures.
    do {
      const png = await page.screenshot({ type: "png" });
      const at = await page.evaluate(() => performance.now());
      frames.push({ at, png: png.toString("base64") });
    } while (frames.at(-1).at < end);
    const probes = await page.evaluate(inspect, { points, frames });
    const missed = probes.filter((p) => p.captured == null).map((p) => p.id);
    const late = probes.filter((p) => p.captured > end).map((p) => p.id);
    const valid = probes.every((p) => {
      if (!(p.dispatch >= p.scheduled && p.admission >= p.dispatch)) return false;
      if (p.id === drop) return p.reply == null && p.parsed == null && p.captured == null;
      if (drop != null && p.id === drop + 1 && p.reply - p.admission < 170) return false;
      return p.reply >= p.admission && p.parsed >= p.reply && p.captured >= p.reply;
    });
    const times = probes
      .filter((p) => p.captured != null)
      .map((p) => p.captured - p.scheduled)
      .sort((a, b) => a - b);
    samples.push({
      ok: valid && !late.length,
      renderer,
      simulatedDrop: drop,
      simulatedDelay: drop == null ? null : { id: drop + 1, ms: 180 },
      missed,
      late,
      deadline: end,
      frameReceipts: frames.map((f) => f.at),
      scheduledToScreenshotReceiptP95Ms:
        valid && !missed.length && !late.length ? times[Math.ceil(times.length * 0.95) - 1] : null,
      probes,
    });
  }
  return samples;
}

async function start(drop) {
  const { TerminalController, callbacks, nextFrame } = window.fixture;
  const pane = document.createElement("div");
  pane.className = "term-pane";
  document.getElementById("stage").appendChild(pane);
  const probes = [];
  const encoder = new TextEncoder();
  const controller = new TerminalController(
    "numbered-control",
    {
      ...callbacks,
      onData(data) {
        const p = probes.find((item) => data === "key" + item.id);
        if (!p || p.admission != null) throw new Error("Unexpected or duplicate input");
        p.admission = performance.now();
        if (p.id === drop) return;
        // Model an out-of-order reply in the loss control.
        const delay = drop != null && p.id === drop + 1 ? 180 : 8;
        setTimeout(() => {
          p.reply = performance.now();
          const marker = "\x1b[" + p.row + ";" + p.col + "H\x1b[48;2;0;255;0m  \x1b[0m" + p.id;
          controller.write(encoder.encode(marker), () => {
            p.parsed = performance.now();
          });
        }, delay);
      },
    },
    13,
    100,
  );
  controller.attach(pane);
  controller.setVisible(true);
  controller.fit(true);
  await nextFrame();
  await nextFrame();
  const term = controller.term;
  if (term.cols < 60 || term.rows < 10) throw new Error("Terminal too small for marker grid");
  const bounds = pane.querySelector(".xterm-screen").getBoundingClientRect();
  const points = [];
  const first = performance.now() + 100;
  for (let id = 0; id < 64; id++) {
    const row = 2 + Math.floor(id / 8);
    const col = 2 + (id % 8) * 7;
    points.push([
      Math.floor(bounds.left + ((col - 0.5) * bounds.width) / term.cols),
      Math.floor(bounds.top + ((row - 0.5) * bounds.height) / term.rows),
    ]);
    const p = { id, row, col, scheduled: first + id * 32 };
    probes.push(p);
    // Never wait on a previous reply. An overdue input keeps its original
    // deadline even if a busy event loop dispatches several keys together.
    const send = () => {
      const wait = p.scheduled - performance.now();
      if (wait > 0) return setTimeout(send, Math.ceil(wait));
      p.dispatch = performance.now();
      term.input("key" + id, true);
    };
    send();
  }
  window.markerRun = { probes, controller, pane };
  return {
    points,
    renderer: pane.querySelector(".xterm-screen > canvas") ? "webgl" : "dom",
    end: probes.at(-1).scheduled + 1000,
  };
}

async function inspect({ points, frames }) {
  const { probes, controller, pane } = window.markerRun;
  controller.dispose();
  pane.remove();
  delete window.markerRun;
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  for (const frame of frames) {
    const image = new Image();
    image.src = "data:image/png;base64," + frame.png;
    await image.decode();
    canvas.width = image.width;
    canvas.height = image.height;
    ctx.drawImage(image, 0, 0);
    for (const p of probes) {
      if (p.captured != null) continue;
      const [x, y] = points[p.id];
      const [r, g, b] = ctx.getImageData(x, y, 1, 1).data;
      if (g > 220 && r < 35 && b < 35) p.captured = frame.at;
    }
  }
  return probes;
}
